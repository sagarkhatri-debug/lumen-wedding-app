# LUMEN MUSIC — Deployable PWA Bundle

## Quick Start (Localhost or HTTPS)
Serve this folder over localhost or any HTTPS host (Netlify, Vercel, GitHub Pages, Cloudflare Pages) to enable full Service Worker offline caching and native `Install App` (`beforeinstallprompt`) support:

```bash
npx serve .
# or
python3 -m http.server 8080
```

Then open `http://localhost:8080` in Chrome, Edge, or Samsung Internet and click **Install App** in the top navigation bar.

## Features Included
- **+ Add Songs**: Import MP3, M4A, AAC, WAV, OGG, and FLAC files. By default, songs stay in that device's IndexedDB. Optional Supabase Storage setup below enables one shared library across devices.
- **100-Track Starter Library**: 15 playable CC0 Web Audio synthesized studio originals + 85 catalog demo entries ready for local audio attachment.
- **Full Player & Live Visualizer**: Mini-player, expanded full-screen player, Web Audio API spectrum visualizer, queue management, shuffle/repeat, sleep timer, playlists, favorites, dark/light themes, and keyboard shortcuts.

## Enable a Shared Song Library (Supabase)
The default IndexedDB library is private to each browser/device. To make new uploads visible on every phone:

1. Create a Supabase project and create a **public** Storage bucket named `lumen-songs`.
2. In Supabase SQL Editor, run these policies to allow the public website to list, upload, and delete files in that bucket:

   ```sql
   create policy "lumen_songs_anon_select"
     on storage.objects for select to anon
     using (bucket_id = 'lumen-songs');

   create policy "lumen_songs_anon_insert"
     on storage.objects for insert to anon
     with check (bucket_id = 'lumen-songs');

   create policy "lumen_songs_anon_delete"
     on storage.objects for delete to anon
     using (bucket_id = 'lumen-songs');
   ```

3. In `index.html`, find `CLOUD_CONFIG` and set `supabaseUrl` to the project's URL and `anonKey` to its **publishable/anon key** (`sb_publishable_...` or legacy `eyJ...`). Keep the bucket name `lumen-songs`. Never put a `service_role` or `sb_secret_` key in a website.
4. Redeploy the site to Netlify. Open the updated site on each phone; shared songs load automatically on start, when returning to the tab, or when tapping the **Sync** button. Upload new songs from any phone as usual.

Songs already saved in a phone's IndexedDB before enabling cloud storage can be uploaded from **Settings → Upload Device Songs to Cloud**. Since this setup intentionally allows anonymous access, anyone who can access the website can upload or delete shared songs. For a public website, add user authentication and stricter Storage policies before enabling writes.
