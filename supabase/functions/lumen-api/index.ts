// deno-lint-ignore-file
import { createClient } from "jsr:@supabase/supabase-js@2";

const BUCKET = (Deno.env.get('BUCKET_NAME') || 'lumen-songs').trim();
const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').trim();
const SERVICE_ROLE_KEY = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
const LOUNGE_PASSWORD = Deno.env.get('LOUNGE_PASSWORD') || '';
const DELETE_PIN = (Deno.env.get('DELETE_PIN') || '2009').trim();
const ADMIN_LOCK_PASSWORD = 'lumen2009';
const NISHA_ADMIN_LOCK_PASSWORD = 'lumen2007';
const ENV_ADMIN_LOCK_PASSWORD = (Deno.env.get('ADMIN_LOCK_PASSWORD') || '').trim();
const SESSION_SECRET = Deno.env.get('SESSION_SECRET') || '';
const ALLOWED_ORIGIN_RAW = (Deno.env.get('ALLOWED_ORIGIN') || '').trim();
const BACKUP_S3_ENDPOINT_RAW = (Deno.env.get('BACKUP_S3_ENDPOINT') || '').trim().replace(/\/+$/, '');
const BACKUP_S3_ENDPOINT = BACKUP_S3_ENDPOINT_RAW && !/^https?:\/\//i.test(BACKUP_S3_ENDPOINT_RAW) ? `https://${BACKUP_S3_ENDPOINT_RAW}` : BACKUP_S3_ENDPOINT_RAW;
const BACKUP_S3_BUCKET = (Deno.env.get('BACKUP_S3_BUCKET') || '').trim();
const BACKUP_S3_ACCESS_KEY_ID = (Deno.env.get('BACKUP_S3_ACCESS_KEY_ID') || '').trim();
const BACKUP_S3_SECRET_ACCESS_KEY = (Deno.env.get('BACKUP_S3_SECRET_ACCESS_KEY') || '').trim();
const BACKUP_S3_REGION_RAW = (Deno.env.get('BACKUP_S3_REGION') || '').trim();
const INFERRED_B2_REGION = (BACKUP_S3_ENDPOINT.match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i) || [])[1] || '';
const BACKUP_S3_REGION = BACKUP_S3_REGION_RAW && BACKUP_S3_REGION_RAW.toLowerCase() !== 'auto' ? BACKUP_S3_REGION_RAW : (INFERRED_B2_REGION || BACKUP_S3_REGION_RAW || 'auto');
const BACKUP_S3_LIMIT_BYTES = 10 * 1024 * 1024 * 1024;
const SUPABASE_FAILOVER_BYTES = 920 * 1024 * 1024;

function parseAllowedOrigins(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    let entry = part.trim().replace(/^['"]+|['"]+$/g, '').trim();
    if (!entry) continue;
    if (!/^https?:\/\//i.test(entry)) entry = `https://${entry}`;
    try {
      const origin = new URL(entry).origin;
      if (origin && origin !== 'null' && !out.includes(origin)) out.push(origin);
    } catch {}
  }
  return out;
}

const ALLOWED_ORIGINS = parseAllowedOrigins(ALLOWED_ORIGIN_RAW);
if (!ALLOWED_ORIGINS.includes('https://lumen-music-player.pages.dev')) {
  ALLOWED_ORIGINS.push('https://lumen-music-player.pages.dev');
}
if (!ALLOWED_ORIGINS.includes('https://lumen-wedding-music.pages.dev')) {
  ALLOWED_ORIGINS.push('https://lumen-wedding-music.pages.dev');
}
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

const MAX_BODY_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const SIGNED_READ_TTL_SEC = 14400;
const SESSION_TTL_SHORT_SEC = 12 * 3600;
const SESSION_TTL_REMEMBER_SEC = 10 * 365 * 24 * 3600;
const RATE_WINDOW_MS = 15 * 60 * 1000;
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
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.length > 0) {
    if (origin && (ALLOWED_ORIGINS.includes(origin) || LOCAL_DEV_ORIGIN_RE.test(origin))) {
      base['Access-Control-Allow-Origin'] = origin;
      return { headers: base, blocked: false };
    }
    if (origin) return { headers: base, blocked: true };
    return { headers: base, blocked: false };
  }
  base['Access-Control-Allow-Origin'] = origin || '*';
  return { headers: base, blocked: false };
}

const jsonResp = (status: number, body: Record<string, unknown>, cors: Record<string, string>, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...(extraHeaders || {}) } });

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
  } catch { return null; }
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const toHex = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
async function sha256Hex(str: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(str))));
}
async function hmacRaw(key: Uint8Array | string, msg: string): Promise<Uint8Array> {
  const kBytes = (typeof key === 'string' ? encoder.encode(key) : key) as BufferSource;
  const k = await crypto.subtle.importKey('raw', kBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(msg)));
}

const isBackupS3Configured = () => Boolean(BACKUP_S3_ENDPOINT && BACKUP_S3_BUCKET && BACKUP_S3_ACCESS_KEY_ID && BACKUP_S3_SECRET_ACCESS_KEY);

function getBackupS3MissingSecrets(): string[] {
  const missing: string[] = [];
  if (!BACKUP_S3_ENDPOINT) missing.push('BACKUP_S3_ENDPOINT');
  if (!BACKUP_S3_BUCKET) missing.push('BACKUP_S3_BUCKET');
  if (!BACKUP_S3_ACCESS_KEY_ID) missing.push('BACKUP_S3_ACCESS_KEY_ID');
  if (!BACKUP_S3_SECRET_ACCESS_KEY) missing.push('BACKUP_S3_SECRET_ACCESS_KEY');
  return missing;
}

