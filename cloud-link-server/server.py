#!/usr/bin/env python3
"""
Lumen Music — Lightweight Cloud Link Downloader & YouTube Song Search Server
Compatible with Back4App Containers (256 MB RAM), SnapDeploy (512 MB RAM), Render, etc.
Pure Python stdlib + yt-dlp[default] + Deno + ffmpeg.
"""

from __future__ import annotations

import hmac
import ipaddress
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

PORT = int(os.environ.get("PORT", "9000"))
API_KEY = (os.environ.get("API_KEY") or os.environ.get("LINK_DOWNLOADER_KEY") or "").strip()
PUBLIC_URL = (os.environ.get("PUBLIC_URL") or "").strip().rstrip("/")
MAX_BYTES = 20 * 1024 * 1024
MAX_BODY_BYTES = 16 * 1024
TEMP_TTL_SEC = 300
TEMP_DIR = Path(tempfile.gettempdir()) / "lumen-dl"
TEMP_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_HOST_SUFFIXES = (
    "youtube.com",
    "youtu.be",
    "music.youtube.com",
    "instagram.com",
    "tiktok.com",
    "soundcloud.com",
    "facebook.com",
    "fb.watch",
    "twitter.com",
    "x.com",
    "dailymotion.com",
    "vimeo.com",
)

VIDEO_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
DL_PATH_RE = re.compile(r"^/dl/([a-f0-9]{32})\.mp3$")
HOST_SAFE_RE = re.compile(r"^[a-zA-Z0-9.-]+(:\d{1,5})?$")

SONG_HINT_RE = re.compile(
    r"\b(song|songs|audio|music|lyrics?|lyrical|mp3|track|naat|nasheed|qawwali|ghazal|bhajan|remix|mashup|version)\b",
    re.IGNORECASE,
)
NON_SONG_REJECT_RE = re.compile(
    r"(#shorts|\b(full\s+movie|hindi\s+movie|movie\s+scene|trailer|teaser|vlog|podcast|interview|tutorial|how\s+to|unboxing|review|news|live\s+stream|episode|ep\s*\d+|reaction|explained|documentary|highlights|gameplay|minecraft|gta|pubg|comedy|prank|stand\s*up|whatsapp\s+status|status\s+video|1\s*hour|2\s*hour|3\s*hour|non[\s-]?stop|jukebox|full\s+album|compilation)\b)",
    re.IGNORECASE,
)
SONG_BOOST_RE = re.compile(
    r"\b(official\s+audio|official\s+music\s+video|official\s+video|lyrical|lyrics|full\s+song|audio|studio\s+version|t-series|sony\s+music|zee\s+music|yrf|tips\s+official|saregama|coke\s+studio|vevo|topic)\b",
    re.IGNORECASE,
)
SONG_PENALTY_RE = re.compile(
    r"\b(cover|karaoke|instrumental|ringtone|8d\s+audio|slowed|reverb|bass\s+boosted|sped\s+up|tiktok\s+version|concert|live\s+performance|stage\s+show)\b",
    re.IGNORECASE,
)

# Keep peak RAM safe on 256 MB containers (e.g., Back4App Free)
JOB_LOCK = threading.Semaphore(1)
DOWNLOADS_LOCK = threading.Lock()
DOWNLOADS: dict[str, dict[str, Any]] = {}


def is_allowed_url(raw_url: str) -> str | None:
    if not raw_url or len(raw_url) > 2048:
        return None
    try:
        parsed = urlparse(raw_url.strip())
    except Exception:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    host = (parsed.hostname or "").lower()
    if not host or host in ("localhost", "0.0.0.0", "::1"):
        return None
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            return None
    except ValueError:
        pass
    if not any(host == suf or host.endswith("." + suf) for suf in ALLOWED_HOST_SUFFIXES):
        return None
    return parsed.geturl()


