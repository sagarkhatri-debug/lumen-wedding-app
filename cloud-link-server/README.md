# Lumen Cloud Link Server (Free No-Card Docker Host)

Lightweight **YouTube song-only search + MP3 downloader** built for **Lumen Music Player**.
Designed to run cleanly inside free Docker hosts (**Back4App Containers** 256 MB RAM / no sleep, or **SnapDeploy** 512 MB RAM / 100 hrs/mo).

## Endpoints
- `GET /` — Health check (`{ "status": "ok", "search": true }`)
- `POST /search` — Auth: `Authorization: Api-Key <API_KEY>` — Searches YouTube **songs only** (filters Shorts, movies, vlogs, podcasts, >10 min mixes)
- `POST /` — Auth: `Authorization: Api-Key <API_KEY>` — Cobalt-compatible downloader (prioritizes exact confirmed `youtubeUrl`, outputs 96k MP3 max 20 MB)
- `GET /dl/<id>.mp3` — One-time MP3 stream (auto-deleted immediately after serving)

## Required Environment Variables
- `API_KEY` — Generate a random 32–64 char hex string (keep it secret!)
- `PORT` — `9000` (hosts usually inject this automatically)
- `PUBLIC_URL` — Optional, set to your final `https://...b4a.run` or `https://...snapdeploy.dev` URL after first deploy

## Deploy on Back4App Containers (No Credit Card, Always Awake)
1. Go to `https://www.back4app.com` → **New App** → **Containers as a Service**
2. Connect GitHub repo `sagarkhatri-debug/lumen-wedding-app` (`main` branch)
3. Set **Root Directory**: `cloud-link-server`
4. Set **Port**: `9000`, add env var `API_KEY` (32+ hex chars)
5. Click **Create App** → copy the `https://...b4a.run` URL!

## Deploy on SnapDeploy (No Credit Card, 512 MB RAM)
1. Go to `https://snapdeploy.dev` → Sign in with GitHub
2. Create service from repo `sagarkhatri-debug/lumen-wedding-app`
3. Select **Root Directory**: `cloud-link-server` (auto-detects `Dockerfile`)
4. Set env var `API_KEY` (32+ hex chars) and **Port**: `9000`
5. Deploy → copy the `https://...` URL!

> **Note:** Free cloud datacenter IPs are sometimes asked by YouTube to confirm you're not a bot. Instagram, TikTok, and SoundCloud usually work better on datacenter IPs, and your PC agent (`local-link-agent`) works as a residential-IP fallback.