const awsEnc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// Real AWS SigV4 S3 Presigner (works with Backblaze B2 & Cloudflare R2 — 10 GB Free)
async function presignBackupS3Url(method: 'GET' | 'PUT' | 'DELETE' | 'HEAD', objectKey: string, expiresSec = 3600, extraQuery?: Record<string, string>): Promise<string> {
  const ep = new URL(BACKUP_S3_ENDPOINT);
  const host = ep.host;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = BACKUP_S3_REGION || 'auto';
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const cleanKey = objectKey ? objectKey.split('/').map(awsEnc).join('/') : '';
  const canonicalUri = `/${awsEnc(BACKUP_S3_BUCKET)}${cleanKey ? '/' + cleanKey : ''}`;
  const params: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${BACKUP_S3_ACCESS_KEY_ID}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresSec)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  if (extraQuery) for (const [k, v] of Object.entries(extraQuery)) params.push([k, v]);
  const sortByteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const sortedQuery = params.map(([k, v]) => [awsEnc(k), awsEnc(v)] as [string, string]).sort((a, b) => sortByteOrder(a[0], b[0]) || sortByteOrder(a[1], b[1])).map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalReq = `${method}\n${canonicalUri}\n${sortedQuery}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const strToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalReq)}`;
  const kDate = await hmacRaw(`AWS4${BACKUP_S3_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, 's3');
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const sig = toHex(await hmacRaw(kSigning, strToSign));
  return `${ep.origin}${canonicalUri}?${sortedQuery}&X-Amz-Signature=${sig}`;
}

interface BackupS3Stats {
  ok: boolean;
  usedBytes: number;
  fileCount: number;
  songCount: number;
  metaKeys: string[];
  error: string;
}

async function getBackupS3Stats(): Promise<BackupS3Stats> {
  if (!isBackupS3Configured()) {
    return { ok: false, usedBytes: 0, fileCount: 0, songCount: 0, metaKeys: [], error: 'Secrets not configured' };
  }
  let usedBytes = 0;
  let fileCount = 0;
  const metaKeys: string[] = [];
  let token = '';
  try {
    for (let page = 0; page < 10; page++) {
      const q: Record<string, string> = { 'list-type': '2', 'max-keys': '1000' };
      if (token) q['continuation-token'] = token;
      const url = await presignBackupS3Url('GET', '', 300, q);
      const resp = await fetch(url);
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        const code = (txt.match(/<Code>([^<]+)<\/Code>/) || [])[1] || '';
        const msg = (txt.match(/<Message>([^<]+)<\/Message>/) || [])[1] || '';
        return { ok: false, usedBytes: 0, fileCount: 0, songCount: 0, metaKeys: [], error: `HTTP ${resp.status}${code ? ' ' + code : ''}${msg ? ': ' + msg.slice(0, 120) : ''}` };
      }
      const xml = await resp.text();
      const itemRe = /<Contents>([\s\S]*?)<\/Contents>/g;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(xml)) !== null) {
        const block = im[1];
        const km = block.match(/<Key>([^<]+)<\/Key>/);
        const sm = block.match(/<Size>(\d+)<\/Size>/);
        fileCount++;
        if (sm) usedBytes += Number(sm[1]) || 0;
        if (km) {
          const k = km[1].trim();
          if (META_PATH_RE.test(k)) metaKeys.push(k);
        }
      }
      const trunc = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
      const ntok = (xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1] || '';
      if (!trunc || !ntok) break;
      token = ntok.replace(/&amp;/g, '&');
    }
    return { ok: true, usedBytes, fileCount, songCount: metaKeys.length, metaKeys, error: '' };
  } catch (err: any) {
    return { ok: false, usedBytes: 0, fileCount: 0, songCount: 0, metaKeys: [], error: String(err?.message || 'Connection failed').slice(0, 140) };
  }
}

async function listBackupS3MetaKeys(): Promise<string[]> {
  return (await getBackupS3Stats()).metaKeys;
}

async function checkBackupS3Ping(): Promise<{ ok: boolean; error: string }> {
  if (!isBackupS3Configured()) return { ok: false, error: 'Secrets not configured' };
  try {
    const url = await presignBackupS3Url('GET', '', 120, { 'list-type': '2', 'max-keys': '1' });
    const resp = await fetch(url);
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    return { ok: true, error: '' };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || 'Unreachable').slice(0, 100) };
  }
}

async function getSupabaseStats(admin: any): Promise<{ usedBytes: number; songCount: number }> {
  let bytes = 0; let songCount = 0; let offset = 0;
  while (true) {
    const { data: page } = await admin.storage.from(BUCKET).list('', { limit: 1000, offset });
    if (!page || page.length === 0) break;
    for (const item of page) {
      bytes += Number(item?.metadata?.size || 0);
      if (typeof item?.name === 'string' && META_PATH_RE.test(item.name)) songCount++;
    }
    if (page.length < 1000) break;
    offset += 1000;
  }
  return { usedBytes: bytes, songCount };
}

async function getSupabaseUsedBytes(admin: any): Promise<number> {
  return (await getSupabaseStats(admin)).usedBytes;
}

async function getPasswordFingerprint(): Promise<string> { return base64UrlEncode(await hmacRaw(SESSION_SECRET, `pw-ver-v1::${LOUNGE_PASSWORD}`)).slice(0, 16); }
async function verifyPasswordConstantTime(candidate: string): Promise<boolean> { return timingSafeEqualBytes(await hmacRaw(SESSION_SECRET, `pw-check-v1::${LOUNGE_PASSWORD}`), await hmacRaw(SESSION_SECRET, `pw-check-v1::${candidate}`)); }
async function verifyDeletePinConstantTime(candidate: string): Promise<boolean> { return timingSafeEqualBytes(await hmacRaw(SESSION_SECRET, `del-pin-v1::${DELETE_PIN}`), await hmacRaw(SESSION_SECRET, `del-pin-v1::${candidate}`)); }
async function verifyAdminLockPasswordConstantTime(candidate: string, claimedName = '', existingAdminName = ''): Promise<boolean> {
  const claimIsNisha = (hasNishaName(claimedName) && !hasSagarName(claimedName)) || (!claimedName && hasNishaName(existingAdminName) && !hasSagarName(existingAdminName));
  if (claimIsNisha) {
    return timingSafeEqualBytes(
      await hmacRaw(SESSION_SECRET, `admin-lock-v1::${NISHA_ADMIN_LOCK_PASSWORD}`),
      await hmacRaw(SESSION_SECRET, `admin-lock-v1::${candidate}`),
    );
  }
  if (await timingSafeEqualBytes(await hmacRaw(SESSION_SECRET, `admin-lock-v1::${ADMIN_LOCK_PASSWORD}`), await hmacRaw(SESSION_SECRET, `admin-lock-v1::${candidate}`))) {
    return true;
  }
  if (ENV_ADMIN_LOCK_PASSWORD && ENV_ADMIN_LOCK_PASSWORD !== 'lumenadmin2009' && await timingSafeEqualBytes(await hmacRaw(SESSION_SECRET, `admin-lock-v1::${ENV_ADMIN_LOCK_PASSWORD}`), await hmacRaw(SESSION_SECRET, `admin-lock-v1::${candidate}`))) {
    return true;
  }
  return false;
}

async function issueSessionToken(remember: boolean): Promise<{ token: string; expiresAt: number }> {
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAtSec = nowSec + (remember ? SESSION_TTL_REMEMBER_SEC : SESSION_TTL_SHORT_SEC);
  const nonceBytes = new Uint8Array(16); crypto.getRandomValues(nonceBytes);
  const payload = { v: 1, iat: nowSec, exp: expiresAtSec, n: base64UrlEncode(nonceBytes), p: await getPasswordFingerprint() };
  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  return { token: `${payloadB64}.${base64UrlEncode(await hmacRaw(SESSION_SECRET, payloadB64))}`, expiresAt: expiresAtSec * 1000 };
}

async function verifySessionToken(req: Request): Promise<{ ok: boolean; expiresAt?: number }> {
  const rawToken = (req.headers.get('x-lumen-token') || '').trim();
  if (!rawToken || rawToken.length > 512) return { ok: false };
  const dotIdx = rawToken.indexOf('.');
  if (dotIdx <= 0 || rawToken.indexOf('.', dotIdx + 1) !== -1) return { ok: false };
  const payloadB64 = rawToken.slice(0, dotIdx);
  const providedSig = base64UrlDecode(rawToken.slice(dotIdx + 1));
  if (!providedSig || providedSig.length !== 32) return { ok: false };
  if (!timingSafeEqualBytes(await hmacRaw(SESSION_SECRET, payloadB64), providedSig)) return { ok: false };
  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) return { ok: false };
  let payload: { v?: number; exp?: number; p?: string };
  try { payload = JSON.parse(decoder.decode(payloadBytes)); } catch { return { ok: false }; }
  if (payload.v !== 1 || typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000) || typeof payload.p !== 'string') return { ok: false };
  if (!timingSafeEqualBytes(encoder.encode(payload.p), encoder.encode(await getPasswordFingerprint()))) return { ok: false };
  return { ok: true, expiresAt: payload.exp * 1000 };
}

const getClientIp = (req: Request) => (req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0] || req.headers.get('x-real-ip') || 'unknown').trim().slice(0, 64);
function checkRateLimit(ip: string) {
  const now = Date.now(); const rec = failedByIp.get(ip);
  if (!rec) return { limited: false, retryAfterSec: 0 };
  if (now >= rec.resetAt) { failedByIp.delete(ip); return { limited: false, retryAfterSec: 0 }; }
  return rec.count >= MAX_FAILED_ATTEMPTS ? { limited: true, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) } : { limited: false, retryAfterSec: 0 };
}
function recordFailedAttempt(ip: string) {
  const now = Date.now();
  if (failedByIp.size >= MAX_TRACKED_IPS) {
    for (const [k, v] of failedByIp) if (now >= v.resetAt) failedByIp.delete(k);
    if (failedByIp.size >= MAX_TRACKED_IPS) { const o = failedByIp.keys().next().value; if (o !== undefined) failedByIp.delete(o); }
  }
  const ex = failedByIp.get(ip);
  if (!ex || now >= ex.resetAt) failedByIp.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS }); else ex.count += 1;
}
const clearFailedAttempts = (ip: string) => { failedByIp.delete(ip); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanText = (v: unknown, fb: string, max: number) => ((typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim() : '') || fb).slice(0, max);
const SQL_XSS_ATTACK_RE = /(?:<\s*\/?\s*script\b|javascript\s*:|on(?:error|load|click|mouseover|focus)\s*=|;\s*(?:drop|delete|truncate|alter|insert|update|grant|revoke)\s+(?:table|from|into|database|schema|role|all)\b|\bunion\s+(?:all\s+)?select\b|\bor\s+['"]?1['"]?\s*=\s*['"]?1\b|--\s*$)/i;
const hasSqlOrXssPayload = (v: unknown) => typeof v === 'string' && SQL_XSS_ATTACK_RE.test(v);
const normalizeNameKey = (v: unknown) => cleanText(v, '', 48).toLowerCase().replace(/\s+/g, ' ').trim();
const sanitizeAudioMime = (v: unknown) => { const s = typeof v === 'string' ? v.trim().toLowerCase() : ''; return (s.startsWith('audio/') && s.length <= 64) ? s : 'audio/mpeg'; };
const sanitizeDeviceKey = (v: unknown) => typeof v === 'string' ? v.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) : '';

const hasSagarName = (raw: unknown) => /sagar/i.test(normalizeNameKey(raw));
const hasNishaName = (raw: unknown) => /nisha/i.test(normalizeNameKey(raw));
const isAdminReservedName = (raw: unknown) => hasSagarName(raw) || hasNishaName(raw);
async function matchesAdminName(admin: any, rawName: unknown): Promise<boolean> {
  if (hasSagarName(rawName) || hasNishaName(rawName)) return true;
  const nk = normalizeNameKey(rawName);
  if (!nk) return false;
  try {
    const { data: admins } = await admin.from('lumen_visitors').select('name').or('is_admin.eq.true,id.eq.1').limit(20);
    return Array.isArray(admins) && admins.some((a: any) => {
      const an = normalizeNameKey(a.name);
      return an && (an === nk || an.split(' ').some((w: string) => w.length >= 4 && w === nk));
    });
  } catch { return false; }
}
async function isExactAdminFullName(admin: any, rawName: unknown): Promise<boolean> {
  const nk = normalizeNameKey(rawName);
  if (!nk || nk === 'sagar' || nk === 'sagar khatri' || nk === 'nisha') return true;
  try {
    const { data: admins } = await admin.from('lumen_visitors').select('name').or('is_admin.eq.true,id.eq.1').limit(20);
    return Array.isArray(admins) && admins.some((a: any) => normalizeNameKey(a.name) === nk);
  } catch { return false; }
}
async function isNameTakenByAnotherDevice(admin: any, rawName: unknown, currentKey: string): Promise<boolean> {
  const tg = normalizeNameKey(rawName); if (!tg) return false;
  try { const { data: rows } = await admin.from('lumen_visitors').select('device_key, name').limit(500); return Array.isArray(rows) && rows.some((r: any) => String(r.device_key || '') !== currentKey && normalizeNameKey(r.name) === tg); } catch { return false; }
}
async function verifyPermanentAdmin(admin: any, rawDeviceKey: unknown) {
  const dk = sanitizeDeviceKey(rawDeviceKey); if (!dk || dk.length < 8) return { ok: false, isSuperAdmin: false };
  try {
    const { data: row } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', dk).maybeSingle();
    if (row && (row.is_admin === true || Number(row.id) === 1) && row.admin_locked !== true) {
      const rName = String(row.name || '').trim() || 'Sagar Khatri';
      const isSuperAdmin = Number(row.id) === 1 || hasSagarName(rName);
      return { ok: true, isSuperAdmin, visitorId: Number(row.id) || 1, name: rName };
    }
    return { ok: false, isSuperAdmin: false };
  } catch { return { ok: false, isSuperAdmin: false }; }
}
async function recordVisitorLocked(admin: any, rawDeviceKey: unknown, rawName: unknown, forceLockedNormal = false) {
  const dk = sanitizeDeviceKey(rawDeviceKey); const name = cleanText(rawName, '', 48); if (!dk || dk.length < 8 || !name) return { ok: true };
  try {
    const nowIso = new Date().toISOString();
    const { data: ex } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', dk).maybeSingle();
    if (ex && typeof ex.id === 'number') {
      if ((Number(ex.id) === 1 || ex.is_admin === true) && ex.admin_locked !== true) {
        return { ok: true, lockedName: String(ex.name || '').trim(), isAdmin: true };
      }
      const existingStr = String(ex.name || '').trim();
      if (existingStr.startsWith('__pending_normal_')) {
        await admin.from('lumen_visitors').update({ name, is_admin: false, admin_locked: forceLockedNormal || Boolean(ex.admin_locked), updated_at: nowIso }).eq('device_key', dk);
        return { ok: true, lockedName: name, isAdmin: false };
      }
      const en = normalizeNameKey(existingStr);
      if (en && normalizeNameKey(name) !== en) return { ok: false, lockedName: existingStr, mismatch: true, isAdmin: false };
      await admin.from('lumen_visitors').update({ updated_at: nowIso, admin_locked: forceLockedNormal || Boolean(ex.admin_locked) }).eq('device_key', dk);
      return { ok: true, lockedName: existingStr, isAdmin: false };
    }
    await admin.from('lumen_visitors').insert({ device_key: dk, name, is_admin: false, admin_locked: forceLockedNormal, created_at: nowIso, updated_at: nowIso });
    return { ok: true, lockedName: name, isAdmin: false };
  } catch { return { ok: true }; }
}

const DEFAULT_PRELOAD_SIGNAL = {
  preloadEpoch: 1,
  autoPreloadDefault: true,
  triggeredAt: null as string | null,
  triggeredBy: 'System Default',
  version: '1.2.11',
};
let cachedPreloadSignal: { value: typeof DEFAULT_PRELOAD_SIGNAL; at: number } | null = null;

async function getPreloadSignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedPreloadSignal && (now - cachedPreloadSignal.at) < 10000) {
    return cachedPreloadSignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value, updated_at').eq('key', 'preload_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        preloadEpoch: Number(parsed.preloadEpoch) || 1,
        autoPreloadDefault: parsed.autoPreloadDefault !== false,
        triggeredAt: typeof parsed.triggeredAt === 'string' ? parsed.triggeredAt : (data.updated_at || null),
        triggeredBy: cleanText(parsed.triggeredBy, 'Admin', 48),
        version: cleanText(parsed.version, '1.2.11', 24),
      };
      cachedPreloadSignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedPreloadSignal = { value: DEFAULT_PRELOAD_SIGNAL, at: now };
  return DEFAULT_PRELOAD_SIGNAL;
}

const DEFAULT_BRAND_SIGNAL = {
  appName: 'Lumen Music Player',
  shortName: 'Lumen Music',
  tagline: 'Spatial Studio Audio & Shared Cloud Player',
  installPath: '/install',
  version: '1.2.11',
};
let cachedBrandSignal: { value: typeof DEFAULT_BRAND_SIGNAL; at: number } | null = null;

async function getBrandSignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedBrandSignal && (now - cachedBrandSignal.at) < 30000) {
    return cachedBrandSignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value').eq('key', 'brand_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        appName: cleanText(parsed.appName, 'Lumen Music Player', 64),
        shortName: cleanText(parsed.shortName, 'Lumen Music', 32),
        tagline: cleanText(parsed.tagline, 'Spatial Studio Audio & Shared Cloud Player', 120),
        installPath: cleanText(parsed.installPath, '/install', 48),
        version: cleanText(parsed.version, '1.2.11', 24),
      };
      cachedBrandSignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedBrandSignal = { value: DEFAULT_BRAND_SIGNAL, at: now };
  return DEFAULT_BRAND_SIGNAL;
}

const sanitizeBrandField = (val: unknown, fallback: string, max: number) => {
  const cleaned = cleanText(val, fallback, max);
  if (/\bwedding\b/i.test(cleaned)) {
    return cleaned
      .replace(/\blumen\s+wedding\s*(music\s*)?(player|library|lounge)?\b/gi, 'Lumen Music Player')
      .replace(/\bwedding\s+music\b/gi, 'Lumen Music')
      .replace(/\bwedding\b/gi, 'Lumen Music')
      .trim()
      .slice(0, max) || fallback;
  }
  return cleaned;
};

const DEFAULT_CACHE_SIGNAL = {
  cacheClearEpoch: 1,
  autoClearCacheDefault: true,
  clearedAt: null as string | null,
  clearedBy: 'System Default',
  version: '1.2.11',
};
let cachedCacheSignal: { value: typeof DEFAULT_CACHE_SIGNAL; at: number } | null = null;

async function getCacheSignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedCacheSignal && (now - cachedCacheSignal.at) < 10000) {
    return cachedCacheSignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value, updated_at').eq('key', 'cache_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        cacheClearEpoch: Number(parsed.cacheClearEpoch) || 1,
        autoClearCacheDefault: parsed.autoClearCacheDefault !== false,
        clearedAt: typeof parsed.clearedAt === 'string' ? parsed.clearedAt : (data.updated_at || null),
        clearedBy: cleanText(parsed.clearedBy, 'System Default', 48),
        version: cleanText(parsed.version, '1.2.11', 24),
      };
      cachedCacheSignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedCacheSignal = { value: DEFAULT_CACHE_SIGNAL, at: now };
  return DEFAULT_CACHE_SIGNAL;
}

const DEFAULT_QUALITY_SIGNAL = {
  agentActive: true,
  agentName: 'Lumen Audio Quality Guard',
  minCloudKbps: 256,
  minCloudMonoKbps: 160,
  preserveIndexedDbOriginal: true,
  noDestructiveDowngrade: true,
  autoCompressNormalUploads: false,
  maxUncompressedMb: 14,
  status: 'active',
  version: '1.2.11',
};
let cachedQualitySignal: { value: typeof DEFAULT_QUALITY_SIGNAL; at: number } | null = null;

async function getQualitySignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedQualitySignal && (now - cachedQualitySignal.at) < 10000) {
    return cachedQualitySignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value, updated_at').eq('key', 'quality_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        agentActive: parsed.agentActive !== false,
        agentName: cleanText(parsed.agentName, 'Lumen Audio Quality Guard', 64),
        minCloudKbps: Math.max(192, Number(parsed.minCloudKbps) || 256),
        minCloudMonoKbps: Math.max(128, Number(parsed.minCloudMonoKbps) || 160),
        preserveIndexedDbOriginal: parsed.preserveIndexedDbOriginal !== false,
        noDestructiveDowngrade: parsed.noDestructiveDowngrade !== false,
        autoCompressNormalUploads: parsed.autoCompressNormalUploads === true,
        maxUncompressedMb: Math.max(9, Number(parsed.maxUncompressedMb) || 14),
        status: parsed.agentActive === false ? 'paused' : cleanText(parsed.status, 'active', 24),
        version: cleanText(parsed.version, '1.2.11', 24),
      };
      cachedQualitySignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedQualitySignal = { value: DEFAULT_QUALITY_SIGNAL, at: now };
  return DEFAULT_QUALITY_SIGNAL;
}

const DEFAULT_HARD_RELOAD_SIGNAL = {
  enabled: true,
  working: true,
  status: 'active',
  totalVerified: 0,
  totalRecovered: 0,
  lastEventType: 'armed',
  lastDeviceName: 'System Default',
  lastDeviceVersion: '1.2.11',
  lastVerifiedAt: null as string | null,
  lastRecoveredAt: null as string | null,
  watchdogMs: 5500,
  version: '1.2.11',
};
let cachedHardReloadSignal: { value: typeof DEFAULT_HARD_RELOAD_SIGNAL; at: number } | null = null;

async function getHardReloadSignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedHardReloadSignal && (now - cachedHardReloadSignal.at) < 10000) {
    return cachedHardReloadSignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value, updated_at').eq('key', 'hard_reload_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        enabled: parsed.enabled !== false,
        working: parsed.working !== false,
        status: parsed.enabled === false ? 'paused' : cleanText(parsed.status, 'active', 24),
        totalVerified: Math.max(0, Number(parsed.totalVerified) || 0),
        totalRecovered: Math.max(0, Number(parsed.totalRecovered) || 0),
        lastEventType: cleanText(parsed.lastEventType, 'armed', 32),
        lastDeviceName: cleanText(parsed.lastDeviceName, 'System Default', 48),
        lastDeviceVersion: cleanText(parsed.lastDeviceVersion, '1.2.11', 24),
        lastVerifiedAt: typeof parsed.lastVerifiedAt === 'string' ? parsed.lastVerifiedAt : null,
        lastRecoveredAt: typeof parsed.lastRecoveredAt === 'string' ? parsed.lastRecoveredAt : null,
        watchdogMs: Math.max(3000, Math.min(15000, Number(parsed.watchdogMs) || 5500)),
        version: cleanText(parsed.version, '1.2.11', 24),
      };
      cachedHardReloadSignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedHardReloadSignal = { value: DEFAULT_HARD_RELOAD_SIGNAL, at: now };
  return DEFAULT_HARD_RELOAD_SIGNAL;
}

const DEFAULT_SELF_HEAL_SIGNAL = {
  agentName: 'Lumen Extraordinary Self-Heal',
  allRounderOnline: true,
  autoHealEnabled: true,
  backendFixes: 0,
  clientFixes: 0,
  securityBlocks: 0,
  lastEvent: '14-Shield Extraordinary Self-Heal armed',
  lastFixedModule: 'all',
  lastAuditAt: null as string | null,
  subsystems: {
    boot: true,
    update: true,
    downloads: true,
    notifications: true,
    audioQuality: true,
    uiTheme: true,
    cache: true,
    cloudDb: true,
    hardReload: true,
    pwaLaunch: true,
    authNames: true,
    securityShield: true,
    mashupMix: true,
    djFx: true,
  },
  version: '1.2.16',
};
let cachedSelfHealSignal: { value: typeof DEFAULT_SELF_HEAL_SIGNAL; at: number } | null = null;
let lastBackendAuditMs = 0;

async function recordSecurityBlock(admin: any, moduleName: string, reason: string) {
  try {
    const prev = await getSelfHealSignal(admin, true);
    const nowIso = new Date().toISOString();
    const nextSignal = {
      ...prev,
      allRounderOnline: true,
      securityBlocks: (prev.securityBlocks || 0) + 1,
      lastEvent: `Blocked ${moduleName}: ${reason}`.slice(0, 140),
      lastFixedModule: 'securityShield',
      lastAuditAt: nowIso,
      version: '1.2.16',
    };
    await admin.from('lumen_runtime_config').upsert({
      key: 'self_heal_config',
      value: JSON.stringify(nextSignal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    cachedSelfHealSignal = { value: nextSignal, at: Date.now() };
  } catch {}
}

async function getSelfHealSignal(admin: any, bypassCache = false) {
  const now = Date.now();
  if (!bypassCache && cachedSelfHealSignal && (now - cachedSelfHealSignal.at) < 10000) {
    return cachedSelfHealSignal.value;
  }
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value, updated_at').eq('key', 'self_heal_config').maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      const val = {
        agentName: cleanText(parsed.agentName, 'Lumen Extraordinary Self-Heal', 64),
        allRounderOnline: parsed.allRounderOnline !== false,
        autoHealEnabled: parsed.autoHealEnabled !== false,
        backendFixes: Math.max(0, Number(parsed.backendFixes) || 0),
        clientFixes: Math.max(0, Number(parsed.clientFixes) || 0),
        securityBlocks: Math.max(0, Number(parsed.securityBlocks) || 0),
        lastEvent: cleanText(parsed.lastEvent, '14-Shield Extraordinary Self-Heal armed', 140),
        lastFixedModule: cleanText(parsed.lastFixedModule, 'all', 40),
        lastAuditAt: typeof parsed.lastAuditAt === 'string' ? parsed.lastAuditAt : (data.updated_at || null),
        subsystems: {
          boot: parsed.subsystems?.boot !== false,
          update: parsed.subsystems?.update !== false,
          downloads: parsed.subsystems?.downloads !== false,
          notifications: parsed.subsystems?.notifications !== false,
          audioQuality: parsed.subsystems?.audioQuality !== false,
          uiTheme: parsed.subsystems?.uiTheme !== false,
          cache: parsed.subsystems?.cache !== false,
          cloudDb: parsed.subsystems?.cloudDb !== false,
          hardReload: parsed.subsystems?.hardReload !== false,
          pwaLaunch: parsed.subsystems?.pwaLaunch !== false,
          authNames: parsed.subsystems?.authNames !== false,
          securityShield: parsed.subsystems?.securityShield !== false,
          mashupMix: parsed.subsystems?.mashupMix !== false,
          djFx: parsed.subsystems?.djFx !== false,
        },
        version: cleanText(parsed.version, '1.2.16', 24),
      };
      cachedSelfHealSignal = { value: val, at: now };
      return val;
    }
  } catch {}
  cachedSelfHealSignal = { value: DEFAULT_SELF_HEAL_SIGNAL, at: now };
  return DEFAULT_SELF_HEAL_SIGNAL;
}

async function runBackendSelfHealAudit(admin: any, force = false) {
  const now = Date.now();
  if (!force && (now - lastBackendAuditMs) < 5 * 60 * 1000) {
    return await getSelfHealSignal(admin);
  }
  lastBackendAuditMs = now;
  const prev = await getSelfHealSignal(admin, true);
  let fixes = 0;
  const notes: string[] = [];
  const nowIso = new Date().toISOString();

  // 1. Protect Permanent Admin ID #1 integrity automatically
  try {
    const { data: adm } = await admin.from('lumen_visitors').select('id, is_admin, admin_locked').eq('id', 1).maybeSingle();
    if (adm && (!adm.is_admin || adm.admin_locked)) {
      await admin.from('lumen_visitors').update({ is_admin: true, admin_locked: false, admin_failed_attempts: 0, updated_at: nowIso }).eq('id', 1);
      fixes++;
      notes.push('Restored Admin ID #1 lock flags');
    }
  } catch {}

  // 2. Clean stale >24h orphan __pending_normal_* rows so visitor queries stay crisp
  try {
    const cutoffIso = new Date(now - 24 * 3600 * 1000).toISOString();
    const { data: staleRows } = await admin.from('lumen_visitors').select('id, name, updated_at').like('name', '__pending_normal_%').lt('updated_at', cutoffIso).limit(50);
    if (Array.isArray(staleRows) && staleRows.length > 0) {
      for (const sr of staleRows) {
        await admin.from('lumen_visitors').delete().eq('id', sr.id).eq('is_admin', false);
      }
      fixes += staleRows.length;
      notes.push(`Purged ${staleRows.length} abandoned pending row(s)`);
    }
  } catch {}

  // 3. Ensure all core runtime config keys exist cleanly (self-seed if missing)
  try {
    const defaults: Array<[string, Record<string, unknown>]> = [
      ['brand_config', DEFAULT_BRAND_SIGNAL],
      ['cache_config', DEFAULT_CACHE_SIGNAL],
      ['quality_config', DEFAULT_QUALITY_SIGNAL],
      ['hard_reload_config', DEFAULT_HARD_RELOAD_SIGNAL],
      ['preload_config', DEFAULT_PRELOAD_SIGNAL],
    ];
    for (const [k, defVal] of defaults) {
      const { data: exCfg } = await admin.from('lumen_runtime_config').select('key, value').eq('key', k).maybeSingle();
      let broken = !exCfg || !exCfg.value;
      if (!broken && exCfg) {
        try { JSON.parse(exCfg.value); } catch { broken = true; }
      }
      if (broken) {
        await admin.from('lumen_runtime_config').upsert({ key: k, value: JSON.stringify(defVal), updated_at: nowIso }, { onConflict: 'key' });
        fixes++;
        notes.push(`Self-repaired runtime config: ${k}`);
      }
    }
  } catch {}

  const nextSignal = {
    ...prev,
    allRounderOnline: true,
    autoHealEnabled: true,
    backendFixes: (prev.backendFixes || 0) + fixes,
    lastEvent: notes.length > 0 ? notes[0] : (force ? 'Deep backend self-heal check clean (0 issues)' : prev.lastEvent),
    lastFixedModule: notes.length > 0 ? 'backend' : prev.lastFixedModule,
    lastAuditAt: nowIso,
    version: '1.2.13',
  };
  try {
    await admin.from('lumen_runtime_config').upsert({
      key: 'self_heal_config',
      value: JSON.stringify(nextSignal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
  } catch {}
  cachedSelfHealSignal = { value: nextSignal, at: Date.now() };
  return nextSignal;
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY_BYTES) return null;
  const raw = await req.text(); if (raw.length > MAX_BODY_BYTES) return null; if (!raw.trim()) return {};
  try { const p = JSON.parse(raw); return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : null; } catch { return null; }
}

Deno.serve(async (req: Request) => {
  const { headers: cors, blocked } = getCorsHeaders(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: blocked ? 403 : 204, headers: cors });
  if (blocked) return jsonResp(403, { error: 'Origin not allowed.' }, cors);
  if (req.method !== 'POST') return jsonResp(405, { error: 'Method not allowed.' }, cors);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !LOUNGE_PASSWORD || SESSION_SECRET.length < 16) return jsonResp(500, { error: 'Server security secrets are not configured.' }, cors);

  const body = await parseJsonBody(req);
  if (!body) return jsonResp(400, { error: 'Invalid or oversized JSON request.' }, cors);
  const action = typeof body.action === 'string' ? body.action : '';

  if (action === 'check-device-gate') {
    const dk = sanitizeDeviceKey(body.deviceKey);
    const dbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const [adminCheck, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal] = await Promise.all([
      verifyPermanentAdmin(dbAdmin, dk),
      getBrandSignal(dbAdmin),
      getPreloadSignal(dbAdmin),
      getCacheSignal(dbAdmin),
      getQualitySignal(dbAdmin),
      getHardReloadSignal(dbAdmin),
      runBackendSelfHealAudit(dbAdmin, false),
    ]);
    if (adminCheck.ok) {
      return jsonResp(200, { ok: true, mode: 'admin-password', isAdminDevice: true, name: adminCheck.name || 'Sagar Khatri', brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
    }
    if (dk && dk.length >= 8) {
      const { data: ex } = await dbAdmin.from('lumen_visitors').select('id, name, is_admin, admin_locked, admin_failed_attempts').eq('device_key', dk).maybeSingle();
      if (ex && typeof ex.id === 'number') {
        const exName = String(ex.name || '').trim();
        const isPending = exName.startsWith('__pending_normal_');
        if (!isPending && !ex.is_admin) {
          return jsonResp(200, { ok: true, mode: 'existing-visitor', isExisting: true, name: exName, adminLocked: Boolean(ex.admin_locked), brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
        }
        return jsonResp(200, { ok: true, mode: 'new-visitor', isNew: true, adminLocked: Boolean(ex.admin_locked), attemptsRemaining: Math.max(0, 3 - Number(ex.admin_failed_attempts || 0)), brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
      }
    }
    return jsonResp(200, { ok: true, mode: 'new-visitor', isNew: true, adminLocked: false, attemptsRemaining: 3, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
  }

  if (action === 'auto-enter-existing') {
    const dk = sanitizeDeviceKey(body.deviceKey);
    const remember = body.remember !== false;
    if (!dk || dk.length < 8) return jsonResp(404, { ok: false, error: 'Device not registered yet.' }, cors);
    const dbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    if ((await verifyPermanentAdmin(dbAdmin, dk)).ok) {
      return jsonResp(403, { ok: false, requiresAdminPassword: true, error: 'Admin device requires password unlock.' }, cors);
    }
    const { data: ex } = await dbAdmin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', dk).maybeSingle();
    const exName = ex ? String(ex.name || '').trim() : '';
    if (!ex || typeof ex.id !== 'number' || (ex.is_admin && ex.admin_locked !== true) || exName.startsWith('__pending_normal_')) {
      return jsonResp(404, { ok: false, error: 'New user registration required.' }, cors);
    }
    await dbAdmin.from('lumen_visitors').update({ updated_at: new Date().toISOString() }).eq('device_key', dk);
    const s = await issueSessionToken(remember);
    return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt, name: exName, nameLocked: true, isAdmin: false, adminLocked: Boolean(ex.admin_locked) }, cors);
  }

  if (action === 'unlock-admin-lock') {
    const dk = sanitizeDeviceKey(body.deviceKey);
    const pw = typeof body.password === 'string' ? body.password : '';
    const requestedName = cleanText(body.name, '', 48);
    const fatherNameOpt = cleanText(body.fatherName, '', 48);
    const remember = body.remember !== false;
    const dbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const adminCheck = await verifyPermanentAdmin(dbAdmin, dk);

    // Check if this device was already permanently shifted to normal users after 3 failed attempts
    let exRow: any = null;
    if (dk && dk.length >= 8) {
      const { data } = await dbAdmin.from('lumen_visitors').select('id, name, is_admin, admin_locked, admin_failed_attempts').eq('device_key', dk).maybeSingle();
      exRow = data;
    }
    if (!adminCheck.ok && exRow && exRow.admin_locked === true) {
      const existingValidName = exRow.name && !String(exRow.name).startsWith('__pending_normal_') ? String(exRow.name).trim() : '';
      const s = existingValidName ? await issueSessionToken(remember) : null;
      return jsonResp(403, {
        ok: false,
        shiftedToNormal: true,
        adminLocked: true,
        token: s?.token,
        expiresAt: s?.expiresAt,
        name: existingValidName || undefined,
        isAdmin: false,
        error: 'You are not Admin, that why you are shifted to normal users.'
      }, cors);
    }

    const isClaimingAdmin = adminCheck.ok || await matchesAdminName(dbAdmin, requestedName);
    if (!isClaimingAdmin) {
      return jsonResp(403, { ok: false, error: 'Admin password unlock requires an Admin name.' }, cors);
    }

    if (!pw || pw.length > 200 || !(await verifyAdminLockPasswordConstantTime(pw, requestedName, adminCheck.name || ''))) {
      // Existing verified Admin ID #1 keeps unlimited attempts ("no limit")
      if (adminCheck.ok) {
        return jsonResp(401, { ok: false, error: 'Incorrect Admin password. Please try again (unlimited attempts).' }, cors);
      }
      // New / claiming device gets 3 attempts -> permanently shifts to normal user on 3rd failure!
      const prevFails = Number(exRow?.admin_failed_attempts || 0);
      const nextFails = Math.min(3, prevFails + 1);
      const nowIso = new Date().toISOString();

      if (nextFails >= 3) {
        const cleanBase = cleanText(requestedName.split(/\s+/)[0], 'User', 24) || 'User';
        const suffix = (dk && dk.length >= 4) ? dk.slice(-4).toUpperCase() : Math.random().toString(36).slice(2, 6).toUpperCase();
        const shiftedName = (fatherNameOpt && fatherNameOpt.split(/\s+/).length >= 2 && !(await isExactAdminFullName(dbAdmin, fatherNameOpt)) && !(await isNameTakenByAnotherDevice(dbAdmin, fatherNameOpt, dk)))
          ? fatherNameOpt
          : `${cleanBase} (Normal #${suffix})`;
        if (dk && dk.length >= 8) {
          if (exRow && typeof exRow.id === 'number') {
            const finalKeep = (exRow.name && !String(exRow.name).startsWith('__pending_normal_')) ? String(exRow.name).trim() : shiftedName;
            await dbAdmin.from('lumen_visitors').update({ name: finalKeep, is_admin: false, admin_locked: true, admin_failed_attempts: 3, updated_at: nowIso }).eq('device_key', dk);
          } else {
            await dbAdmin.from('lumen_visitors').insert({ device_key: dk, name: shiftedName, is_admin: false, admin_locked: true, admin_failed_attempts: 3, created_at: nowIso, updated_at: nowIso });
          }
        }
        const s = await issueSessionToken(remember);
        return jsonResp(403, {
          ok: false,
          shiftedToNormal: true,
          adminLocked: true,
          attemptsLeft: 0,
          token: s.token,
          expiresAt: s.expiresAt,
          name: shiftedName,
          isAdmin: false,
          error: 'You are not Admin, that why you are shifted to normal users.'
        }, cors);
      }

      if (dk && dk.length >= 8) {
        if (exRow && typeof exRow.id === 'number') {
          await dbAdmin.from('lumen_visitors').update({ admin_failed_attempts: nextFails, is_admin: false, updated_at: nowIso }).eq('device_key', dk);
        } else {
          await dbAdmin.from('lumen_visitors').insert({ device_key: dk, name: `__pending_normal_${dk.slice(0, 8)}`, is_admin: false, admin_locked: false, admin_failed_attempts: nextFails, created_at: nowIso, updated_at: nowIso });
        }
      }
      const left = 3 - nextFails;
      return jsonResp(401, {
        ok: false,
        wrongAdminPassword: true,
        attemptsLeft: left,
        error: `Incorrect Admin password. ${left} attempt${left === 1 ? '' : 's'} left before shifting to normal user.`
      }, cors);
    }

    const adminFinalName = (requestedName && await matchesAdminName(dbAdmin, requestedName) ? requestedName : '') || adminCheck.name || 'Sagar Khatri';
    const grantedSuper = (exRow && Number(exRow.id) === 1) || hasSagarName(adminFinalName);
    const nowIso = new Date().toISOString();
    if (dk && dk.length >= 8) {
      if (exRow && typeof exRow.id === 'number') {
        await dbAdmin.from('lumen_visitors').update({ name: adminFinalName, is_admin: true, admin_locked: false, admin_failed_attempts: 0, updated_at: nowIso }).eq('device_key', dk);
      } else {
        await dbAdmin.from('lumen_visitors').insert({ device_key: dk, name: adminFinalName, is_admin: true, admin_locked: false, admin_failed_attempts: 0, created_at: nowIso, updated_at: nowIso });
      }
    }
    const s = await issueSessionToken(remember);
    return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt, name: adminFinalName, isAdmin: true, isSuperAdmin: grantedSuper }, cors);
  }

  if (action === 'unlock-by-name') {
    if (hasSqlOrXssPayload(body.name)) {
      const secAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
      await recordSecurityBlock(secAdmin, 'unlock-by-name', 'SQL/XSS payload rejected');
      return jsonResp(400, { ok: false, securityBlocked: true, error: 'Invalid characters detected. Please enter a plain normal name.' }, cors);
    }
    const rawName = cleanText(body.name, '', 48); const remember = body.remember === true; const deviceKey = sanitizeDeviceKey(body.deviceKey);
    const confirmNormal = body.confirmNormal === true;
    const dbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const adminCheck = await verifyPermanentAdmin(dbAdmin, deviceKey);
    if (adminCheck.ok) {
      return jsonResp(403, { ok: false, requiresAdminPassword: true, adminName: adminCheck.name || 'Sagar Khatri', error: 'Admin access: please enter your Admin password.' }, cors);
    }
    if (!rawName || rawName.length < 2) return jsonResp(400, { error: 'Please enter your real name to continue.' }, cors);

    let exRow: any = null;
    if (deviceKey && deviceKey.length >= 8) {
      const { data: ex } = await dbAdmin.from('lumen_visitors').select('id, name, is_admin, admin_locked, admin_failed_attempts').eq('device_key', deviceKey).maybeSingle();
      exRow = ex;
    }

    // Check if device already shifted/registered as non-admin
    if (exRow && typeof exRow.id === 'number' && !exRow.is_admin) {
      const exStr = String(exRow.name || '').trim();
      const isPending = exStr.startsWith('__pending_normal_');
      if (!isPending && !confirmNormal) {
        if (normalizeNameKey(exStr) && normalizeNameKey(rawName) !== normalizeNameKey(exStr)) {
          return jsonResp(403, { ok: false, nameMismatch: true, error: 'Apne real name se login kro jo first time login krte waqt dala tha.' }, cors);
        }
        await dbAdmin.from('lumen_visitors').update({ updated_at: new Date().toISOString() }).eq('device_key', deviceKey);
        const s = await issueSessionToken(remember);
        return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt, name: exStr, nameLocked: true, isAdmin: false, adminLocked: Boolean(exRow.admin_locked) }, cors);
      }
    }

    if (confirmNormal) {
      const words = rawName.split(/\s+/).filter(Boolean);
      if (words.length < 2 || await isExactAdminFullName(dbAdmin, rawName)) {
        return jsonResp(400, { ok: false, needsFatherName: true, error: 'Please enter both your name and your Father\'s name (e.g. Sagar Mahesh) to continue as a normal user.' }, cors);
      }
      const regN = await recordVisitorLocked(dbAdmin, deviceKey, rawName, true);
      if (!regN.ok && regN.mismatch) return jsonResp(403, { ok: false, nameMismatch: true, error: 'Apne real name se login kro jo first time login krte waqt dala tha.' }, cors);
      const s = await issueSessionToken(remember);
      return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt, name: regN.lockedName || rawName, nameLocked: true, isAdmin: false, adminLocked: true }, cors);
    }

    if (exRow && exRow.admin_locked === true) {
      const leftMsg = 'You are not Admin, that why you are shifted to normal users. Please enter your name with your Father\'s name.';
      return jsonResp(403, { ok: false, shiftedToNormal: true, adminLocked: true, error: leftMsg }, cors);
    }

    if (await matchesAdminName(dbAdmin, rawName)) {
      const fails = Number(exRow?.admin_failed_attempts || 0);
      return jsonResp(403, {
        ok: false,
        adminNameMatch: true,
        adminName: rawName,
        attemptsRemaining: Math.max(1, 3 - fails),
        error: "This is Admin's name. If you are Admin, enter the Admin password — otherwise enter your name with your Father's name."
      }, cors);
    }

    const reg = await recordVisitorLocked(dbAdmin, deviceKey, rawName, false);
    if (!reg.ok && reg.mismatch) return jsonResp(403, { ok: false, nameMismatch: true, error: 'Apne real name se login kro jo first time login krte waqt dala tha.' }, cors);
    const s = await issueSessionToken(remember); return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt, name: reg.lockedName || rawName, nameLocked: true, isAdmin: false }, cors);
  }

  if (action === 'unlock') {
    const ip = getClientIp(req); const rl = checkRateLimit(ip);
    if (rl.limited) return jsonResp(429, { error: 'Too many failed attempts. Please wait and try again.', retryAfterSec: rl.retryAfterSec }, cors, { 'Retry-After': String(rl.retryAfterSec) });
    const pw = typeof body.password === 'string' ? body.password : '';
    if (!pw || pw.length > 200 || !(await verifyPasswordConstantTime(pw))) { await sleep(FAILED_DELAY_MS); recordFailedAttempt(ip); return jsonResp(401, { error: 'Incorrect password.' }, cors); }
    clearFailedAttempts(ip);
    await recordVisitorLocked(createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }), body.deviceKey, body.visitorName);
    const s = await issueSessionToken(body.remember === true); return jsonResp(200, { ok: true, token: s.token, expiresAt: s.expiresAt }, cors);
  }

  const auth = await verifySessionToken(req);
  if (!auth.ok) return jsonResp(401, { error: 'Session invalid or expired. Please unlock again.' }, cors);
  if (action === 'verify-delete-pin') {
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    if (!pin || pin.length > 32 || !(await verifyDeletePinConstantTime(pin))) return jsonResp(403, { error: 'Incorrect password.' }, cors);
    return jsonResp(200, { ok: true }, cors);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  if (action === 'verify') {
    const [brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal] = await Promise.all([
      getBrandSignal(admin),
      getPreloadSignal(admin),
      getCacheSignal(admin),
      getQualitySignal(admin),
      getHardReloadSignal(admin),
      getSelfHealSignal(admin),
    ]);
    return jsonResp(200, { ok: true, expiresAt: auth.expiresAt, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
  }

  if (action === 'preload-status') {
    const [preloadSignal, cacheSignal, qualitySignal, hardReloadSignal] = await Promise.all([
      getPreloadSignal(admin, true),
      getCacheSignal(admin, true),
      getQualitySignal(admin, true),
      getHardReloadSignal(admin, true),
    ]);
    return jsonResp(200, { ok: true, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal }, cors);
  }

  if (action === 'cache-status') {
    const [cacheSignal, qualitySignal, hardReloadSignal] = await Promise.all([
      getCacheSignal(admin, true),
      getQualitySignal(admin),
      getHardReloadSignal(admin, true),
    ]);
    return jsonResp(200, { ok: true, cacheSignal, qualitySignal, hardReloadSignal }, cors);
  }

  if (action === 'quality-status') {
    const qualitySignal = await getQualitySignal(admin, true);
    return jsonResp(200, { ok: true, qualitySignal }, cors);
  }

  if (action === 'hard-reload-status') {
    const hardReloadSignal = await getHardReloadSignal(admin, true);
    return jsonResp(200, { ok: true, hardReloadSignal }, cors);
  }

  if (action === 'self-heal-status') {
    const selfHealSignal = await runBackendSelfHealAudit(admin, body.forceAudit === true);
    return jsonResp(200, { ok: true, selfHealSignal }, cors);
  }

  if (action === 'report-self-heal') {
    const prev = await getSelfHealSignal(admin, true);
    const nowIso = new Date().toISOString();
    const fixedModule = cleanText(body.module, 'client', 40);
    const eventNote = cleanText(body.event, 'Auto-repaired transient error cleanly', 140);
    const delta = Math.max(0, Math.min(20, Number(body.fixesDelta) || 1));
    const nextSignal = {
      ...prev,
      allRounderOnline: true,
      autoHealEnabled: true,
      clientFixes: (prev.clientFixes || 0) + delta,
      lastEvent: eventNote,
      lastFixedModule: fixedModule,
      lastAuditAt: nowIso,
      version: cleanText(body.version, '1.2.11', 24),
    };
    try {
      await admin.from('lumen_runtime_config').upsert({
        key: 'self_heal_config',
        value: JSON.stringify(nextSignal),
        updated_at: nowIso,
      }, { onConflict: 'key' });
    } catch {}
    cachedSelfHealSignal = { value: nextSignal, at: Date.now() };
    return jsonResp(200, { ok: true, selfHealSignal: nextSignal }, cors);
  }

  if (action === 'report-hard-reload') {
    const prev = await getHardReloadSignal(admin, true);
    const nowIso = new Date().toISOString();
    const evType = cleanText(body.eventType, 'verified', 32);
    const isRec = evType === 'recovered' || evType === 'stuck-watchdog' || evType === 'version-mismatch-recovery';
    const isVer = evType === 'verified' || evType === 'manual-test' || isRec;
    const devName = cleanText(body.deviceName, prev.lastDeviceName || 'User Device', 48);
    const devVer = cleanText(body.deviceVersion, '1.2.11', 24);
    const signal = {
      enabled: prev.enabled !== false,
      working: true,
      status: prev.enabled === false ? 'paused' : 'active',
      totalVerified: (prev.totalVerified || 0) + (isVer ? 1 : 0),
      totalRecovered: (prev.totalRecovered || 0) + (isRec ? 1 : 0),
      lastEventType: evType,
      lastDeviceName: devName,
      lastDeviceVersion: devVer,
      lastVerifiedAt: isVer ? nowIso : prev.lastVerifiedAt,
      lastRecoveredAt: isRec ? nowIso : prev.lastRecoveredAt,
      watchdogMs: prev.watchdogMs || 5500,
      version: devVer,
    };
    try {
      await admin.from('lumen_runtime_config').upsert({
        key: 'hard_reload_config',
        value: JSON.stringify(signal),
        updated_at: nowIso,
      }, { onConflict: 'key' });
    } catch {}
    cachedHardReloadSignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, hardReloadSignal: signal }, cors);
  }

  if (action === 'toggle-auto-hard-reload') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const prev = await getHardReloadSignal(admin, true);
    const nowIso = new Date().toISOString();
    const enabled = body.enabled !== false;
    const signal = {
      ...prev,
      enabled,
      working: enabled,
      status: enabled ? 'active' : 'paused',
      lastEventType: enabled ? 'admin-enabled' : 'admin-paused',
      lastDeviceName: adm.name || 'Sagar Khatri',
      version: cleanText(body.version, '1.2.11', 24),
    };
    const { error: upErr } = await admin.from('lumen_runtime_config').upsert({
      key: 'hard_reload_config',
      value: JSON.stringify(signal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    if (upErr) return jsonResp(502, { error: 'Could not update Auto Hard Reload setting.' }, cors);
    cachedHardReloadSignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, hardReloadSignal: signal }, cors);
  }

  if (action === 'toggle-quality-guard') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const prev = await getQualitySignal(admin, true);
    const nowIso = new Date().toISOString();
    const active = body.enabled !== false;
    const signal = {
      agentActive: active,
      agentName: 'Lumen Audio Quality Guard',
      minCloudKbps: Math.max(192, Number(body.minCloudKbps) || prev.minCloudKbps || 256),
      minCloudMonoKbps: Math.max(128, Number(body.minCloudMonoKbps) || prev.minCloudMonoKbps || 160),
      preserveIndexedDbOriginal: true,
      noDestructiveDowngrade: true,
      autoCompressNormalUploads: false,
      maxUncompressedMb: Math.max(9, Number(body.maxUncompressedMb) || prev.maxUncompressedMb || 14),
      status: active ? 'active' : 'paused',
      version: cleanText(body.version, '1.2.11', 24),
    };
    const { error: upErr } = await admin.from('lumen_runtime_config').upsert({
      key: 'quality_config',
      value: JSON.stringify(signal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    if (upErr) return jsonResp(502, { error: 'Could not update Audio Quality Guard.' }, cors);
    cachedQualitySignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, qualitySignal: signal }, cors);
  }

  if (action === 'toggle-auto-clear-cache') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const prev = await getCacheSignal(admin, true);
    const nowIso = new Date().toISOString();
    const signal = {
      cacheClearEpoch: prev.cacheClearEpoch || 1,
      autoClearCacheDefault: body.enabled !== false,
      clearedAt: prev.clearedAt || nowIso,
      clearedBy: adm.name || prev.clearedBy || 'Admin',
      version: cleanText(body.version, '1.2.11', 24),
    };
    const { error: upErr } = await admin.from('lumen_runtime_config').upsert({
      key: 'cache_config',
      value: JSON.stringify(signal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    if (upErr) return jsonResp(502, { error: 'Could not update auto cache setting.' }, cors);
    cachedCacheSignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, cacheSignal: signal }, cors);
  }

  if (action === 'trigger-global-cache-clear') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const prev = await getCacheSignal(admin, true);
    const nowIso = new Date().toISOString();
    const signal = {
      cacheClearEpoch: Date.now(),
      autoClearCacheDefault: prev.autoClearCacheDefault !== false,
      clearedAt: nowIso,
      clearedBy: adm.name || 'Sagar Khatri',
      version: cleanText(body.version, '1.2.11', 24),
    };
    const { error: upErr } = await admin.from('lumen_runtime_config').upsert({
      key: 'cache_config',
      value: JSON.stringify(signal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    if (upErr) return jsonResp(502, { error: 'Could not trigger global cache clear.' }, cors);
    cachedCacheSignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, cacheSignal: signal }, cors);
  }

  if (action === 'trigger-global-preload') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const nowIso = new Date().toISOString();
    const signal = {
      preloadEpoch: Date.now(),
      autoPreloadDefault: true,
      triggeredAt: nowIso,
      triggeredBy: adm.name || 'Sagar Khatri',
      version: cleanText(body.version, '1.2.11', 24),
    };
    const { error: upErr } = await admin.from('lumen_runtime_config').upsert({
      key: 'preload_config',
      value: JSON.stringify(signal),
      updated_at: nowIso,
    }, { onConflict: 'key' });
    if (upErr) return jsonResp(502, { error: 'Could not save global preload trigger.' }, cors);
    cachedPreloadSignal = { value: signal, at: Date.now() };
    return jsonResp(200, { ok: true, preloadSignal: signal }, cors);
  }

  if (action === 'agent-health') {
    const [dbRes, storeRes, b2Res, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal] = await Promise.all([
      admin.from('lumen_visitors').select('id').limit(1),
      admin.storage.from(BUCKET).list('', { limit: 1 }),
      isBackupS3Configured() ? checkBackupS3Ping() : Promise.resolve({ ok: false, error: 'Not configured' }),
      getBrandSignal(admin),
      getPreloadSignal(admin),
      getCacheSignal(admin),
      getQualitySignal(admin),
      getHardReloadSignal(admin),
      runBackendSelfHealAudit(admin, body.forceAudit === true),
    ]);
    const dbOk = !dbRes.error;
    const storageOk = !storeRes.error;
    const backupConfigured = isBackupS3Configured();
    return jsonResp(200, {
      ok: dbOk && storageOk,
      agentOnline: true,
      version: '55',
      checks: {
        dbOk,
        storageOk,
        backupConfigured,
        backupOk: b2Res.ok,
        backupError: b2Res.error,
        qualityGuardOk: Boolean(qualitySignal.agentActive),
        hardReloadOk: Boolean(hardReloadSignal.enabled && hardReloadSignal.working),
        allRounderOk: Boolean(selfHealSignal.allRounderOnline && dbOk && storageOk),
      },
      brandSignal,
      preloadSignal,
      cacheSignal,
      qualitySignal,
      hardReloadSignal,
      selfHealSignal,
      serverTime: Date.now(),
    }, cors);
  }

  if (action === 'storage-status') {
    if (!(await verifyPermanentAdmin(admin, body.deviceKey)).ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const [supaStats, backupStats] = await Promise.all([
      getSupabaseStats(admin),
      isBackupS3Configured()
        ? getBackupS3Stats()
        : Promise.resolve({ ok: false, usedBytes: 0, fileCount: 0, songCount: 0, metaKeys: [], error: 'Secrets not configured' }),
    ]);
    return jsonResp(200, {
      ok: true,
      supabaseUsedBytes: supaStats.usedBytes,
      supabaseSongCount: supaStats.songCount,
      supabaseLimitBytes: 1024 * 1024 * 1024,
      failoverBytes: SUPABASE_FAILOVER_BYTES,
      backupConfigured: isBackupS3Configured(),
      backupProvider: isBackupS3Configured() ? (BACKUP_S3_ENDPOINT.includes('r2.cloudflarestorage.com') ? 'Cloudflare R2 (10 GB Free)' : (BACKUP_S3_ENDPOINT.includes('backblazeb2.com') ? 'Backblaze B2 (10 GB Free)' : 'Backup S3 Storage')) : 'Not connected yet',
      backupHealthOk: backupStats.ok,
      backupUsedBytes: backupStats.usedBytes,
      backupFileCount: backupStats.fileCount,
      backupSongCount: backupStats.songCount,
      backupLimitBytes: BACKUP_S3_LIMIT_BYTES,
      backupRegion: isBackupS3Configured() ? BACKUP_S3_REGION : '',
      backupError: isBackupS3Configured() ? backupStats.error : '',
      backupMissing: getBackupS3MissingSecrets(),
    }, cors);
  }

  if (action === 'check-access') {
    const dk = sanitizeDeviceKey(body.deviceKey);
    const [ar, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal] = await Promise.all([
      verifyPermanentAdmin(admin, dk),
      getBrandSignal(admin),
      getPreloadSignal(admin),
      getCacheSignal(admin),
      getQualitySignal(admin),
      getHardReloadSignal(admin),
      getSelfHealSignal(admin),
    ]);
    if (ar.ok) return jsonResp(200, { ok: true, allowed: true, isAdmin: true, isSuperAdmin: Boolean(ar.isSuperAdmin), name: ar.name || 'Sagar Khatri', brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
    if (!dk || dk.length < 8) return jsonResp(200, { ok: true, allowed: false, reason: 'reverify', brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
    const { data: vr } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', dk).maybeSingle();
    const vrName = vr ? String(vr.name || '').trim() : '';
    if (!vr || typeof vr.id !== 'number' || vrName.startsWith('__pending_normal_')) return jsonResp(200, { ok: true, allowed: false, reason: 'reverify', brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
    return jsonResp(200, { ok: true, allowed: true, isAdmin: Boolean((vr.is_admin === true || Number(vr.id) === 1) && vr.admin_locked !== true), name: vrName, nameLocked: true, brandSignal, preloadSignal, cacheSignal, qualitySignal, hardReloadSignal, selfHealSignal }, cors);
  }

  if (action === 'save-shifted-father-name') {
    if (hasSqlOrXssPayload(body.name)) {
      await recordSecurityBlock(admin, 'save-shifted-father-name', 'SQL/XSS payload rejected');
      return jsonResp(400, { ok: false, securityBlocked: true, error: 'Invalid characters detected. Please enter a plain normal name.' }, cors);
    }
    const dk = sanitizeDeviceKey(body.deviceKey);
    const fullName = cleanText(body.name, '', 48);
    if (!dk || dk.length < 8 || !fullName || fullName.split(/\s+/).filter(Boolean).length < 2) {
      return jsonResp(400, { ok: false, error: 'Please enter both your name and your Father\'s name.' }, cors);
    }
    if (await isExactAdminFullName(admin, fullName)) {
      return jsonResp(400, { ok: false, error: 'Please include your own Father\'s name.' }, cors);
    }
    const { data: vr } = await admin.from('lumen_visitors').select('id, is_admin').eq('device_key', dk).maybeSingle();
    if (!vr || vr.is_admin === true || Number(vr.id) === 1) {
      return jsonResp(403, { ok: false, error: 'Cannot update this account.' }, cors);
    }
    await admin.from('lumen_visitors').update({ name: fullName, admin_locked: true, is_admin: false, updated_at: new Date().toISOString() }).eq('device_key', dk);
    return jsonResp(200, { ok: true, name: fullName, isAdmin: false, adminLocked: true }, cors);
  }

  if (action === 'register-visitor') {
    if (hasSqlOrXssPayload(body.name)) {
      await recordSecurityBlock(admin, 'register-visitor', 'SQL/XSS payload rejected');
      return jsonResp(400, { ok: false, securityBlocked: true, error: 'Invalid characters detected. Please enter a plain normal name.' }, cors);
    }
    const dk = sanitizeDeviceKey(body.deviceKey); const ac = await verifyPermanentAdmin(admin, dk);
    if (!ac.ok && isAdminReservedName(body.name)) return jsonResp(403, { ok: false, adminReserved: true, error: 'This name is reserved for the Admin.' }, cors);
    const reg = await recordVisitorLocked(admin, dk, body.name);
    if (!reg.ok && reg.mismatch) return jsonResp(403, { ok: false, nameMismatch: true, lockedName: reg.lockedName, error: 'Name is permanently locked to this device.' }, cors);
    return jsonResp(200, { ok: true, lockedName: reg.lockedName, nameLocked: !reg.isAdmin }, cors);
  }

  if (action === 'check-admin') {
    const ca = await verifyPermanentAdmin(admin, body.deviceKey);
    return jsonResp(200, { ok: true, isAdmin: ca.ok, isSuperAdmin: Boolean(ca.isSuperAdmin) }, cors);
  }

  if (action === 'list-visitors') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const { data: rows, error: vErr } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked, created_at, updated_at').order('id', { ascending: true }).limit(200);
    if (vErr) return jsonResp(502, { error: 'Could not load visitor list.' }, cors);
    const cleanRows = (rows || [])
      .filter((r: any) => !String(r.name || '').startsWith('__pending_normal_'))
      .map((r: any) => ({
        ...r,
        is_super_admin: Boolean((Number(r.id) === 1 || (r.is_admin === true && hasSagarName(r.name))) && r.admin_locked !== true),
      }));
    return jsonResp(200, { ok: true, isSuperAdmin: Boolean(adm.isSuperAdmin), visitors: cleanRows }, cors);
  }

  if (action === 'remove-visitor') {
    const adm = await verifyPermanentAdmin(admin, body.deviceKey);
    if (!adm.ok) return jsonResp(403, { error: 'Admin access required.' }, cors);
    const tid = Number(body.targetId || 0);
    if (!Number.isInteger(tid) || tid <= 1) return jsonResp(400, { error: 'Super Admin (ID #1) cannot be removed.' }, cors);
    const { data: tgt } = await admin.from('lumen_visitors').select('id, name, device_key, is_admin').eq('id', tid).maybeSingle();
    if (!tgt) return jsonResp(404, { error: 'User not found.' }, cors);
    const tgtIsSuper = Number(tgt.id) === 1 || (tgt.is_admin === true && hasSagarName(tgt.name));
    if (tgtIsSuper) return jsonResp(403, { error: 'Super Admin cannot be removed.' }, cors);
    if (tgt.is_admin === true && !adm.isSuperAdmin) {
      return jsonResp(403, { error: 'Only Super Admin (Sagar) can remove another Admin.' }, cors);
    }
    const { error: de } = await admin.from('lumen_visitors').delete().eq('id', tid);
    if (de) return jsonResp(502, { error: 'Could not remove user.' }, cors);
    if (tgt.device_key) {
      try { await admin.from('lumen_chat_members').delete().eq('device_key', tgt.device_key); } catch {}
    }
    return jsonResp(200, { ok: true, removedId: tid, removedName: tgt.name, wasAdmin: tgt.is_admin === true }, cors);
  }

  if (action === 'list') {
    const supaMetaNames: string[] = []; let offset = 0;
    while (true) {
      const { data: page, error: le } = await admin.storage.from(BUCKET).list('', { limit: 1000, offset, sortBy: { column: 'created_at', order: 'desc' } });
      if (le) return jsonResp(502, { error: 'Could not list private library.' }, cors);
      if (!page || page.length === 0) break;
      for (const item of page) if (item?.name && META_PATH_RE.test(item.name)) supaMetaNames.push(item.name);
      if (page.length < 1000) break; offset += 1000;
    }
    const supaTracks: any[] = [];
    let sIdx = 0;
    const sWorkers = Array.from({ length: Math.min(16, Math.max(1, supaMetaNames.length)) }, async () => {
      while (sIdx < supaMetaNames.length) {
        const metaName = supaMetaNames[sIdx++];
        if (!metaName) continue;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const { data: blob, error } = await admin.storage.from(BUCKET).download(metaName);
            if (error || !blob) throw new Error('err');
            const meta = JSON.parse(await blob.text());
            const id = typeof meta?.id === 'string' ? meta.id : ''; const ap = typeof meta?.audioPath === 'string' ? meta.audioPath : '';
            const am = ap.match(AUDIO_PATH_RE); const mm = metaName.match(META_PATH_RE);
            if (!ID_RE.test(id) || !am || !mm || am[1] !== id || mm[1] !== id) break;
            supaTracks.push({ id, title: cleanText(meta.title, 'Untitled Track', 200), artist: cleanText(meta.artist, 'Unknown Artist', 160), album: sanitizeBrandField(meta.album, 'Shared Library', 160), genre: sanitizeBrandField(meta.genre, 'Shared Audio', 80), duration: Math.max(0, Math.round(Number(meta.duration) || 0)), size: Math.max(0, Math.round(Number(meta.size) || 0)), mimeType: sanitizeAudioMime(meta.mimeType), addedAt: Number(meta.addedAt) || Date.now(), uploadedBy: cleanText(meta.uploadedBy, '', 48), source: cleanText(meta.source, '', 40), audioPath: ap, metadataPath: metaName, storage: 'supabase' });
            break;
          } catch {
            if (attempt === 0) await sleep(160);
          }
        }
      }
    });
    await Promise.all(sWorkers);

    const urlByPath = new Map<string, string>();
    const signPaths = supaTracks.map((t) => t.audioPath);
    for (let i = 0; i < signPaths.length; i += 50) {
      const chunk = signPaths.slice(i, i + 50);
      const { data: sl } = await admin.storage.from(BUCKET).createSignedUrls(chunk, SIGNED_READ_TTL_SEC);
      if (Array.isArray(sl)) for (const it of sl) if (it?.path && it.signedUrl && !it.error) urlByPath.set(it.path, it.signedUrl);
    }
    const exp = Date.now() + SIGNED_READ_TTL_SEC * 1000;
    const enrichedSupa = supaTracks.map((t) => ({ ...t, signedUrl: urlByPath.get(t.audioPath) || null, signedUrlExpiresAt: exp }));

    // Merge Backup 10 GB S3 tracks seamlessly if configured (bounded concurrency)
    const enrichedBackup: any[] = [];
    if (isBackupS3Configured()) {
      const bKeys = await listBackupS3MetaKeys();
      let bIdx = 0;
      const bWorkers = Array.from({ length: Math.min(16, Math.max(1, bKeys.length)) }, async () => {
        while (bIdx < bKeys.length) {
          const metaName = bKeys[bIdx++];
          if (!metaName) continue;
          try {
            const gu = await presignBackupS3Url('GET', metaName, 300);
            const r = await fetch(gu); if (!r.ok) continue;
            const meta = await r.json();
            const id = typeof meta?.id === 'string' ? meta.id : ''; const ap = typeof meta?.audioPath === 'string' ? meta.audioPath : '';
            const am = ap.match(AUDIO_PATH_RE); const mm = metaName.match(META_PATH_RE);
            if (!ID_RE.test(id) || !am || !mm || am[1] !== id || mm[1] !== id) continue;
            const signedUrl = await presignBackupS3Url('GET', ap, SIGNED_READ_TTL_SEC);
            enrichedBackup.push({ id, title: cleanText(meta.title, 'Untitled Track', 200), artist: cleanText(meta.artist, 'Unknown Artist', 160), album: sanitizeBrandField(meta.album, 'Shared Library', 160), genre: sanitizeBrandField(meta.genre, 'Shared Audio', 80), duration: Math.max(0, Math.round(Number(meta.duration) || 0)), size: Math.max(0, Math.round(Number(meta.size) || 0)), mimeType: sanitizeAudioMime(meta.mimeType), addedAt: Number(meta.addedAt) || Date.now(), uploadedBy: cleanText(meta.uploadedBy, '', 48), source: cleanText(meta.source, '', 40), audioPath: ap, metadataPath: metaName, storage: 'backup', signedUrl, signedUrlExpiresAt: exp });
          } catch {}
        }
      });
      await Promise.all(bWorkers);
    }

    const [brandSignal, preloadSignal, cacheSignal, qualitySignal, selfHealSignal] = await Promise.all([
      getBrandSignal(admin),
      getPreloadSignal(admin),
      getCacheSignal(admin),
      getQualitySignal(admin),
      getSelfHealSignal(admin),
    ]);
    return jsonResp(200, { ok: true, tracks: [...enrichedSupa, ...enrichedBackup], expiresAt: auth.expiresAt, brandSignal, preloadSignal, cacheSignal, qualitySignal, selfHealSignal }, cors);
  }

  if (action === 'sign-read') {
    const audioPath = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    if (!AUDIO_PATH_RE.test(audioPath)) return jsonResp(400, { error: 'Invalid audio path.' }, cors);
    if (body.storage === 'backup' && isBackupS3Configured()) {
      const signedUrl = await presignBackupS3Url('GET', audioPath, SIGNED_READ_TTL_SEC);
      return jsonResp(200, { ok: true, signedUrl, signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000 }, cors);
    }
    const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(audioPath, SIGNED_READ_TTL_SEC);
    if (error || !data?.signedUrl) return jsonResp(404, { error: 'Could not sign audio URL.' }, cors);
    return jsonResp(200, { ok: true, signedUrl: data.signedUrl, signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000 }, cors);
  }

  if (action === 'upload-init') {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const ext = typeof body.ext === 'string' ? body.ext.trim().toLowerCase().replace(/^\./, '') : '';
    const size = Number(body.size || 0);
    if (!ID_RE.test(id) || !AUDIO_EXT_SET.has(ext)) return jsonResp(400, { error: 'Invalid track ID or audio extension.' }, cors);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) return jsonResp(400, { error: 'File must be between 1 byte and 50 MB.' }, cors);
    const audioPath = `${id}.${ext}`; const metadataPath = `${id}.json`;

    // Automatic failover to Backup 10 GB S3 when Supabase hits >= 920 MB (~90%)
    if (isBackupS3Configured()) {
      const used = await getSupabaseUsedBytes(admin);
      if (used >= SUPABASE_FAILOVER_BYTES) {
        const uploadUrl = await presignBackupS3Url('PUT', audioPath, 900);
        return jsonResp(200, { ok: true, storage: 'backup', audioPath, metadataPath, uploadUrl }, cors);
      }
    }

    const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(audioPath, { upsert: body.replace === true });
    if (error || !data?.signedUrl) return jsonResp(409, { error: 'Could not create upload URL.' }, cors);
    return jsonResp(200, { ok: true, storage: 'supabase', audioPath, metadataPath, uploadUrl: data.signedUrl }, cors);
  }

  if (action === 'delete-object') {
    const ap = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    if (!AUDIO_PATH_RE.test(ap)) return jsonResp(400, { error: 'Invalid audio path.' }, cors);
    if (body.storage === 'backup' && isBackupS3Configured()) {
      await fetch(await presignBackupS3Url('DELETE', ap, 300), { method: 'DELETE' });
      return jsonResp(200, { ok: true }, cors);
    }
    const { error: rmErr } = await admin.storage.from(BUCKET).remove([ap]);
    if (rmErr) return jsonResp(502, { error: 'Could not remove superseded audio object.' }, cors);
    return jsonResp(200, { ok: true }, cors);
  }

  if (action === 'upload-commit') {
    if (hasSqlOrXssPayload(body.title) || hasSqlOrXssPayload(body.artist) || hasSqlOrXssPayload(body.album) || hasSqlOrXssPayload(body.genre) || hasSqlOrXssPayload(body.uploadedBy)) {
      await recordSecurityBlock(admin, 'upload-commit', 'SQL/XSS metadata sanitized');
    }
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const ap = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    const m = ap.match(AUDIO_PATH_RE);
    if (!ID_RE.test(id) || !m || m[1] !== id) return jsonResp(400, { error: 'Invalid track metadata reference.' }, cors);
    const qualitySignal = await getQualitySignal(admin);
    const durationVal = Math.max(0, Math.round(Number(body.duration) || 0));
    const sizeVal = Math.max(0, Math.round(Number(body.size) || 0));
    const estimatedKbps = (durationVal > 0 && sizeVal > 0) ? Math.round((sizeVal * 8) / (durationVal * 1000)) : 0;
    if (qualitySignal.agentActive && qualitySignal.noDestructiveDowngrade && body.replace === true && durationVal >= 45 && estimatedKbps > 0 && estimatedKbps < 64) {
      return jsonResp(422, { error: 'Audio Quality Guard blocked a low-bitrate overwrite to preserve original song fidelity.', qualitySignal }, cors);
    }
    const metadataPath = `${id}.json`;
    const isBackup = body.storage === 'backup' && isBackupS3Configured();
    const metadata = {
      id,
      title: cleanText(body.title, 'Untitled Track', 200),
      artist: cleanText(body.artist, 'Unknown Artist', 160),
      album: sanitizeBrandField(body.album, 'Shared Library', 160),
      genre: sanitizeBrandField(body.genre, 'Shared Audio', 80),
      duration: durationVal,
      size: sizeVal,
      mimeType: sanitizeAudioMime(body.mimeType),
      addedAt: Number(body.addedAt) || Date.now(),
      uploadedBy: cleanText(body.uploadedBy, '', 48),
      source: cleanText(body.source, 'Device Upload', 40),
      audioPath: ap,
      storage: isBackup ? 'backup' : 'supabase',
      qualityProtected: Boolean(qualitySignal.agentActive),
      indexedDbOriginalPreserved: Boolean(qualitySignal.preserveIndexedDbOriginal),
      cloudCompressedOnly: body.compressingCloudOnly === true,
      estimatedKbps,
    };

    if (isBackup) {
      const putMeta = await presignBackupS3Url('PUT', metadataPath, 300);
      const mr = await fetch(putMeta, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata) });
      if (!mr.ok) return jsonResp(502, { error: 'Could not save backup metadata.' }, cors);
      const signedUrl = await presignBackupS3Url('GET', ap, SIGNED_READ_TTL_SEC);
      return jsonResp(200, { ok: true, storage: 'backup', audioPath: ap, metadataPath, signedUrl, signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000, qualitySignal }, cors);
    }

    const { data: found, error: listErr } = await admin.storage.from(BUCKET).list('', { search: ap, limit: 10 });
    if (listErr || !Array.isArray(found) || !found.some((f) => f?.name === ap)) return jsonResp(400, { error: 'Audio file was not found in storage.' }, cors);
    const { error: metaErr } = await admin.storage.from(BUCKET).upload(metadataPath, new Blob([JSON.stringify(metadata)], { type: 'application/json' }), { contentType: 'application/json', upsert: true });
    if (metaErr) { await admin.storage.from(BUCKET).remove([ap]); return jsonResp(502, { error: 'Could not save track metadata.' }, cors); }
    const { data: signed } = await admin.storage.from(BUCKET).createSignedUrl(ap, SIGNED_READ_TTL_SEC);
    return jsonResp(200, { ok: true, storage: 'supabase', audioPath: ap, metadataPath, signedUrl: signed?.signedUrl || null, signedUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000, qualitySignal }, cors);
  }

  if (action === 'delete') {
    const ap = typeof body.audioPath === 'string' ? body.audioPath.trim() : '';
    const mp = typeof body.metadataPath === 'string' ? body.metadataPath.trim() : '';
    const am = ap.match(AUDIO_PATH_RE); const mm = mp.match(META_PATH_RE);
    if (!am || !mm || am[1] !== mm[1]) return jsonResp(400, { error: 'Invalid or mismatched track paths.' }, cors);
    if (body.storage === 'backup' && isBackupS3Configured()) {
      await Promise.all([
        fetch(await presignBackupS3Url('DELETE', ap, 300), { method: 'DELETE' }),
        fetch(await presignBackupS3Url('DELETE', mp, 300), { method: 'DELETE' }),
      ]);
      return jsonResp(200, { ok: true }, cors);
    }
    const { error: rmErr } = await admin.storage.from(BUCKET).remove([ap, mp]);
    if (rmErr) return jsonResp(502, { error: 'Could not delete track from private storage.' }, cors);
    return jsonResp(200, { ok: true }, cors);
  }

  return jsonResp(400, { error: 'Unknown action.' }, cors);
});