def extract_youtube_video_id(raw_url: str) -> str | None:
    if not raw_url:
        return None
    try:
        parsed = urlparse(raw_url.strip())
    except Exception:
        return None
    host = (parsed.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    if host == "youtu.be":
        vid = parsed.path.strip("/").split("/")[0]
        return vid if VIDEO_ID_RE.match(vid) else None
    if host in ("youtube.com", "m.youtube.com", "music.youtube.com"):
        if parsed.path.startswith("/watch"):
            for part in parsed.query.split("&"):
                if part.startswith("v="):
                    vid = part[2:].split("#")[0]
                    return vid if VIDEO_ID_RE.match(vid) else None
        for prefix in ("/shorts/", "/embed/", "/live/"):
            if parsed.path.startswith(prefix):
                vid = parsed.path[len(prefix):].split("/")[0]
                return vid if VIDEO_ID_RE.match(vid) else None
    return None


def clean_query(text: str, max_len: int = 120) -> str:
    s = re.sub(r"[\x00-\x1f\x7f\"`]+", " ", text or "")
    s = re.sub(r"\s+", " ", s).strip()
    if s.startswith("-"):
        s = s.lstrip("-").strip()
    return s[:max_len].strip()


def clean_artist_name(raw: str) -> str:
    s = (raw or "").strip()
    s = re.sub(r"\s*-\s*Topic$", "", s, flags=re.IGNORECASE).strip()
    s = re.sub(r"VEVO$", "", s, flags=re.IGNORECASE).strip()
    return s[:120] or "YouTube Music"


def clean_song_title(raw: str) -> str:
    s = (raw or "").strip()
    s = re.sub(r"\s+", " ", s)
    return s[:140] or "Song from YouTube"


def score_song_candidate(title: str, channel: str, duration: int, raw_query: str) -> int | None:
    if NON_SONG_REJECT_RE.search(title):
        return None
    if duration > 0 and (duration < 60 or duration > 600):
        return None
    hay = f"{title} {channel}"
    score = 0
    if SONG_BOOST_RE.search(hay):
        score += 4
    if "- topic" in channel.lower():
        score += 5
    if 120 <= duration <= 390:
        score += 3
    elif 60 <= duration <= 540:
        score += 1
    q_low = raw_query.lower()
    if SONG_PENALTY_RE.search(title) and not SONG_PENALTY_RE.search(q_low):
        score -= 3
    for tok in re.findall(r"[a-z0-9]{3,}", q_low):
        if tok in title.lower():
            score += 2
    return score


def search_youtube_songs(raw_query: str, limit: int = 6) -> list[dict[str, Any]]:
    q = clean_query(raw_query)
    if len(q) < 2:
        return []
    limit = max(1, min(int(limit or 6), 10))
    search_term = q if SONG_HINT_RE.search(q) else f"{q} song audio"
    cmd = [
        "yt-dlp",
        "--dump-single-json",
        "--flat-playlist",
        "--no-warnings",
        "--no-exec",
        "--socket-timeout",
        "10",
        "--",
        f"ytsearch15:{search_term}",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=22, check=False)
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return []
    entries = data.get("entries") or []
    scored: list[tuple[int, dict[str, Any]]] = []
    seen: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        vid = str(entry.get("id") or "").strip()
        if not VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        title = clean_song_title(str(entry.get("title") or ""))
        channel = str(entry.get("channel") or entry.get("uploader") or "").strip()
        dur_raw = entry.get("duration")
        duration = int(round(float(dur_raw))) if isinstance(dur_raw, (int, float)) else 0
        sc = score_song_candidate(title, channel, duration, q)
        if sc is None:
            continue
        seen.add(vid)
        scored.append(
            (
                sc,
                {
                    "videoId": vid,
                    "youtubeUrl": f"https://www.youtube.com/watch?v={vid}",
                    "title": title,
                    "artist": clean_artist_name(channel),
                    "album": "YouTube Music",
                    "duration": max(0, duration),
                    "artwork": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                    "fromYouTube": True,
                },
            )
        )
    scored.sort(key=lambda item: item[0], reverse=True)
    return [item[1] for item in scored[:limit]]


def cleanup_temp_files() -> None:
    cutoff = time.time() - TEMP_TTL_SEC
    with DOWNLOADS_LOCK:
        expired = [k for k, v in DOWNLOADS.items() if v.get("created", 0) < cutoff]
        for k in expired:
            p = DOWNLOADS.pop(k, {}).get("path")
            if p:
                try:
                    Path(p).unlink(missing_ok=True)
                except Exception:
                    pass
    try:
        for f in TEMP_DIR.iterdir():
            if f.is_file() and f.stat().st_mtime < cutoff:
                f.unlink(missing_ok=True)
    except Exception:
        pass


def remove_job_files(job_id: str) -> None:
    for f in TEMP_DIR.glob(f"{job_id}.*"):
        try:
            f.unlink(missing_ok=True)
        except Exception:
            pass


def run_yt_dlp_download(target: str, job_id: str) -> dict[str, Any]:
    out_tpl = str(TEMP_DIR / f"{job_id}.%(ext)s")
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-exec",
        "--no-warnings",
        "--no-progress",
        "--quiet",
        "--no-write-info-json",
        "--socket-timeout",
        "15",
        "--max-filesize",
        "20M",
        "-f",
        "bestaudio/best",
        "-x",
        "--audio-format",
        "mp3",
        "--audio-quality",
        "96K",
        "-o",
        out_tpl,
        "--",
        target,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=65, check=False)
    except subprocess.TimeoutExpired:
        remove_job_files(job_id)
        return {"ok": False, "timeout": True, "err": "download_timeout"}

    mp3_path = TEMP_DIR / f"{job_id}.mp3"
    if proc.returncode != 0 or not mp3_path.exists():
        detail = re.sub(r"\s+", " ", (proc.stderr or "")).strip()[:160]
        remove_job_files(job_id)
        low = detail.lower()
        if "larger than max-filesize" in low:
            code = "file_too_large_20mb"
        elif "sign in to confirm" in low or "not a bot" in low or "cookies" in low:
            code = "source_verification_required"
        else:
            code = "yt_dlp_failed"
        return {"ok": False, "timeout": False, "err": code, "detail": detail}

    size = mp3_path.stat().st_size
    if size <= 0 or size > MAX_BYTES:
        mp3_path.unlink(missing_ok=True)
        return {"ok": False, "timeout": False, "err": "file_too_large_20mb"}

    return {"ok": True, "path": str(mp3_path), "size": size}


