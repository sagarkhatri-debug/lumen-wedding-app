// deno-lint-ignore-file
import { createClient } from "@supabase/supabase-js";

const BUCKET = (Deno.env.get('BUCKET_NAME') || 'lumen-songs').trim();
const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').trim();
const SERVICE_ROLE_KEY = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
const LOUNGE_PASSWORD = Deno.env.get('LOUNGE_PASSWORD') || '';
const SESSION_SECRET = Deno.env.get('SESSION_SECRET') || '';
const ALLOWED_ORIGIN_RAW = (Deno.env.get('ALLOWED_ORIGIN') || '').trim();

function parseAllowedOrigins(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    let entry = part.trim().replace(/^['"]+|['"]+$/g, '').trim();
    if (!entry) continue;
    if (!/^https?:\/\//i.test(entry)) {
      entry = `https://${entry}`;
    }
    try {
      const origin = new URL(entry).origin;
      if (origin && origin !== 'null' && !out.includes(origin)) {
        out.push(origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return out;
}

const ALLOWED_ORIGINS = parseAllowedOrigins(ALLOWED_ORIGIN_RAW);
const EXTRA_ALLOWED_ORIGINS = ['https://lumen-wedding-music.pages.dev'];
for (const extraOrigin of EXTRA_ALLOWED_ORIGINS) {
  if (!ALLOWED_ORIGINS.includes(extraOrigin)) {
    ALLOWED_ORIGINS.push(extraOrigin);
  }
}
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

const MAX_BODY_BYTES = 16 * 1024; // 16 KB JSON request limit
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB (Supabase Free Tier file cap)
const SIGNED_READ_TTL_SEC = 3600; // 1 hour
const SESSION_TTL_SHORT_SEC = 12 * 3600; // 12 hours
const SESSION_TTL_REMEMBER_SEC = 10 * 365 * 24 * 3600; // 10 years (permanent per device until password changes or Lock App)

// Brute-force guard (per isolate IP window)
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_FAILED_ATTEMPTS = 5;
const MAX_TRACKED_IPS = 5000;
const FAILED_DELAY_MS = 600;
const failedByIp = new Map<string, { count: number; resetAt: number }>();

const ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const AUDIO_EXT_SET = new Set(['mp3', 'm4a', 'aac', 'wav', 'ogg', 'flac', 'webm']);
const AUDIO_PATH_RE = /^([a-zA-Z0-9_-]{4,80})\.(mp3|m4a|aac|wav|ogg|flac|webm)$/i;
const META_PATH_RE = /^([a-zA-Z0-9_-]{4,80})\.json$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getCorsHeaders(req: Request): { headers: Record<string, string>; blocked: boolean } {
  const origin = (req.headers.get('Origin') || '').replace(/\/+$/, '');
  const base: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-lumen-token',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };

  if (ALLOWED_ORIGINS.length > 0) {
    if (origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_DEV_ORIGIN_RE.test(origin))) {
      base['Access-Control-Allow-Origin'] = origin;
      return { headers: base, blocked: false };
    }
    // Reject cross-origin browser requests from disallowed origins
    if (origin) {
      console.warn('CORS blocked origin:', origin, 'allowed_count:', ALLOWED_ORIGINS.length);
      return { headers: base, blocked: true };
    }
    // Non-browser request without Origin header
    return { headers: base, blocked: false };
  }

  base['Access-Control-Allow-Origin'] = origin || '*';
  return { headers: base, blocked: false };
}

function jsonResp(status: number, body: Record<string, unknown>, cors: Record<string, string>, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...cors,
      ...(extraHeaders || {}),
    },
  });
}

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacSha256(keyStr: string, msgStr: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyStr),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(msgStr));
  return new Uint8Array(sig);
}

async function getPasswordFingerprint(): Promise<string> {
  const mac = await hmacSha256(SESSION_SECRET, `pw-ver-v1::${LOUNGE_PASSWORD}`);
  return base64UrlEncode(mac).slice(0, 16);
}

