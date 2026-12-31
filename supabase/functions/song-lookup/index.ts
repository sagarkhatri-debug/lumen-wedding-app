// deno-lint-ignore-file
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SESSION_SECRET = Deno.env.get('SESSION_SECRET') || '';
const ALLOWED_ORIGINS = [
  'https://lumen-music-player.pages.dev',
  'https://lumen-wedding-music.pages.dev',
];
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

const ALLOWED_HOST_SUFFIXES = [
  'instagram.com',
  'instagr.am',
  'tiktok.com',
  'spotify.com',
  'spotify.link',
  'soundcloud.com',
  'youtube.com',
  'youtu.be',
  'facebook.com',
  'fb.watch',
  'fb.gg',
  'jiosaavn.com',
  'gaana.com',
  'wynk.in',
  'shazam.com',
  'music.apple.com',
  'deezer.com',
  'audiomack.com',
  'threads.net',
  'twitter.com',
  'x.com',
];

const GENERIC_TITLES = new Set([
  'instagram', 'tiktok', 'facebook', 'spotify', 'youtube', 'soundcloud', 'x', 'twitter', 'threads',
  'log in', 'login', 'sign up', 'page not found', 'watch', 'reels', 'video', 'audio', 'home',
  'listen on spotify', 'listen on apple music', 'jiosaavn', 'gaana', 'wynk music', 'shazam',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getCors(req: Request): { headers: Record<string, string>; blocked: boolean } {
  const origin = (req.headers.get('Origin') || '').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-lumen-token',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_DEV_ORIGIN_RE.test(origin))) {
    headers['Access-Control-Allow-Origin'] = origin;
    return { headers, blocked: false };
  }
  if (origin) return { headers, blocked: true };
  return { headers, blocked: false };
}

function jsonResp(status: number, body: Record<string, unknown>, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors },
  });
}

function b64UrlDecode(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

async function verifySessionToken(req: Request): Promise<boolean> {
  if (SESSION_SECRET.length < 16) return false;
  const rawToken = (req.headers.get('x-lumen-token') || '').trim();
  if (!rawToken || rawToken.length > 512) return false;
  const dotIdx = rawToken.indexOf('.');
  if (dotIdx <= 0 || rawToken.indexOf('.', dotIdx + 1) !== -1) return false;
  const payloadB64 = rawToken.slice(0, dotIdx);
  const sig = b64UrlDecode(rawToken.slice(dotIdx + 1));
  if (!sig || sig.length !== 32) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64)));
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ sig[i];
  if (diff !== 0) return false;
  const payloadBytes = b64UrlDecode(payloadB64);
  if (!payloadBytes) return false;
  try {
    const p = JSON.parse(decoder.decode(payloadBytes));
    return p?.v === 1 && typeof p.exp === 'number' && p.exp > Math.floor(Date.now() / 1000);
  } catch { return false; }
}

function getAllowedPlatform(u: URL): string | null {
  if (u.protocol !== 'https:') return null;
  if (u.port && u.port !== '443') return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || /^[\d.:[\]]+$/.test(host)) return null;
  const matched = ALLOWED_HOST_SUFFIXES.find((suf) => host === suf || host.endsWith('.' + suf));
  if (!matched) return null;
  if (matched.includes('instagram') || matched === 'instagr.am') return 'Instagram';
  if (matched.includes('tiktok')) return 'TikTok';
  if (matched.includes('spotify')) return 'Spotify';
  if (matched.includes('soundcloud')) return 'SoundCloud';
  if (matched.includes('youtu')) return 'YouTube';
  if (matched.includes('facebook') || matched.startsWith('fb.')) return 'Facebook';
  if (matched.includes('jiosaavn')) return 'JioSaavn';
  if (matched.includes('gaana')) return 'Gaana';
  if (matched.includes('wynk')) return 'Wynk';
  if (matched.includes('shazam')) return 'Shazam';
  if (matched.includes('apple')) return 'Apple Music';
  if (matched.includes('deezer')) return 'Deezer';
  if (matched.includes('audiomack')) return 'Audiomack';
  return 'Link';
}

function decodeHtmlEntities(s: string): string {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ''; } })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ''; } });
}