def resolve_public_base(headers: Any) -> str:
    if PUBLIC_URL:
        return PUBLIC_URL
    raw_host = (headers.get("X-Forwarded-Host") or headers.get("Host") or f"127.0.0.1:{PORT}").split(",")[0].strip()
    if not HOST_SAFE_RE.match(raw_host):
        raw_host = f"127.0.0.1:{PORT}"
    proto = (headers.get("X-Forwarded-Proto") or "https").split(",")[0].strip().lower()
    if proto not in ("http", "https"):
        proto = "https"
    if raw_host.startswith(("127.0.0.1", "localhost")):
        proto = "http"
    return f"{proto}://{raw_host}"


class LumenHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[lumen-cloud] {self.address_string()} - {fmt % args}", flush=True)

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def check_auth(self) -> bool:
        if len(API_KEY) < 16:
            self.send_json(503, {"status": "error", "error": {"code": "api_key_not_configured"}})
            return False
        provided = (self.headers.get("Authorization") or "").strip()
        expected = f"Api-Key {API_KEY}"
        if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
            self.send_json(401, {"status": "error", "error": {"code": "error.api.auth.jwt.missing"}})
            return False
        return True

    def read_json_body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length < 0 or length > MAX_BODY_BYTES:
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            parsed = json.loads(raw.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None

    def do_GET(self) -> None:
        cleanup_temp_files()
        path = urlparse(self.path).path

        if path in ("/", "/health"):
            self.send_json(
                200,
                {
                    "cobalt": {"version": "lumen-cloud-1.0"},
                    "status": "ok",
                    "search": True,
                    "configured": len(API_KEY) >= 16,
                },
            )
            return

        m = DL_PATH_RE.match(path)
        if m:
            tok = m.group(1)
            with DOWNLOADS_LOCK:
                entry = DOWNLOADS.pop(tok, None)
            if not entry:
                self.send_json(404, {"status": "error", "error": {"code": "file_not_found"}})
                return
            mp3_path = Path(str(entry["path"]))
            if not mp3_path.exists():
                self.send_json(404, {"status": "error", "error": {"code": "file_missing"}})
                return
            try:
                size = mp3_path.stat().st_size
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                with mp3_path.open("rb") as fh:
                    shutil.copyfileobj(fh, self.wfile, length=64 * 1024)
            finally:
                mp3_path.unlink(missing_ok=True)
            return

        self.send_json(404, {"status": "error", "error": {"code": "not_found"}})

    def do_POST(self) -> None:
        cleanup_temp_files()
        path = urlparse(self.path).path
        if not self.check_auth():
            return
        body = self.read_json_body()
        if body is None:
            self.send_json(400, {"status": "error", "error": {"code": "invalid_json_body"}})
            return

        if path == "/search":
            q = str(body.get("query") or "")
            limit = body.get("limit") or 6
            try:
                results = search_youtube_songs(q, int(limit))
                self.send_json(200, {"ok": True, "results": results})
            except subprocess.TimeoutExpired:
                self.send_json(504, {"ok": False, "error": "search_timeout", "results": []})
            except Exception as exc:
                print(f"[search error] {exc}", flush=True)
                self.send_json(502, {"ok": False, "error": "search_failed", "results": []})
            return

        if path != "/":
            self.send_json(404, {"status": "error", "error": {"code": "not_found"}})
            return

        raw_yt = str(body.get("youtubeUrl") or "").strip()
        raw_url = str(body.get("url") or "").strip()
        yt_vid = extract_youtube_video_id(raw_yt)
        safe_yt = f"https://www.youtube.com/watch?v={yt_vid}" if yt_vid else None
        safe_url = is_allowed_url(raw_url)
        title = str(body.get("title") or "").strip()
        artist = str(body.get("artist") or "").strip()
        if artist in ("Unknown Artist", "Song Search", "YouTube Music"):
            artist = ""
        search_q = clean_query(f"{artist} {title}")
        prefer_full = bool(body.get("preferFullSong"))

        if not safe_yt and not safe_url and not search_q:
            self.send_json(400, {"status": "error", "error": {"code": "unsupported_or_invalid_url"}})
            return

        acquired = JOB_LOCK.acquire(timeout=20)
        if not acquired:
            self.send_json(503, {"status": "error", "error": {"code": "server_busy_retry"}})
            return

        job_id = uuid.uuid4().hex
        try:
            result: dict[str, Any] | None = None
            if safe_yt:
                print(f"[dl] exact YouTube link: {safe_yt}", flush=True)
                result = run_yt_dlp_download(safe_yt, job_id)
                if not result.get("ok") and search_q and result.get("err") != "source_verification_required":
                    print(f"[dl] retry ytsearch1: {search_q}", flush=True)
                    result = run_yt_dlp_download(f"ytsearch1:{search_q} song audio", job_id)
            elif prefer_full and search_q:
                print(f"[dl] full-song ytsearch1: {search_q}", flush=True)
                result = run_yt_dlp_download(f"ytsearch1:{search_q} song audio", job_id)
                if not result.get("ok") and safe_url:
                    result = run_yt_dlp_download(safe_url, job_id)
            elif safe_url:
                print(f"[dl] url: {safe_url}", flush=True)
                result = run_yt_dlp_download(safe_url, job_id)
                if not result.get("ok") and search_q and result.get("err") != "source_verification_required":
                    result = run_yt_dlp_download(f"ytsearch1:{search_q} song audio", job_id)
            else:
                print(f"[dl] search: {search_q}", flush=True)
                result = run_yt_dlp_download(f"ytsearch1:{search_q} song audio", job_id)
        finally:
            JOB_LOCK.release()

        if not result or not result.get("ok"):
            code = str((result or {}).get("err") or "yt_dlp_failed")
            detail = (result or {}).get("detail")
            if detail:
                print(f"[dl failed] {code}: {detail}", flush=True)
            status = 504 if (result or {}).get("timeout") else (413 if code == "file_too_large_20mb" else 502)
            self.send_json(status, {"status": "error", "error": {"code": code}})
            return

        with DOWNLOADS_LOCK:
            DOWNLOADS[job_id] = {"path": result["path"], "created": time.time()}
        base_url = resolve_public_base(self.headers)
        print(f"[dl ready] {job_id}.mp3 ({result['size'] / (1024 * 1024):.2f} MB)", flush=True)
        self.send_json(200, {"status": "tunnel", "url": f"{base_url}/dl/{job_id}.mp3"})


def main() -> None:
    if len(API_KEY) < 16:
        print("[warn] API_KEY is missing or <16 chars; POST endpoints will return 503 until set.", flush=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), LumenHandler)
    print(f"[lumen-cloud] Listening on 0.0.0.0:{PORT} (yt-dlp + Deno + ffmpeg ready)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