async function verifyPasswordConstantTime(candidate: string): Promise<boolean> {
  const expected = await hmacSha256(SESSION_SECRET, `pw-check-v1::${LOUNGE_PASSWORD}`);
  const actual = await hmacSha256(SESSION_SECRET, `pw-check-v1::${candidate}`);
  return timingSafeEqualBytes(expected, actual);
}

async function issueSessionToken(remember: boolean): Promise<{ token: string; expiresAt: number }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = remember ? SESSION_TTL_REMEMBER_SEC : SESSION_TTL_SHORT_SEC;
  const expiresAtSec = nowSec + ttlSec;
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const payload = {
    v: 1,
    iat: nowSec,
    exp: expiresAtSec,
    n: base64UrlEncode(nonceBytes),
    p: await getPasswordFingerprint(),
  };
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const sigBytes = await hmacSha256(SESSION_SECRET, payloadB64);
  const sigB64 = base64UrlEncode(sigBytes);
  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAt: expiresAtSec * 1000,
  };
}

async function verifySessionToken(req: Request): Promise<{ ok: boolean; expiresAt?: number }> {
  const rawToken = (req.headers.get('x-lumen-token') || '').trim();
  if (!rawToken || rawToken.length > 512) return { ok: false };
  const dotIdx = rawToken.indexOf('.');
  if (dotIdx <= 0 || rawToken.indexOf('.', dotIdx + 1) !== -1) return { ok: false };

  const payloadB64 = rawToken.slice(0, dotIdx);
  const sigB64 = rawToken.slice(dotIdx + 1);
  const providedSig = base64UrlDecode(sigB64);
  if (!providedSig || providedSig.length !== 32) return { ok: false };

  const expectedSig = await hmacSha256(SESSION_SECRET, payloadB64);
  if (!timingSafeEqualBytes(expectedSig, providedSig)) return { ok: false };

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) return { ok: false };

  let payload: { v?: number; exp?: number; p?: string };
  try {
    payload = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return { ok: false };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.v !== 1 || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false };
  }

  // Invalidates every issued token automatically when LOUNGE_PASSWORD changes
  const currentFp = await getPasswordFingerprint();
  if (typeof payload.p !== 'string') return { ok: false };
  const a = encoder.encode(payload.p);
  const b = encoder.encode(currentFp);
  if (!timingSafeEqualBytes(a, b)) return { ok: false };

  return { ok: true, expiresAt: payload.exp * 1000 };
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim().slice(0, 64);
  const xff = req.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim().slice(0, 64);
  const realIp = req.headers.get('x-real-ip');
  if (realIp) return realIp.trim().slice(0, 64);
  return 'unknown';
}

function checkRateLimit(ip: string): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const rec = failedByIp.get(ip);
  if (!rec) return { limited: false, retryAfterSec: 0 };
  if (now >= rec.resetAt) {
    failedByIp.delete(ip);
    return { limited: false, retryAfterSec: 0 };
  }
  if (rec.count >= MAX_FAILED_ATTEMPTS) {
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
  }
  return { limited: false, retryAfterSec: 0 };
}

function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  if (failedByIp.size >= MAX_TRACKED_IPS) {
    for (const [k, v] of failedByIp) {
      if (now >= v.resetAt) failedByIp.delete(k);
    }
    if (failedByIp.size >= MAX_TRACKED_IPS) {
      const oldest = failedByIp.keys().next().value;
      if (oldest !== undefined) failedByIp.delete(oldest);
    }
  }
  const existing = failedByIp.get(ip);
  if (!existing || now >= existing.resetAt) {
    failedByIp.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    existing.count += 1;
  }
}

function clearFailedAttempts(ip: string): void {
  failedByIp.delete(ip);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanText(val: unknown, fallback: string, maxLen: number): string {
  const s = typeof val === 'string' ? val.replace(/[\u0000-\u001F\u007F]/g, '').trim() : '';
  return (s || fallback).slice(0, maxLen);
}

function sanitizeAudioMime(val: unknown): string {
  const s = typeof val === 'string' ? val.trim().toLowerCase() : '';
  if (s.startsWith('audio/') && s.length <= 64) return s;
  return 'audio/mpeg';
}

function parseJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  return (async () => {
    const contentLen = Number(req.headers.get('content-length') || 0);
    if (contentLen > MAX_BODY_BYTES) return null;
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return null;
    if (!raw.trim()) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  })();
}

