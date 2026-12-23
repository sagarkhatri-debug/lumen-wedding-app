# LUMEN MUSIC — Private Cloud PWA Setup

## Security Architecture (Zero Frontend Password / Private Bucket)
- **[index.html](index.html)** — Private Lounge password gate page. Sends the password over HTTPS to the Supabase Edge Function (`lumen-api`). **No password, hash, salt, or static token exists anywhere in frontend code.**
- **[player.html](player.html)** — Music player app. Requires a server-signed HMAC-SHA256 session token (`X-Lumen-Token`), verifies it live on startup, and routes all cloud operations (`list`, `sign-read`, `upload-init` → direct signed `PUT` → `upload-commit`, `delete`) through `lumen-api`.
- **[supabase/functions/lumen-api/index.ts](supabase/functions/lumen-api/index.ts)** — Serverless gatekeeper with:
  - Server-side password stored only in Supabase Secrets (`LOUNGE_PASSWORD`)
  - Constant-time HMAC-SHA256 verification + 600ms delay on failures + per-IP rate limiting (5 fails / 15 min → `429`)
  - Password-version fingerprint inside signed tokens (changing `LOUNGE_PASSWORD` immediately logs out every device)
  - Strict path regex validation, 50 MB upload limit, CORS origin allowlist (`ALLOWED_ORIGIN`)
  - Private Storage bucket (`lumen-songs`) accessed strictly via temporary 1-hour Signed URLs

## One-Time Supabase Setup (100% Free Tier)

### 1. Make `lumen-songs` Bucket Private
- Open **Supabase Dashboard → Storage → `lumen-songs` → Edit / Settings**.
- Turn **OFF** **Public bucket** and save.

### 2. Remove Old Public (`anon`) Storage Policies
Open **Supabase Dashboard → SQL Editor** and run:

```sql
drop policy if exists "lumen_songs_anon_select" on storage.objects;
drop policy if exists "lumen_songs_anon_insert" on storage.objects;
drop policy if exists "lumen_songs_anon_delete" on storage.objects;
```

No `anon` policies are needed anymore — only the Edge Function (using `SUPABASE_SERVICE_ROLE_KEY` server-side) touches the bucket.

### 3. Add Edge Function Secrets
Open **Supabase Dashboard → Project Settings → Edge Functions → Secrets** and add:

| Name | Value |
| --- | --- |
| `LOUNGE_PASSWORD` | Your private lounge password |
| `SESSION_SECRET` | A long random string (32+ chars) used to sign session tokens |
| `ALLOWED_ORIGIN` | *(Recommended)* Your exact Netlify site URL, e.g. `https://your-site.netlify.app` (comma-separated for multiple domains) |

> `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase — **never** put them in frontend files.

### 4. Deploy `lumen-api` Edge Function
- Open **Supabase Dashboard → Edge Functions → Deploy a new function → Via Editor**.
- Name it **`lumen-api`**.
- Paste the full contents of `supabase/functions/lumen-api/index.ts`.
- Click **Deploy**.
- Open the function's **Settings** and turn **OFF** **Verify JWT** (because `lumen-api` performs its own server-side password + HMAC token verification).

### 5. Deploy Frontend to Netlify
Upload/push `index.html`, `player.html`, `sw.js`, `manifest.webmanifest`, `_headers`, and `icons/`.

## Optional Extra Hardening
- Rotate `LOUNGE_PASSWORD` anytime in Supabase Secrets — all existing phone sessions invalidate instantly.
- Note: On the Supabase Free Tier, projects with zero requests for **7 consecutive days** pause automatically and can be unpaused in 1 click from the Dashboard.