function cleanSongClue(raw: string): string {
  let s = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  // Clean Instagram/TikTok wrappers like: 'User on Instagram: "Song caption here"'
  const igQuote = s.match(/on Instagram:\s*["“”']([^"“”']{3,120})/i);
  if (igQuote && igQuote[1]) s = igQuote[1];
  s = s
    .replace(/\bon Instagram\b.*$/i, '')
    .replace(/\bon TikTok\b.*$/i, '')
    .replace(/\|\s*(Instagram|TikTok|Facebook|Spotify|YouTube|SoundCloud|JioSaavn|Gaana|Shazam).*$/i, '')
    .replace(/-\s*song\s*(and\s*lyrics)?\s*by\s*/i, ' ')
    .replace(/\b(official|full|video|audio|lyrical|lyrics|4k|hd|mp3|reels?|viral|trending|status|shorts?|subscribe|follow|like|share|comment)\b/gi, ' ')
    .replace(/#\S+/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/[\[\]|•·"'“”]+/g, ' ')
    .replace(/\([^)]{0,40}\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 2) return '';
  const low = s.toLowerCase();
  if (GENERIC_TITLES.has(low)) return '';
  if (/^https?:\/\//i.test(s)) return '';
  if (/^\d+\s*(likes?|comments?|views?)/i.test(s)) return '';
  return s.slice(0, 72);
}

function slugFromUrl(u: URL): string {
  const segs = decodeURIComponent(u.pathname || '')
    .split('/')
    .map((s) => s.replace(/[-_+]+/g, ' ').replace(/\b(reel|reels|p|s|share|watch|track|song|video|music|audio|shorts|album|artist|embed|intl|en|in|hi|pa)\b/gi, '').trim())
    .filter((s) => s.length >= 3 && !/^[a-zA-Z0-9_-]{9,}$/.test(s) && !/^\d+$/.test(s) && /[a-zA-Z]{2,}/.test(s));
  return segs.join(' ').trim().slice(0, 64);
}

const ALLOWED_FETCH_SUFFIXES = [
  ...ALLOWED_HOST_SUFFIXES,
  'noembed.com',
  'itunes.apple.com',
  'apple.com',
];

function isAllowedFetchUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (u.port && u.port !== '443') return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || /^[\d.:[\]]+$/.test(host)) return false;
    return ALLOWED_FETCH_SUFFIXES.some((suf) => host === suf || host.endsWith('.' + suf));
  } catch { return false; }
}

async function fetchTextLimited(url: string, timeoutMs = 4500, maxBytes = 220000): Promise<string> {
  if (!isAllowedFetchUrl(url)) return '';
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let currentUrl = url;
    let resp: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!isAllowedFetchUrl(currentUrl)) return '';
      resp = await fetch(currentUrl, {
        redirect: 'manual',
        signal: ac.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; LumenMusicBot/1.0)',
          'Accept': 'text/html,application/json;q=0.9,*/*;q=0.8',
        },
      });
      if (resp.status >= 300 && resp.status < 400) {
        try { await resp.body?.cancel(); } catch {}
        const loc = resp.headers.get('location');
        if (!loc) return '';
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) return '';
    const reader = resp.body?.getReader();
    if (!reader) return (await resp.text()).slice(0, maxBytes);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    try { await reader.cancel(); } catch {}
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
    return decoder.decode(merged);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