Deno.serve(async (req: Request) => {
  const { headers: cors, blocked } = getCorsHeaders(req);

  if (req.method === 'OPTIONS') {
    if (blocked) return new Response(null, { status: 403, headers: cors });
    return new Response(null, { status: 204, headers: cors });
  }

  if (blocked) {
    return jsonResp(403, { error: 'Origin not allowed.' }, cors);
  }

  if (req.method !== 'POST') {
    return jsonResp(405, { error: 'Method not allowed.' }, cors);
  }

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !LOUNGE_PASSWORD || SESSION_SECRET.length < 16) {
    return jsonResp(500, { error: 'Server security secrets are not configured.' }, cors);
  }

  const body = await parseJsonBody(req);
  if (!body) {
    return jsonResp(400, { error: 'Invalid or oversized JSON request.' }, cors);
  }

  const action = typeof body.action === 'string' ? body.action : '';

  // 1. UNLOCK (Password verified strictly server-side)
  if (action === 'unlock') {
    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (rl.limited) {
      return jsonResp(
        429,
        { error: 'Too many failed attempts. Please wait and try again.', retryAfterSec: rl.retryAfterSec },
        cors,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    const password = typeof body.password === 'string' ? body.password : '';
    const remember = body.remember === true;

    if (!password || password.length > 200) {
      await sleep(FAILED_DELAY_MS);
      recordFailedAttempt(ip);
      return jsonResp(401, { error: 'Incorrect password.' }, cors);
    }

    const ok = await verifyPasswordConstantTime(password);
    if (!ok) {
      await sleep(FAILED_DELAY_MS);
      recordFailedAttempt(ip);
      return jsonResp(401, { error: 'Incorrect password.' }, cors);
    }

    clearFailedAttempts(ip);
    const session = await issueSessionToken(remember);
    return jsonResp(200, { ok: true, token: session.token, expiresAt: session.expiresAt }, cors);
  }

  // All remaining actions strictly require a valid server-signed session token
  const auth = await verifySessionToken(req);
  if (!auth.ok) {
    return jsonResp(401, { error: 'Session invalid or expired. Please unlock again.' }, cors);
  }

  // 2. VERIFY (Lightweight check used on player boot & reconnect)
  if (action === 'verify') {
    return jsonResp(200, { ok: true, expiresAt: auth.expiresAt }, cors);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 3. LIST (Reads metadata server-side & returns batch Signed Play URLs)
  if (action === 'list') {
    const allMetaNames: string[] = [];
    const limit = 1000;
    let offset = 0;

    while (true) {
      const { data: page, error: listErr } = await admin.storage.from(BUCKET).list('', {
        limit,
        offset,
        sortBy: { column: 'created_at', order: 'desc' },
      });
      if (listErr) {
        return jsonResp(502, { error: 'Could not list private library.' }, cors);
      }
      if (!page || page.length === 0) break;
      for (const item of page) {
        if (item && item.name && META_PATH_RE.test(item.name)) {
          allMetaNames.push(item.name);
        }
      }
      if (page.length < limit) break;
      offset += limit;
    }

    if (allMetaNames.length === 0) {
      return jsonResp(200, { ok: true, tracks: [], expiresAt: auth.expiresAt }, cors);
    }

    const metaResults = await Promise.allSettled(
      allMetaNames.map(async (metaName) => {
        const { data: blob, error } = await admin.storage.from(BUCKET).download(metaName);
        if (error || !blob) throw new Error('metadata_download_failed');
        const text = await blob.text();
        const meta = JSON.parse(text);
        if (!meta || typeof meta !== 'object') throw new Error('invalid_metadata');
        const id = typeof meta.id === 'string' ? meta.id : '';
        const audioPath = typeof meta.audioPath === 'string' ? meta.audioPath : '';
        const audioMatch = audioPath.match(AUDIO_PATH_RE);
        const metaMatch = metaName.match(META_PATH_RE);
        if (!ID_RE.test(id) || !audioMatch || !metaMatch || audioMatch[1] !== id || metaMatch[1] !== id) {
          throw new Error('path_mismatch');
        }
        return {
          id,
          title: cleanText(meta.title, 'Untitled Track', 200),
          artist: cleanText(meta.artist, 'Unknown Artist', 160),
          album: cleanText(meta.album, 'Shared Library', 160),
          genre: cleanText(meta.genre, 'Shared Audio', 80),
          duration: Number.isFinite(Number(meta.duration)) && Number(meta.duration) >= 0 ? Math.round(Number(meta.duration)) : 0,
          size: Number.isFinite(Number(meta.size)) && Number(meta.size) >= 0 ? Math.round(Number(meta.size)) : 0,
          mimeType: sanitizeAudioMime(meta.mimeType),
          addedAt: Number.isFinite(Number(meta.addedAt)) ? Number(meta.addedAt) : Date.now(),
          audioPath,
          metadataPath: metaName,
        };
      })
    );

    const tracks = metaResults
      .filter((r): r is PromiseFulfilledResult<{
        id: string;
        title: string;
        artist: string;
        album: string;
        genre: string;
        duration: number;
        size: number;
        mimeType: string;
        addedAt: number;
        audioPath: string;
        metadataPath: string;
      }> => r.status === 'fulfilled')
      .map((r) => r.value);

    const audioPaths = tracks.map((t) => t.audioPath);
    const urlByPath = new Map<string, string>();
    if (audioPaths.length > 0) {
      const { data: signedList, error: signErr } = await admin.storage
        .from(BUCKET)
        .createSignedUrls(audioPaths, SIGNED_READ_TTL_SEC);
      if (!signErr && Array.isArray(signedList)) {
        for (const item of signedList) {
          if (item && item.path && item.signedUrl && !item.error) {
            urlByPath.set(item.path, item.signedUrl);
          }
        }
      }
    }

    const signedUrlExpiresAt = Date.now() + SIGNED_READ_TTL_SEC * 1000;
    const enriched = tracks.map((t) => ({
      ...t,
      signedUrl: urlByPath.get(t.audioPath) || null,
      signedUrlExpiresAt,
    }));

    return jsonResp(200, { ok: true, tracks: enriched, expiresAt: auth.expiresAt }, cors);
  }

  // 4. SIGN-READ (Refresh a single Signed Play URL)
  if (action === 'sign-read') {
    const audioPath = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    if (!AUDIO_PATH_RE.test(audioPath)) {
      return jsonResp(400, { error: 'Invalid audio path.' }, cors);
    }
    const { data, error } = await admin.storage
      .from(BUCKET)
      .createSignedUrl(audioPath, SIGNED_READ_TTL_SEC);
    if (error || !data || !data.signedUrl) {
      return jsonResp(404, { error: 'Could not sign audio URL.' }, cors);
    }
    return jsonResp(
      200,
      { ok: true, signedUrl: data.signedUrl, signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000 },
      cors
    );
  }

  // 5. UPLOAD-INIT (Generate direct Signed Upload URL so large audio skips Edge RAM)
  if (action === 'upload-init') {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const ext = typeof body.ext === 'string' ? body.ext.trim().toLowerCase().replace(/^\./, '') : '';
    const size = Number(body.size || 0);
    const replace = body.replace === true;

    if (!ID_RE.test(id) || !AUDIO_EXT_SET.has(ext)) {
      return jsonResp(400, { error: 'Invalid track ID or audio extension.' }, cors);
    }
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return jsonResp(400, { error: 'File must be between 1 byte and 50 MB.' }, cors);
    }

    const audioPath = `${id}.${ext}`;
    const metadataPath = `${id}.json`;
    const { data, error } = await admin.storage
      .from(BUCKET)
      .createSignedUploadUrl(audioPath, { upsert: replace });
    if (error || !data || !data.signedUrl) {
      return jsonResp(409, { error: 'Could not create upload URL (file may already exist).' }, cors);
    }

    return jsonResp(
      200,
      { ok: true, audioPath, metadataPath, uploadUrl: data.signedUrl },
      cors
    );
  }

  // 5b. DELETE-OBJECT (Clean up superseded audio file when recompressing .m4a -> .mp3)
  if (action === 'delete-object') {
    const audioPath = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    if (!AUDIO_PATH_RE.test(audioPath)) {
      return jsonResp(400, { error: 'Invalid audio path.' }, cors);
    }
    const { error: rmErr } = await admin.storage.from(BUCKET).remove([audioPath]);
    if (rmErr) {
      return jsonResp(502, { error: 'Could not remove superseded audio object.' }, cors);
    }
    return jsonResp(200, { ok: true }, cors);
  }

  // 6. UPLOAD-COMMIT (Verify audio uploaded & write sanitized metadata JSON server-side)
  if (action === 'upload-commit') {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const audioPath = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    const match = audioPath.match(AUDIO_PATH_RE);
    if (!ID_RE.test(id) || !match || match[1] !== id) {
      return jsonResp(400, { error: 'Invalid track metadata reference.' }, cors);
    }

    // Confirm the audio object actually exists in the private bucket
    const { data: found, error: listErr } = await admin.storage.from(BUCKET).list('', {
      search: audioPath,
      limit: 10,
    });
    const exists = !listErr && Array.isArray(found) && found.some((f) => f && f.name === audioPath);
    if (!exists) {
      return jsonResp(400, { error: 'Audio file was not found in storage.' }, cors);
    }

    const metadataPath = `${id}.json`;
    const metadata = {
      id,
      title: cleanText(body.title, 'Untitled Track', 200),
      artist: cleanText(body.artist, 'Unknown Artist', 160),
      album: cleanText(body.album, 'Shared Library', 160),
      genre: cleanText(body.genre, 'Shared Audio', 80),
      duration: Number.isFinite(Number(body.duration)) && Number(body.duration) >= 0 ? Math.round(Number(body.duration)) : 0,
      size: Number.isFinite(Number(body.size)) && Number(body.size) >= 0 ? Math.round(Number(body.size)) : 0,
      mimeType: sanitizeAudioMime(body.mimeType),
      addedAt: Number.isFinite(Number(body.addedAt)) ? Number(body.addedAt) : Date.now(),
      audioPath,
    };

    const { error: metaErr } = await admin.storage.from(BUCKET).upload(
      metadataPath,
      new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
      { contentType: 'application/json', upsert: true }
    );
    if (metaErr) {
      await admin.storage.from(BUCKET).remove([audioPath]);
      return jsonResp(502, { error: 'Could not save track metadata.' }, cors);
    }

    const { data: signed } = await admin.storage
      .from(BUCKET)
      .createSignedUrl(audioPath, SIGNED_READ_TTL_SEC);

    return jsonResp(
      200,
      {
        ok: true,
        audioPath,
        metadataPath,
        signedUrl: signed?.signedUrl || null,
        signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000,
      },
      cors
    );
  }

  // 7. DELETE (Delete paired audio + metadata from private bucket)
  if (action === 'delete') {
    const audioPath = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    const metadataPath = typeof body.metadataPath === 'string' ? body.metadataPath.trim() : '';
    const audioMatch = audioPath.match(AUDIO_PATH_RE);
    const metaMatch = metadataPath.match(META_PATH_RE);

    if (!audioMatch || !metaMatch || audioMatch[1] !== metaMatch[1]) {
      return jsonResp(400, { error: 'Invalid or mismatched track paths.' }, cors);
    }

    const { error: rmErr } = await admin.storage.from(BUCKET).remove([audioPath, metadataPath]);
    if (rmErr) {
      return jsonResp(502, { error: 'Could not delete track from private storage.' }, cors);
    }

    return jsonResp(200, { ok: true }, cors);
  }

  return jsonResp(400, { error: 'Unknown action.' }, cors);
});