function extractMeta(html: string, key: string): string {
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${key}["']`, 'i');
  return decodeHtmlEntities((html.match(re1) || html.match(re2) || [])[1] || '').trim();
}

async function tryOEmbed(platform: string, rawUrl: string): Promise<{ title: string; artist: string; thumb: string }> {
  const endpoints: string[] = [];
  if (platform === 'Spotify') endpoints.push(`https://open.spotify.com/oembed?url=${encodeURIComponent(rawUrl)}`);
  if (platform === 'TikTok') endpoints.push(`https://www.tiktok.com/oembed?url=${encodeURIComponent(rawUrl)}`);
  endpoints.push(`https://noembed.com/embed?url=${encodeURIComponent(rawUrl)}`);

  for (const ep of endpoints) {
    const txt = await fetchTextLimited(ep, 4000, 32000);
    if (!txt) continue;
    try {
      const d = JSON.parse(txt);
      if (d && d.title && !d.error) {
        const cleaned = cleanSongClue(String(d.title));
        if (cleaned) {
          return {
            title: cleaned,
            artist: cleanSongClue(String(d.author_name || '')),
            thumb: typeof d.thumbnail_url === 'string' && /^https:\/\//i.test(d.thumbnail_url) ? d.thumbnail_url : '',
          };
        }
      }
    } catch {}
  }
  return { title: '', artist: '', thumb: '' };
}

Deno.serve(async (req: Request) => {
  const { headers: cors, blocked } = getCors(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: blocked ? 403 : 204, headers: cors });
  if (blocked) return jsonResp(403, { ok: false, error: 'Origin not allowed.' }, cors);
  if (req.method !== 'POST') return jsonResp(405, { ok: false, error: 'Method not allowed.' }, cors);
  if (!(await verifySessionToken(req))) return jsonResp(401, { ok: false, error: 'Unauthorized.' }, cors);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return jsonResp(400, { ok: false, error: 'Invalid JSON.' }, cors); }
  const rawUrl = typeof body.url === 'string' ? body.url.trim().slice(0, 500) : '';
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return jsonResp(400, { ok: false, error: 'Valid HTTPS URL required.' }, cors);

  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return jsonResp(400, { ok: false, error: 'Malformed URL.' }, cors); }
  const platform = getAllowedPlatform(parsed);
  if (!platform) {
    return jsonResp(200, { ok: true, unresolved: true, platform: 'Link', message: 'Domain not supported for automatic inspection. Type 2–3 words of the song name instead.' }, cors);
  }

  let title = '';
  let artist = '';
  let thumb = '';

  // 1) Try oEmbed endpoints first (fast & clean for Spotify, TikTok, YouTube, SoundCloud)
  const oe = await tryOEmbed(platform, parsed.toString());
  if (oe.title) {
    title = oe.title;
    artist = oe.artist;
    thumb = oe.thumb;
  }

  // 2) Server-side HTML meta inspection (catches pages blocked by browser CORS)
  if (!title) {
    const html = await fetchTextLimited(parsed.toString(), 4800, 220000);
    if (html) {
      const ogTitle = extractMeta(html, 'og:title');
      const twTitle = extractMeta(html, 'twitter:title');
      const ogDesc = extractMeta(html, 'og:description') || extractMeta(html, 'description');
      const ogImg = extractMeta(html, 'og:image');
      const docTitle = decodeHtmlEntities((html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || '');
      const candidates = [ogTitle, twTitle, docTitle, ogDesc];
      for (const c of candidates) {
        const cleaned = cleanSongClue(c);
        if (cleaned) {
          title = cleaned;
          break;
        }
      }
      if (!thumb && /^https:\/\//i.test(ogImg)) thumb = ogImg;
    }
  }

  // 3) Fallback to readable URL slug (never random IDs, never raw URLs!)
  if (!title) {
    const slug = slugFromUrl(parsed);
    if (slug) title = slug;
  }

  if (!title) {
    return jsonResp(200, {
      ok: true,
      unresolved: true,
      platform,
      message: `${platform} link locked/private — no song title exposed. Type 2–3 song words below to search full song on YouTube.`,
    }, cors);
  }

  const searchQuery = [title, artist].filter(Boolean).join(' ').trim().slice(0, 80);
  const results: Array<Record<string, unknown>> = [];

  // 4) Expand clue via iTunes Search API -> always output YouTube full-song search URLs!
  try {
    const itTxt = await fetchTextLimited(`https://itunes.apple.com/search?term=${encodeURIComponent(searchQuery)}&media=music&limit=5`, 4500, 64000);
    if (itTxt) {
      const idata = JSON.parse(itTxt);
      if (idata && Array.isArray(idata.results)) {
        for (const item of idata.results) {
          if (!item || !item.trackName) continue;
          const ft = String(item.trackName).trim();
          const fa = String(item.artistName || 'Unknown Artist').trim();
          const ytUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${ft} ${fa} full song`)}`;
          results.push({
            title: ft,
            artist: fa,
            album: String(item.collectionName || '').trim(),
            cover: String(item.artworkUrl100 || '').replace('100x100', '200x200'),
            durationSec: Math.round((Number(item.trackTimeMillis) || 0) / 1000),
            shareUrl: ytUrl,
            ytUrl,
          });
        }
      }
    }
  } catch {}

  const topYt = `https://www.youtube.com/results?search_query=${encodeURIComponent(`${searchQuery} full song`)}`;
  results.unshift({
    title,
    artist: artist ? `${artist} • From ${platform}` : `Extracted from ${platform} • Search Full Song on YouTube`,
    album: 'YouTube Full Song Search',
    cover: thumb || '',
    durationSec: 0,
    shareUrl: topYt,
    ytUrl: topYt,
  });

  return jsonResp(200, {
    ok: true,
    unresolved: false,
    platform,
    resolvedTitle: title,
    resolvedArtist: artist,
    searchQuery,
    results: results.slice(0, 6),
  }, cors);
});
