// deno-lint-ignore-file
import { createClient } from "jsr:@supabase/supabase-js@2";

const BUCKET = (Deno.env.get('BUCKET_NAME') || 'lumen-songs').trim();
const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') || '').trim();
const SERVICE_ROLE_KEY = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
const LOUNGE_PASSWORD = Deno.env.get('LOUNGE_PASSWORD') || '';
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

const DEFAULT_SECRET_CODE = '2027';
const DEFAULT_SECRET_CODE_ROOM2 = '0000';
const ROOM_IDS = ['main', 'room2'] as const;
type ChatRoomId = typeof ROOM_IDS[number];
const ROOM_DEFS: Record<ChatRoomId, { id: ChatRoomId; label: string; configKey: string; defaultCode: string }> = {
  main: { id: 'main', label: 'My Personal Room', configKey: 'chat_room_config', defaultCode: DEFAULT_SECRET_CODE },
  room2: { id: 'room2', label: 'Public Room', configKey: 'chat_room_config_room2', defaultCode: DEFAULT_SECRET_CODE_ROOM2 },
};
function normalizeRoomId(raw: unknown): ChatRoomId {
  return String(raw || '').trim().toLowerCase() === 'room2' ? 'room2' : 'main';
}
const MAX_BODY_BYTES = 24 * 1024;
const MAX_MEDIA_UPLOAD_BYTES = 50 * 1024 * 1024;
const SIGNED_READ_TTL_SEC = 14400;

const CHAT_MEDIA_EXT_SET = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'm4a', 'ogg', 'mp3', 'aac']);
const CHAT_MEDIA_PATH_RE = /^chat_media\/[a-zA-Z0-9_-]{4,80}\.(png|jpe?g|webp|gif|mp4|webm|mov|m4a|ogg|mp3|aac)$/i;
const ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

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
if (!ALLOWED_ORIGINS.includes('https://lumen-music-player.pages.dev')) ALLOWED_ORIGINS.push('https://lumen-music-player.pages.dev');
if (!ALLOWED_ORIGINS.includes('https://lumen-wedding-music.pages.dev')) ALLOWED_ORIGINS.push('https://lumen-wedding-music.pages.dev');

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

const jsonResp = (status: number, body: Record<string, unknown>, cors: Record<string, string>) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors } });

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

async function putBackupObject(objectKey: string, body: Uint8Array | string, contentType: string): Promise<boolean> {
  if (!isBackupS3Configured() || !objectKey) return false;
  try {
    const putUrl = await presignBackupS3Url('PUT', objectKey, 600);
    const payload = typeof body === 'string' ? encoder.encode(body) : body;
    const resp = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': contentType || 'application/octet-stream' },
      body: payload as unknown as BodyInit,
    });
    return resp.ok;
  } catch (err: any) {
    console.error('[lumen-chat-b2-put]', objectKey, err?.message || String(err));
    return false;
  }
}

async function mirrorMessageToBackupB2(admin: any, row: any): Promise<{ jsonOk: boolean; mediaOk: boolean }> {
  if (!isBackupS3Configured() || !row || !row.id) return { jsonOk: false, mediaOk: false };
  const rid = normalizeRoomId(row.room_id);
  const backupKey = `chat_backup/${rid}/${row.id}.json`;
  const snapshot = {
    id: Number(row.id),
    roomId: rid,
    clientMsgId: String(row.client_msg_id || ''),
    senderName: String(row.sender_name || ''),
    senderRole: String(row.sender_role || ''),
    msgType: String(row.msg_type || 'text'),
    textContent: String(row.text_content || ''),
    mediaPath: String(row.media_path || ''),
    mediaStorage: String(row.media_storage || ''),
    mediaMime: String(row.media_mime || ''),
    mediaName: String(row.media_name || ''),
    mediaSize: Number(row.media_size) || 0,
    mediaDurationMs: Number(row.media_duration_ms) || 0,
    gifKey: String(row.gif_key || ''),
    deletedForEveryone: row.deleted_for_everyone === true,
    createdAt: row.created_at,
    backedUpAt: new Date().toISOString(),
  };
  const jsonOk = await putBackupObject(backupKey, JSON.stringify(snapshot), 'application/json; charset=utf-8');
  let mediaOk = false;
  if (row.media_path && CHAT_MEDIA_PATH_RE.test(String(row.media_path)) && row.media_storage === 'supabase') {
    try {
      const { data: dl } = await admin.storage.from(BUCKET).download(String(row.media_path));
      if (dl) {
        const bytes = new Uint8Array(await dl.arrayBuffer());
        mediaOk = await putBackupObject(String(row.media_path), bytes, String(row.media_mime || dl.type || 'application/octet-stream'));
      }
    } catch {}
  }
  return { jsonOk, mediaOk };
}

function scheduleBackgroundTask(p: Promise<unknown>): void {
  try {
    const er = (globalThis as any).EdgeRuntime;
    if (er && typeof er.waitUntil === 'function') {
      er.waitUntil(p);
      return;
    }
  } catch {}
  p.catch(() => {});
}
const awsEnc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

async function presignBackupS3Url(method: 'GET' | 'PUT' | 'DELETE' | 'HEAD', objectKey: string, expiresSec = 3600): Promise<string> {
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

async function getPasswordFingerprint(): Promise<string> {
  return base64UrlEncode(await hmacRaw(SESSION_SECRET, `pw-ver-v1::${LOUNGE_PASSWORD}`)).slice(0, 16);
}

async function verifySessionToken(req: Request): Promise<{ ok: boolean }> {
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
  return { ok: true };
}

const cleanName = (v: unknown, fb: string, max = 48) =>
  ((typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F<>]/g, '').trim() : '') || fb).slice(0, max);

const cleanChatText = (v: unknown, max = 2000) => {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[<>]/g, '').trim().slice(0, max);
};

const sanitizeDeviceKey = (v: unknown) => typeof v === 'string' ? v.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) : '';

async function verifyPermanentAdmin(admin: any, rawDeviceKey: unknown) {
  const dk = sanitizeDeviceKey(rawDeviceKey);
  if (!dk || dk.length < 8) return { ok: false, isSuperAdmin: false, name: '' };
  try {
    const { data: row } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', dk).maybeSingle();
    if (row && (row.is_admin === true || Number(row.id) === 1) && row.admin_locked !== true) {
      const nm = String(row.name || '').trim() || 'Sagar Khatri';
      const isSuperAdmin = Number(row.id) === 1 || /sagar/i.test(nm);
      return { ok: true, isSuperAdmin, name: nm };
    }
  } catch {}
  return { ok: false, isSuperAdmin: false, name: '' };
}

async function hashRoomSecret(code: string): Promise<string> {
  return base64UrlEncode(await hmacRaw(SESSION_SECRET, `chat-secret-v1::${code.trim()}`));
}

async function verifyRoomSecretConstantTime(candidate: string, storedHash: string): Promise<boolean> {
  const cHash = await hashRoomSecret(candidate);
  return timingSafeEqualBytes(encoder.encode(cHash), encoder.encode(storedHash));
}

interface ChatRoomConfig {
  secretCodeHash: string;
  secretCodeAdminView: string;
  codeEpoch: number;
  onlyAdminsCanText: boolean;
  updatedAt: string;
  updatedBy: string;
}

const SQL_HACK_RE = /(\bunion\s+select\b|\bdrop\s+(table|database)\b|\bdelete\s+from\b|\binsert\s+into\b|\balter\s+table\b|\btruncate\s+table\b|\bupdate\s+\w+\s+set\b|\binformation_schema\b|\bxp_cmdshell\b|\bsleep\s*\(\s*\d|\bbenchmark\s*\(|('\s*or\s*'?\d+\s*'?\s*=\s*'?\d+)|(\bor\s+1\s*=\s*1\b)|;\s*--|<\s*script\b|\bjavascript\s*:|\bonerror\s*=|\bonload\s*=|\beval\s*\(|\bdocument\.cookie\b|\balert\s*\()/i;

interface ChatAgentStatus {
  agentName: string;
  online: boolean;
  secretCodeGateActive: boolean;
  mediaUploadMode: 'supabase' | 'backup' | 'degraded';
  mediaUploadsReady: boolean;
  backupConfigured: boolean;
  backupSyncedCount: number;
  backupMediaCount: number;
  dbHealthy: boolean;
  autoHeals: number;
  storageFailovers: number;
  wrongCodeAttempts: number;
  securityBlocks: number;
  lastCheckedAt: string;
  lastHealedAt: string;
  lastHealNote: string;
}

const DEFAULT_CHAT_AGENT_STATUS: ChatAgentStatus = {
  agentName: 'Chat Guard & Secret Code Agent',
  online: true,
  secretCodeGateActive: true,
  mediaUploadMode: 'supabase',
  mediaUploadsReady: true,
  backupConfigured: false,
  backupSyncedCount: 0,
  backupMediaCount: 0,
  dbHealthy: true,
  autoHeals: 0,
  storageFailovers: 0,
  wrongCodeAttempts: 0,
  securityBlocks: 0,
  lastCheckedAt: new Date().toISOString(),
  lastHealedAt: '',
  lastHealNote: 'All chat systems healthy',
};

async function getChatAgentStatus(admin: any): Promise<ChatAgentStatus> {
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value').eq('key', 'chat_agent_status').maybeSingle();
    if (data && data.value) {
      const p = JSON.parse(data.value);
      if (p && typeof p === 'object') {
        return {
          ...DEFAULT_CHAT_AGENT_STATUS,
          ...p,
          autoHeals: Math.max(0, Number(p.autoHeals) || 0),
          storageFailovers: Math.max(0, Number(p.storageFailovers) || 0),
          wrongCodeAttempts: Math.max(0, Number(p.wrongCodeAttempts) || 0),
          securityBlocks: Math.max(0, Number(p.securityBlocks) || 0),
        };
      }
    }
  } catch {}
  return { ...DEFAULT_CHAT_AGENT_STATUS, lastCheckedAt: new Date().toISOString() };
}

async function saveChatAgentStatus(admin: any, next: ChatAgentStatus): Promise<void> {
  try {
    await admin.from('lumen_runtime_config').upsert({
      key: 'chat_agent_status',
      value: JSON.stringify(next),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'key' });
  } catch {}
}

async function patchChatAgent(
  admin: any,
  mutator: (cur: ChatAgentStatus) => ChatAgentStatus,
): Promise<ChatAgentStatus> {
  const cur = await getChatAgentStatus(admin);
  const next = { ...mutator(cur), online: true, lastCheckedAt: new Date().toISOString() };
  await saveChatAgentStatus(admin, next);
  return next;
}

async function getChatRoomConfig(admin: any, roomId: ChatRoomId = 'main'): Promise<{ cfg: ChatRoomConfig; healed: boolean }> {
  const def = ROOM_DEFS[roomId] || ROOM_DEFS.main;
  try {
    const { data } = await admin.from('lumen_runtime_config').select('value').eq('key', def.configKey).maybeSingle();
    if (data && data.value) {
      const parsed = JSON.parse(data.value);
      if (parsed && typeof parsed.secretCodeHash === 'string' && parsed.secretCodeHash.length >= 20) {
        return {
          cfg: {
            secretCodeHash: parsed.secretCodeHash,
            secretCodeAdminView: typeof parsed.secretCodeAdminView === 'string' && parsed.secretCodeAdminView.trim() ? parsed.secretCodeAdminView : def.defaultCode,
            codeEpoch: Math.max(1, Number(parsed.codeEpoch) || 1),
            onlyAdminsCanText: parsed.onlyAdminsCanText === true,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
            updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : 'System Default',
          },
          healed: false,
        };
      }
    }
  } catch {}
  const nowIso = new Date().toISOString();
  const seeded: ChatRoomConfig = {
    secretCodeHash: await hashRoomSecret(def.defaultCode),
    secretCodeAdminView: def.defaultCode,
    codeEpoch: 1,
    onlyAdminsCanText: false,
    updatedAt: nowIso,
    updatedBy: 'Chat Guard Auto-Heal',
  };
  try {
    await admin.from('lumen_runtime_config').upsert({
      key: def.configKey,
      value: JSON.stringify(seeded),
      updated_at: nowIso,
    }, { onConflict: 'key' });
  } catch {}
  await patchChatAgent(admin, (cur) => ({
    ...cur,
    secretCodeGateActive: true,
    autoHeals: cur.autoHeals + 1,
    lastHealedAt: nowIso,
    lastHealNote: `Auto-initialized Secret Code Gate for ${def.label} (${def.defaultCode})`,
  }));
  return { cfg: seeded, healed: true };
}

async function getAllRoomConfigs(admin: any): Promise<Record<ChatRoomId, ChatRoomConfig>> {
  const [m, r2] = await Promise.all([
    getChatRoomConfig(admin, 'main'),
    getChatRoomConfig(admin, 'room2'),
  ]);
  return { main: m.cfg, room2: r2.cfg };
}

async function getMemberRowsForDevice(admin: any, dk: string): Promise<Record<ChatRoomId, any | null>> {
  const { data, error } = await admin.from('lumen_chat_members').select('*').eq('device_key', dk);
  if (error) throw new Error(`Chat DB read failed: ${error.message}`);
  const out: Record<ChatRoomId, any | null> = { main: null, room2: null };
  for (const row of (data || [])) {
    const rid = normalizeRoomId(row.room_id);
    out[rid] = row;
  }
  return out;
}

function getUnlockedRoomIds(
  isAnyAdmin: boolean,
  cfgs: Record<ChatRoomId, ChatRoomConfig>,
  membersByRoom: Record<ChatRoomId, any | null>,
): ChatRoomId[] {
  if (isAnyAdmin) return ['main', 'room2'];
  const out: ChatRoomId[] = [];
  for (const rid of ROOM_IDS) {
    const m = membersByRoom[rid];
    if (m && Number(m.code_epoch) === cfgs[rid].codeEpoch) out.push(rid);
  }
  return out;
}

async function formatMessagesForViewer(
  admin: any,
  rows: any[],
  isModeratorView: boolean,
): Promise<any[]> {
  const supaPathsToSign: string[] = [];
  const signedMap = new Map<string, string>();
  const signedExp = Date.now() + SIGNED_READ_TTL_SEC * 1000;

  for (const r of rows) {
    const visibleMedia = Boolean(r.media_path) && (!r.deleted_for_everyone || isModeratorView);
    if (!visibleMedia) continue;
    if (r.media_storage === 'backup' && isBackupS3Configured()) {
      try {
        signedMap.set(r.media_path, await presignBackupS3Url('GET', r.media_path, SIGNED_READ_TTL_SEC));
      } catch {}
    } else if (r.media_storage === 'supabase') {
      supaPathsToSign.push(r.media_path);
    }
  }

  for (let i = 0; i < supaPathsToSign.length; i += 50) {
    const chunk = supaPathsToSign.slice(i, i + 50);
    const { data: sl } = await admin.storage.from(BUCKET).createSignedUrls(chunk, SIGNED_READ_TTL_SEC);
    if (Array.isArray(sl)) {
      for (const item of sl) {
        if (item?.path && item.signedUrl && !item.error) signedMap.set(item.path, item.signedUrl);
      }
    }
  }

  return rows.map((r) => {
    const isDeleted = r.deleted_for_everyone === true;
    const hideBody = isDeleted && !isModeratorView;
    return {
      id: Number(r.id),
      roomId: normalizeRoomId(r.room_id),
      clientMsgId: String(r.client_msg_id || ''),
      senderDeviceKey: String(r.sender_device_key || ''),
      senderName: String(r.sender_name || 'Member'),
      senderRole: String(r.sender_role || 'member'),
      msgType: hideBody ? 'deleted' : String(r.msg_type || 'text'),
      textContent: hideBody ? '' : String(r.text_content || ''),
      mediaPath: hideBody ? '' : String(r.media_path || ''),
      mediaStorage: hideBody ? '' : String(r.media_storage || ''),
      mediaMime: hideBody ? '' : String(r.media_mime || ''),
      mediaName: hideBody ? '' : String(r.media_name || ''),
      mediaSize: hideBody ? 0 : (Number(r.media_size) || 0),
      mediaDurationMs: hideBody ? 0 : (Number(r.media_duration_ms) || 0),
      gifKey: hideBody ? '' : String(r.gif_key || ''),
      mediaUrl: hideBody ? null : (signedMap.get(r.media_path) || null),
      mediaUrlExpiresAt: hideBody || !signedMap.has(r.media_path) ? 0 : signedExp,
      deletedForEveryone: isDeleted,
      deletedByName: isDeleted ? String(r.deleted_by_name || '') : '',
      deletedByRole: isDeleted ? String(r.deleted_by_role || '') : '',
      deletedAt: r.deleted_at || null,
      createdAt: r.created_at,
    };
  });
}

async function parseJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY_BYTES) return null;
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  if (!raw.trim()) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : null;
  } catch { return null; }
}

Deno.serve(async (req: Request) => {
  const { headers: cors, blocked } = getCorsHeaders(req);
  if (req.method === 'OPTIONS') return new Response(null, { status: blocked ? 403 : 204, headers: cors });
  if (blocked) return jsonResp(403, { error: 'Origin not allowed.' }, cors);
  if (req.method !== 'POST') return jsonResp(405, { error: 'Method not allowed.' }, cors);
  let debugStep = 'init';
  try {
    if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !LOUNGE_PASSWORD || SESSION_SECRET.length < 16) {
      return jsonResp(500, { ok: false, error: 'Server secrets not configured.' }, cors);
    }
    debugStep = 'verifySessionToken';
    const auth = await verifySessionToken(req);
    if (!auth.ok) return jsonResp(401, { ok: false, error: 'Session expired. Please unlock again.' }, cors);

    debugStep = 'parseJsonBody';
    const body = await parseJsonBody(req);
    if (!body) return jsonResp(400, { ok: false, error: 'Invalid or oversized JSON.' }, cors);
    const action = typeof body.action === 'string' ? body.action : '';
    const dk = sanitizeDeviceKey(body.deviceKey);
    if (!dk || dk.length < 8) return jsonResp(400, { ok: false, error: 'Valid deviceKey required.' }, cors);

    debugStep = 'createClient:' + action;
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    debugStep = 'verifyPermanentAdmin:' + action;
    const permAdmin = await verifyPermanentAdmin(admin, dk);
    const isPermAdmin = permAdmin.ok;
    const isSuperAdmin = Boolean(permAdmin.isSuperAdmin);
    debugStep = 'getChatRoomConfigs:' + action;
    const cfgs = await getAllRoomConfigs(admin);
    const nowIso = new Date().toISOString();
    const requestedRoomRaw = typeof body.roomId === 'string' ? body.roomId.trim().toLowerCase() : '';
    const isAutoRoom = !requestedRoomRaw || requestedRoomRaw === 'auto';

    debugStep = 'fetchMembers:' + action;
    let membersByRoom: Record<ChatRoomId, any | null>;
    try {
      membersByRoom = await getMemberRowsForDevice(admin, dk);
    } catch (exErr: any) {
      console.error('[lumen-chat-exMember]', exErr);
      return jsonResp(502, { ok: false, error: exErr?.message || 'Chat DB read failed' }, cors);
    }
    debugStep = 'action:' + action;

  // 0. Lightweight app-wide Online/Offline presence heartbeat (works even if user never joined chat!)
  if (action === 'presence-ping') {
    try { await admin.from('lumen_visitors').update({ updated_at: nowIso }).eq('device_key', dk); } catch {}
    if (membersByRoom.main || membersByRoom.room2) {
      try { await admin.from('lumen_chat_members').update({ last_seen_at: nowIso }).eq('device_key', dk); } catch {}
    }
    return jsonResp(200, { ok: true, ts: nowIso }, cors);
  }

  // Ensure ALL Admins (Super Admin, Permanent Admins like Nisha, AND promoted Group Admins)
  // can enter BOTH Messages rooms directly without ever needing a secret code!
  const isPromotedGroupAdmin = !isPermAdmin && ROOM_IDS.some(
    (rid) => Boolean(membersByRoom[rid] && membersByRoom[rid].is_chat_admin === true && Number(membersByRoom[rid].code_epoch) !== 0),
  );
  const isAnyAdmin = isPermAdmin || isPromotedGroupAdmin;

  if (isPermAdmin) {
    const adminName = permAdmin.name || 'Sagar Khatri';
    for (const rid of ROOM_IDS) {
      const existing = membersByRoom[rid];
      if (!existing) {
        const { data: ins } = await admin.from('lumen_chat_members').insert({
          room_id: rid,
          device_key: dk,
          display_name: adminName,
          is_permanent_admin: true,
          is_chat_admin: true,
          code_epoch: cfgs[rid].codeEpoch,
          joined_at: nowIso,
          last_seen_at: nowIso,
        }).select('*').single();
        membersByRoom[rid] = ins;
      } else {
        const { data: upd } = await admin.from('lumen_chat_members').update({
          is_permanent_admin: true,
          is_chat_admin: true,
          code_epoch: cfgs[rid].codeEpoch,
          last_seen_at: nowIso,
        }).eq('room_id', rid).eq('device_key', dk).select('*').single();
        if (upd) membersByRoom[rid] = upd;
      }
    }
  } else if (isPromotedGroupAdmin) {
    const fallbackName = String(membersByRoom.main?.display_name || membersByRoom.room2?.display_name || 'Admin').trim() || 'Admin';
    for (const rid of ROOM_IDS) {
      const existing = membersByRoom[rid];
      if (!existing) {
        const { data: ins } = await admin.from('lumen_chat_members').insert({
          room_id: rid,
          device_key: dk,
          display_name: fallbackName,
          is_permanent_admin: false,
          is_chat_admin: false,
          code_epoch: cfgs[rid].codeEpoch,
          joined_at: nowIso,
          last_seen_at: nowIso,
        }).select('*').single();
        membersByRoom[rid] = ins;
      } else if (Number(existing.code_epoch) !== cfgs[rid].codeEpoch) {
        const { data: upd } = await admin.from('lumen_chat_members').update({
          code_epoch: cfgs[rid].codeEpoch,
          last_seen_at: nowIso,
        }).eq('room_id', rid).eq('device_key', dk).select('*').single();
        if (upd) membersByRoom[rid] = upd;
      }
    }
  }

  let unlockedRooms = getUnlockedRoomIds(isAnyAdmin, cfgs, membersByRoom);
  let roomId: ChatRoomId = isAutoRoom
    ? (isAnyAdmin ? 'main' : (unlockedRooms[0] || 'main'))
    : normalizeRoomId(requestedRoomRaw);
  let cfg = cfgs[roomId];
  let member = membersByRoom[roomId];

  // 1. Join Group Room with Name + Secret Code (smart auto-routing: 2027 -> main, 0000 -> room2!)
  if (action === 'join-room') {
    if (isAnyAdmin) {
      const roomIsChatAdm = isPermAdmin || member?.is_chat_admin === true;
      return jsonResp(200, {
        ok: true,
        roomId,
        unlockedRooms: ['main', 'room2'],
        me: {
          deviceKey: dk,
          displayName: member?.display_name || permAdmin.name || 'Admin',
          isSuperAdmin,
          isPermanentAdmin: isPermAdmin,
          isChatAdmin: roomIsChatAdm,
          canSend: roomIsChatAdm || !cfg.onlyAdminsCanText,
          canModerate: roomIsChatAdm,
        },
        room: {
          id: roomId,
          label: ROOM_DEFS[roomId].label,
          onlyAdminsCanText: cfg.onlyAdminsCanText,
          codeEpoch: cfg.codeEpoch,
          adminRoomSecretCode: isPermAdmin ? cfg.secretCodeAdminView : undefined,
        },
      }, cors);
    }
    const rawNameCheck = typeof body.displayName === 'string' ? body.displayName : '';
    const rawCode = typeof body.secretCode === 'string' ? body.secretCode.trim() : '';
    if (SQL_HACK_RE.test(rawNameCheck) || SQL_HACK_RE.test(rawCode)) {
      await patchChatAgent(admin, (cur) => ({
        ...cur,
        securityBlocks: cur.securityBlocks + 1,
        lastHealNote: 'Blocked SQL/script attempt at chat join gate',
      }));
      return jsonResp(403, { ok: false, securityViolation: true, error: "Warning: Don't do that! You will be permanently blocked." }, cors);
    }
    const displayName = cleanName(body.displayName, '', 40);
    if (!displayName || displayName.length < 2) {
      return jsonResp(400, { ok: false, error: 'Please enter your name (at least 2 characters).' }, cors);
    }
    if (!rawCode) {
      return jsonResp(403, { ok: false, wrongSecretCode: true, error: 'Please enter a valid Secret Code.' }, cors);
    }

    const matchMain = await verifyRoomSecretConstantTime(rawCode, cfgs.main.secretCodeHash);
    const matchRoom2 = await verifyRoomSecretConstantTime(rawCode, cfgs.room2.secretCodeHash);
    let targetRoom: ChatRoomId | null = null;
    if (!isAutoRoom) {
      const requestedTarget = normalizeRoomId(requestedRoomRaw);
      if (requestedTarget === 'main' && matchMain) targetRoom = 'main';
      else if (requestedTarget === 'room2' && matchRoom2) targetRoom = 'room2';
      else if ((requestedTarget === 'main' && matchRoom2) || (requestedTarget === 'room2' && matchMain)) {
        const otherLabel = requestedTarget === 'main' ? ROOM_DEFS.room2.label : ROOM_DEFS.main.label;
        const reqLabel = ROOM_DEFS[requestedTarget].label;
        return jsonResp(403, {
          ok: false,
          wrongSecretCode: true,
          error: `Yeh code ${otherLabel} ka hai — ${reqLabel} ka sahi secret code dalein.`,
        }, cors);
      }
    } else {
      if (matchMain) targetRoom = 'main';
      else if (matchRoom2) targetRoom = 'room2';
    }

    if (!targetRoom) {
      await patchChatAgent(admin, (cur) => ({
        ...cur,
        wrongCodeAttempts: cur.wrongCodeAttempts + 1,
      }));
      await new Promise((r) => setTimeout(r, 450));
      return jsonResp(403, { ok: false, wrongSecretCode: true, error: 'Wrong Secret Code! Admin se sahi secret code puch kar enter karein.' }, cors);
    }

    roomId = targetRoom;
    cfg = cfgs[roomId];
    const exRow = membersByRoom[roomId];
    if (exRow) {
      const { data: upd } = await admin.from('lumen_chat_members').update({
        display_name: displayName,
        code_epoch: cfg.codeEpoch,
        last_seen_at: nowIso,
      }).eq('room_id', roomId).eq('device_key', dk).select('*').single();
      membersByRoom[roomId] = upd || { ...exRow, display_name: displayName, code_epoch: cfg.codeEpoch };
    } else {
      const { data: ins } = await admin.from('lumen_chat_members').insert({
        room_id: roomId,
        device_key: dk,
        display_name: displayName,
        is_permanent_admin: false,
        is_chat_admin: false,
        code_epoch: cfg.codeEpoch,
        joined_at: nowIso,
        last_seen_at: nowIso,
      }).select('*').single();
      membersByRoom[roomId] = ins;
    }
    member = membersByRoom[roomId];
    unlockedRooms = getUnlockedRoomIds(false, cfgs, membersByRoom);
    const isChatAdmin = member?.is_chat_admin === true;
    return jsonResp(200, {
      ok: true,
      roomId,
      unlockedRooms,
      me: {
        deviceKey: dk,
        displayName: member?.display_name || displayName,
        isPermanentAdmin: false,
        isChatAdmin,
        canSend: isChatAdmin || !cfg.onlyAdminsCanText,
        canModerate: isChatAdmin,
      },
      room: {
        id: roomId,
        label: ROOM_DEFS[roomId].label,
        onlyAdminsCanText: cfg.onlyAdminsCanText,
        codeEpoch: cfg.codeEpoch,
      },
    }, cors);
  }

  // Enforce room membership + valid secret code epoch for the active room
  const hasJoinedValid = isAnyAdmin || (Boolean(member) && Number(member.code_epoch) === cfg.codeEpoch);

  if (action === 'chat-state') {
    const [{ count: mainCount }, { count: room2Count }] = await Promise.all([
      admin.from('lumen_chat_members').select('*', { count: 'exact', head: true }).eq('room_id', 'main').or(`is_permanent_admin.eq.true,code_epoch.eq.${cfgs.main.codeEpoch}`),
      admin.from('lumen_chat_members').select('*', { count: 'exact', head: true }).eq('room_id', 'room2').or(`is_permanent_admin.eq.true,code_epoch.eq.${cfgs.room2.codeEpoch}`),
    ]);
    const roomsSummary = [
      { id: 'main', label: ROOM_DEFS.main.label, unlocked: unlockedRooms.includes('main'), memberCount: mainCount || 0 },
      { id: 'room2', label: ROOM_DEFS.room2.label, unlocked: unlockedRooms.includes('room2'), memberCount: room2Count || 0 },
    ];
    const memberCount = roomId === 'room2' ? (room2Count || 0) : (mainCount || 0);
    const prevKnownName = member?.display_name || membersByRoom.main?.display_name || membersByRoom.room2?.display_name || '';

    if (!hasJoinedValid) {
      const removedByAdmin = Boolean(member && Number(member.code_epoch) === 0);
      return jsonResp(200, {
        ok: true,
        roomId: isAutoRoom && unlockedRooms.length === 0 ? 'auto' : roomId,
        unlockedRooms,
        rooms: roomsSummary,
        needsJoin: true,
        removedByAdmin,
        codeChanged: Boolean(member && Number(member.code_epoch) > 0 && Number(member.code_epoch) !== cfg.codeEpoch),
        previousName: prevKnownName,
        room: {
          id: roomId,
          label: ROOM_DEFS[roomId].label,
          onlyAdminsCanText: cfg.onlyAdminsCanText,
          codeEpoch: cfg.codeEpoch,
          memberCount,
        },
      }, cors);
    }

    // Update live app-wide presence gently
    try { await admin.from('lumen_visitors').update({ updated_at: nowIso }).eq('device_key', dk); } catch {}
    if (!isPermAdmin) {
      await admin.from('lumen_chat_members').update({ last_seen_at: nowIso }).eq('room_id', roomId).eq('device_key', dk);
    }

    const isChatAdmin = isPermAdmin || member?.is_chat_admin === true;
    const afterId = Math.max(0, Number(body.afterId) || 0);
    const beforeId = Math.max(0, Number(body.beforeId) || 0);
    const limit = Math.max(10, Math.min(80, Number(body.limit) || 55));

    let q = admin.from('lumen_chat_messages').select('*').eq('room_id', roomId);
    if (afterId > 0) {
      q = q.order('id', { ascending: false }).limit(80);
    } else if (beforeId > 0) {
      q = q.lt('id', beforeId).order('id', { ascending: false }).limit(limit);
    } else {
      q = q.order('id', { ascending: false }).limit(limit);
    }

    const { data: msgRows, error: mErr } = await q;
    if (mErr) return jsonResp(502, { ok: false, error: 'Could not load chat messages.' }, cors);

    const visibleRows = (msgRows || [])
      .filter((r: any) => !Array.isArray(r.hidden_for_keys) || !r.hidden_for_keys.includes(dk))
      .reverse();

    const formattedMsgs = await formatMessagesForViewer(admin, visibleRows, isChatAdmin);

    let membersPayload: any[] | undefined = undefined;
    if (body.includeMembers !== false) {
      const { data: mList } = await admin
        .from('lumen_chat_members')
        .select('id, device_key, display_name, is_permanent_admin, is_chat_admin, code_epoch, joined_at, last_seen_at')
        .eq('room_id', roomId)
        .or(`is_permanent_admin.eq.true,code_epoch.eq.${cfg.codeEpoch}`)
        .order('is_permanent_admin', { ascending: false })
        .order('is_chat_admin', { ascending: false })
        .order('last_seen_at', { ascending: false })
        .limit(250);
      const { data: superRows } = await admin.from('lumen_visitors').select('device_key, id, name, is_admin, admin_locked').or('is_admin.eq.true,id.eq.1').limit(50);
      const superSet = new Set<string>(
        (superRows || [])
          .filter((sr: any) => (Number(sr.id) === 1 || (sr.is_admin === true && /sagar/i.test(String(sr.name || '')))) && sr.admin_locked !== true)
          .map((sr: any) => String(sr.device_key || '')),
      );
      membersPayload = (mList || []).map((m: any) => ({
        id: m.id,
        deviceKey: isPermAdmin ? m.device_key : undefined,
        isSelf: m.device_key === dk,
        displayName: m.display_name,
        isSuperAdmin: superSet.has(String(m.device_key || '')),
        isPermanentAdmin: m.is_permanent_admin === true,
        isChatAdmin: m.is_chat_admin === true || m.is_permanent_admin === true,
        joinedAt: m.joined_at,
        lastSeenAt: m.last_seen_at,
      }));
    }

    let visitorPresence: any[] | undefined = undefined;
    if (isPermAdmin && body.includeMembers !== false) {
      const { data: vRows } = await admin.from('lumen_visitors').select('device_key, updated_at').limit(400);
      visitorPresence = (vRows || []).map((v: any) => ({
        deviceKey: v.device_key,
        lastSeenAt: v.updated_at,
      }));
    }

    const agentStatus = isChatAdmin ? await getChatAgentStatus(admin) : undefined;
    return jsonResp(200, {
      ok: true,
      roomId,
      unlockedRooms,
      rooms: roomsSummary,
      needsJoin: false,
      me: {
        deviceKey: dk,
        displayName: member?.display_name || permAdmin.name || 'Member',
        isSuperAdmin,
        isPermanentAdmin: isPermAdmin,
        isChatAdmin,
        canSend: isChatAdmin || !cfg.onlyAdminsCanText,
        canModerate: isChatAdmin,
      },
      room: {
        id: roomId,
        label: ROOM_DEFS[roomId].label,
        onlyAdminsCanText: cfg.onlyAdminsCanText,
        codeEpoch: cfg.codeEpoch,
        memberCount: memberCount || (membersPayload ? membersPayload.length : 1),
        adminRoomSecretCode: isPermAdmin ? cfg.secretCodeAdminView : undefined,
      },
      agentStatus,
      visitorPresence,
      messages: formattedMsgs,
      members: membersPayload,
    }, cors);
  }

  if (!hasJoinedValid) {
    const removedByAdmin = Boolean(member && Number(member.code_epoch) === 0);
    return jsonResp(403, {
      ok: false,
      roomId,
      unlockedRooms,
      needsJoin: true,
      removedByAdmin,
      error: removedByAdmin
        ? `You were removed from ${ROOM_DEFS[roomId].label} by Admin. Enter the Secret Code to join again.`
        : `Please enter the Secret Code for ${ROOM_DEFS[roomId].label} first.`,
    }, cors);
  }

  const isChatAdmin = isPermAdmin || member?.is_chat_admin === true;

  if (action === 'upload-media-init') {
    if (cfg.onlyAdminsCanText && !isChatAdmin) {
      return jsonResp(403, { ok: false, error: 'Only Admins can send messages right now.' }, cors);
    }
    const mediaId = typeof body.mediaId === 'string' ? body.mediaId.trim() : '';
    const ext = typeof body.ext === 'string' ? body.ext.trim().toLowerCase().replace(/^\./, '') : '';
    const size = Number(body.size || 0);
    if (!ID_RE.test(mediaId) || !CHAT_MEDIA_EXT_SET.has(ext)) {
      return jsonResp(400, { ok: false, error: 'Unsupported media file format.' }, cors);
    }
    if (!Number.isFinite(size) || size <= 0 || size > MAX_MEDIA_UPLOAD_BYTES) {
      return jsonResp(400, { ok: false, error: 'Media file must be between 1 byte and 50 MB.' }, cors);
    }
    const mediaPath = `chat_media/${mediaId}.${ext}`;

    // Prefer Supabase Storage first because direct browser PUT to Backblaze B2
    // requires bucket-level CORS rules (B2 currently returns 403 on OPTIONS preflight).
    const preferBackup = body.preferBackup === true;
    if (!preferBackup) {
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(mediaPath, { upsert: true });
      if (!error && data?.signedUrl) {
        return jsonResp(200, { ok: true, storage: 'supabase', mediaPath, uploadUrl: data.signedUrl }, cors);
      }
      await patchChatAgent(admin, (cur) => ({
        ...cur,
        mediaUploadMode: isBackupS3Configured() ? 'backup' : 'degraded',
        storageFailovers: cur.storageFailovers + 1,
        autoHeals: cur.autoHeals + 1,
        lastHealedAt: nowIso,
        lastHealNote: 'Auto-switched chat upload route to backup storage',
      }));
    }
    if (isBackupS3Configured()) {
      const uploadUrl = await presignBackupS3Url('PUT', mediaPath, 900);
      return jsonResp(200, { ok: true, storage: 'backup', mediaPath, uploadUrl }, cors);
    }
    await patchChatAgent(admin, (cur) => ({
      ...cur,
      mediaUploadsReady: false,
      mediaUploadMode: 'degraded',
      lastHealNote: 'Media upload init unavailable',
    }));
    return jsonResp(409, { ok: false, error: 'Could not prepare media upload.' }, cors);
  }

  if (action === 'send-message') {
    if (cfg.onlyAdminsCanText && !isChatAdmin) {
      return jsonResp(403, { ok: false, error: 'Only Admins can send messages right now.' }, cors);
    }
    const clientMsgId = typeof body.clientMsgId === 'string' ? body.clientMsgId.trim() : '';
    if (!ID_RE.test(clientMsgId)) return jsonResp(400, { ok: false, error: 'Invalid message ID.' }, cors);
    const msgTypeRaw = typeof body.msgType === 'string' ? body.msgType.trim() : 'text';
    const msgType = ['text', 'gif', 'image', 'video', 'voice'].includes(msgTypeRaw) ? msgTypeRaw : 'text';
    const rawTextCheck = typeof body.textContent === 'string' ? body.textContent : '';
    if (SQL_HACK_RE.test(rawTextCheck)) {
      await patchChatAgent(admin, (cur) => ({
        ...cur,
        securityBlocks: cur.securityBlocks + 1,
        lastHealNote: 'Blocked SQL/script payload in message',
      }));
      return jsonResp(403, { ok: false, securityViolation: true, error: "Warning: Don't do that! You will be permanently blocked." }, cors);
    }
    const textContent = cleanChatText(body.textContent, 2000);
    const gifKey = msgType === 'gif' ? cleanName(body.gifKey, '', 48) : '';
    const mediaPath = typeof body.mediaPath === 'string' ? body.mediaPath.trim() : '';
    const mediaStorage = body.mediaStorage === 'backup' ? 'backup' : (body.mediaStorage === 'supabase' ? 'supabase' : (mediaPath ? 'backup' : ''));

    if (mediaPath && !CHAT_MEDIA_PATH_RE.test(mediaPath)) {
      return jsonResp(400, { ok: false, error: 'Invalid media path.' }, cors);
    }
    if (msgType === 'text' && !textContent) {
      return jsonResp(400, { ok: false, error: 'Cannot send empty message.' }, cors);
    }
    if (msgType === 'gif' && !gifKey && !mediaPath) {
      return jsonResp(400, { ok: false, error: 'Select or upload a GIF.' }, cors);
    }
    if ((msgType === 'image' || msgType === 'video' || msgType === 'voice') && !mediaPath) {
      return jsonResp(400, { ok: false, error: 'Media attachment required.' }, cors);
    }

    const senderRole = isPermAdmin ? 'admin' : (isChatAdmin ? 'chat_admin' : 'member');
    const rowToInsert = {
      room_id: roomId,
      client_msg_id: clientMsgId,
      sender_device_key: dk,
      sender_name: member?.display_name || permAdmin.name || 'Member',
      sender_role: senderRole,
      msg_type: msgType,
      text_content: textContent,
      media_path: mediaPath,
      media_storage: mediaStorage,
      media_mime: cleanName(body.mediaMime, '', 64),
      media_name: cleanName(body.mediaName, '', 120),
      media_size: Math.max(0, Math.round(Number(body.mediaSize) || 0)),
      media_duration_ms: Math.max(0, Math.min(3600000, Math.round(Number(body.mediaDurationMs) || 0))),
      gif_key: gifKey,
    };

    const { data: exExisting } = await admin.from('lumen_chat_messages').select('*').eq('client_msg_id', clientMsgId).maybeSingle();
    let savedRow = exExisting;
    if (!savedRow) {
      const { data: insRow, error: insErr } = await admin.from('lumen_chat_messages').insert(rowToInsert).select('*').single();
      if (insErr || !insRow) return jsonResp(502, { ok: false, error: 'Could not save message.' }, cors);
      savedRow = insRow;
    }

    if (!isPermAdmin) {
      await admin.from('lumen_chat_members').update({ last_seen_at: nowIso }).eq('room_id', roomId).eq('device_key', dk);
    }

    // Silent server-side backup copy to 10 GB Backblaze B2 (zero CORS, zero UI lag)
    if (isBackupS3Configured()) {
      scheduleBackgroundTask(mirrorMessageToBackupB2(admin, savedRow));
    }

    const [formatted] = await formatMessagesForViewer(admin, [savedRow], isChatAdmin);
    return jsonResp(200, { ok: true, message: formatted }, cors);
  }

  if (action === 'sign-media-read') {
    const msgId = Number(body.msgId || 0);
    if (!Number.isInteger(msgId) || msgId <= 0) return jsonResp(400, { ok: false, error: 'Invalid msgId.' }, cors);
    const { data: msg } = await admin.from('lumen_chat_messages').select('*').eq('id', msgId).maybeSingle();
    if (!msg || !msg.media_path) return jsonResp(404, { ok: false, error: 'Media not found.' }, cors);
    const msgRoom = normalizeRoomId(msg.room_id);
    if (!isPermAdmin && !unlockedRooms.includes(msgRoom)) return jsonResp(403, { ok: false, error: 'Room locked.' }, cors);
    if (msg.deleted_for_everyone && !isChatAdmin) return jsonResp(403, { ok: false, error: 'Message was deleted.' }, cors);
    if (msg.media_storage === 'backup' && isBackupS3Configured()) {
      const mediaUrl = await presignBackupS3Url('GET', msg.media_path, SIGNED_READ_TTL_SEC);
      return jsonResp(200, { ok: true, mediaUrl, mediaUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000 }, cors);
    }
    const { data: s } = await admin.storage.from(BUCKET).createSignedUrl(msg.media_path, SIGNED_READ_TTL_SEC);
    if (!s?.signedUrl) return jsonResp(404, { ok: false, error: 'Media missing in storage.' }, cors);
    return jsonResp(200, { ok: true, mediaUrl: s.signedUrl, mediaUrlExpiresAt: Date.now() + SIGNED_READ_TTL_SEC * 1000 }, cors);
  }

  if (action === 'delete-message') {
    const msgId = Number(body.msgId || 0);
    const mode = typeof body.mode === 'string' ? body.mode : 'for_me';
    if (!Number.isInteger(msgId) || msgId <= 0) return jsonResp(400, { ok: false, error: 'Invalid message ID.' }, cors);

    const { data: msg } = await admin.from('lumen_chat_messages').select('*').eq('id', msgId).maybeSingle();
    if (!msg) return jsonResp(404, { ok: false, error: 'Message not found.' }, cors);
    const msgRoom = normalizeRoomId(msg.room_id);
    if (!isPermAdmin && !unlockedRooms.includes(msgRoom)) return jsonResp(403, { ok: false, error: 'Room access denied.' }, cors);

    if (mode === 'for_me') {
      const prevHidden = Array.isArray(msg.hidden_for_keys) ? msg.hidden_for_keys : [];
      if (!prevHidden.includes(dk)) {
        await admin.from('lumen_chat_messages').update({ hidden_for_keys: [...prevHidden, dk] }).eq('id', msgId);
      }
      return jsonResp(200, { ok: true, mode: 'for_me', id: msgId }, cors);
    }

    if (mode === 'for_everyone') {
      const isOwn = msg.sender_device_key === dk;
      if (!isOwn && !isChatAdmin) {
        return jsonResp(403, { ok: false, error: 'Only the sender or an Admin can delete for everyone.' }, cors);
      }
      // Keep original text & media intact in DB/B2 so Admin still has full visibility!
      await admin.from('lumen_chat_messages').update({
        deleted_for_everyone: true,
        deleted_by_name: member?.display_name || permAdmin.name || 'User',
        deleted_by_role: isPermAdmin ? 'admin' : (isChatAdmin ? 'chat_admin' : 'member'),
        deleted_at: nowIso,
      }).eq('id', msgId);
      return jsonResp(200, { ok: true, mode: 'for_everyone', id: msgId }, cors);
    }

    if (mode === 'permanent') {
      if (!isChatAdmin) {
        return jsonResp(403, { ok: false, error: 'Admin permission required to erase permanently.' }, cors);
      }
      if (msg.media_path && CHAT_MEDIA_PATH_RE.test(msg.media_path)) {
        if (isBackupS3Configured()) {
          try { await fetch(await presignBackupS3Url('DELETE', msg.media_path, 300), { method: 'DELETE' }); } catch {}
        }
        if (msg.media_storage === 'supabase') {
          try { await admin.storage.from(BUCKET).remove([msg.media_path]); } catch {}
        }
      }
      if (isBackupS3Configured()) {
        try { await fetch(await presignBackupS3Url('DELETE', `chat_backup/${msgRoom}/${msgId}.json`, 300), { method: 'DELETE' }); } catch {}
      }
      await admin.from('lumen_chat_messages').delete().eq('id', msgId);
      return jsonResp(200, { ok: true, mode: 'permanent', id: msgId }, cors);
    }

    return jsonResp(400, { ok: false, error: 'Invalid delete mode.' }, cors);
  }

  if (action === 'remove-member') {
    if (!isPermAdmin) return jsonResp(403, { ok: false, error: 'Only Permanent Admin can remove members.' }, cors);
    const tdk = sanitizeDeviceKey(body.targetDeviceKey);
    if (!tdk || tdk.length < 8) return jsonResp(400, { ok: false, error: 'Invalid member target.' }, cors);
    if (tdk === dk) return jsonResp(400, { ok: false, error: 'You cannot remove yourself.' }, cors);
    const { data: tgt } = await admin
      .from('lumen_chat_members')
      .select('device_key, display_name, is_permanent_admin')
      .eq('room_id', roomId)
      .eq('device_key', tdk)
      .maybeSingle();
    if (!tgt) return jsonResp(404, { ok: false, error: 'Member not found in this room.' }, cors);
    const { data: tgtVis } = await admin.from('lumen_visitors').select('id, name, is_admin, admin_locked').eq('device_key', tdk).maybeSingle();
    const tgtIsSuper = Boolean(tgtVis && (Number(tgtVis.id) === 1 || (tgtVis.is_admin === true && /sagar/i.test(String(tgtVis.name || '')))) && tgtVis.admin_locked !== true);
    if (tgtIsSuper) return jsonResp(403, { ok: false, error: 'Super Admin cannot be removed.' }, cors);
    if (tgt.is_permanent_admin && !isSuperAdmin) {
      return jsonResp(403, { ok: false, error: 'Only Super Admin (Sagar) can remove another Admin.' }, cors);
    }
    if (tgt.is_permanent_admin && isSuperAdmin) {
      try { await admin.from('lumen_visitors').update({ is_admin: false, updated_at: nowIso }).eq('device_key', tdk); } catch {}
    }
    const remBase = admin
      .from('lumen_chat_members')
      .update({ code_epoch: 0, is_chat_admin: false, is_permanent_admin: false, last_seen_at: nowIso })
      .eq('device_key', tdk);
    const { error: remErr } = await (tgt.is_permanent_admin && isSuperAdmin ? remBase : remBase.eq('room_id', roomId));
    if (remErr) return jsonResp(502, { ok: false, error: 'Could not remove member.' }, cors);
    await patchChatAgent(admin, (cur) => ({
      ...cur,
      lastHealNote: `Member "${tgt.display_name}" removed from ${ROOM_DEFS[roomId].label}`,
    }));
    return jsonResp(200, { ok: true, roomId, removedDeviceKey: tdk, removedName: tgt.display_name }, cors);
  }

  if (action === 'admin-update-room') {
    if (!isChatAdmin) return jsonResp(403, { ok: false, error: 'Admin access required.' }, cors);
    let nextCfg = { ...cfg };

    if (typeof body.onlyAdminsCanText === 'boolean') {
      nextCfg.onlyAdminsCanText = body.onlyAdminsCanText;
    }

    // Only Permanent Admin can change the Secret Code or promote/demote other Chat Admins
    if (typeof body.newSecretCode === 'string' && body.newSecretCode.trim()) {
      if (!isPermAdmin) return jsonResp(403, { ok: false, error: 'Only Permanent Admin can change the room secret code.' }, cors);
      const nextCode = cleanName(body.newSecretCode, '', 32);
      if (nextCode.length < 2) return jsonResp(400, { ok: false, error: 'Secret code must be at least 2 characters.' }, cors);
      const otherRoomId: ChatRoomId = roomId === 'main' ? 'room2' : 'main';
      if (await verifyRoomSecretConstantTime(nextCode, cfgs[otherRoomId].secretCodeHash)) {
        return jsonResp(400, { ok: false, error: `That code is already used by ${ROOM_DEFS[otherRoomId].label}. Choose a different secret code.` }, cors);
      }
      nextCfg.secretCodeHash = await hashRoomSecret(nextCode);
      nextCfg.secretCodeAdminView = nextCode;
      nextCfg.codeEpoch = cfg.codeEpoch + 1;
    }

    if (typeof body.targetDeviceKey === 'string' && typeof body.setChatAdmin === 'boolean') {
      if (!isPermAdmin) return jsonResp(403, { ok: false, error: 'Only Permanent Admin can manage group admins.' }, cors);
      const tdk = sanitizeDeviceKey(body.targetDeviceKey);
      if (!tdk) return jsonResp(400, { ok: false, error: 'Invalid member target.' }, cors);
      const { data: tgt } = await admin.from('lumen_chat_members').select('is_permanent_admin').eq('room_id', roomId).eq('device_key', tdk).maybeSingle();
      if (!tgt) return jsonResp(404, { ok: false, error: 'Member not found.' }, cors);
      if (tgt.is_permanent_admin) return jsonResp(400, { ok: false, error: 'Permanent Admin role cannot be removed.' }, cors);
      await admin.from('lumen_chat_members').update({ is_chat_admin: body.setChatAdmin }).eq('room_id', roomId).eq('device_key', tdk);
    }

    nextCfg.updatedAt = nowIso;
    nextCfg.updatedBy = member?.display_name || permAdmin.name || 'Admin';
    await admin.from('lumen_runtime_config').upsert({
      key: ROOM_DEFS[roomId].configKey,
      value: JSON.stringify(nextCfg),
      updated_at: nowIso,
    }, { onConflict: 'key' });

    return jsonResp(200, {
      ok: true,
      roomId,
      room: {
        id: roomId,
        label: ROOM_DEFS[roomId].label,
        onlyAdminsCanText: nextCfg.onlyAdminsCanText,
        codeEpoch: nextCfg.codeEpoch,
        adminRoomSecretCode: isPermAdmin ? nextCfg.secretCodeAdminView : undefined,
      },
    }, cors);
  }

  if (action === 'backup-sync-all') {
    if (!isChatAdmin) return jsonResp(403, { ok: false, error: 'Admin access required.' }, cors);
    if (!isBackupS3Configured()) {
      return jsonResp(200, { ok: true, backupConfigured: false, syncedMessages: 0, syncedMedia: 0, error: '10 GB B2 backup secrets not configured.' }, cors);
    }
    const { data: allRows, error: aErr } = await admin.from('lumen_chat_messages').select('*').order('id', { ascending: true }).limit(500);
    if (aErr) return jsonResp(502, { ok: false, error: 'Could not read messages for backup.' }, cors);
    let syncedMessages = 0;
    let syncedMedia = 0;
    for (const r of (allRows || [])) {
      const res = await mirrorMessageToBackupB2(admin, r);
      if (res.jsonOk) syncedMessages++;
      if (res.mediaOk) syncedMedia++;
    }
    const updatedStatus = await patchChatAgent(admin, (cur) => ({
      ...cur,
      backupConfigured: true,
      backupSyncedCount: syncedMessages,
      backupMediaCount: syncedMedia,
      lastHealNote: `10 GB Cloud Backup synced: ${syncedMessages} msgs & ${syncedMedia} media`,
    }));
    return jsonResp(200, { ok: true, backupConfigured: true, syncedMessages, syncedMedia, totalScanned: (allRows || []).length, agentStatus: updatedStatus }, cors);
  }

  if (action === 'chat-agent-heal') {
    if (!isChatAdmin) return jsonResp(403, { ok: false, error: 'Admin access required.' }, cors);
    let dbHealthy = false;
    let mediaUploadsReady = false;
    let mediaUploadMode: 'supabase' | 'backup' | 'degraded' = 'degraded';
    let healsApplied: string[] = [];

    // 1. Verify DB access
    const { error: dbErr } = await admin.from('lumen_chat_members').select('id', { head: true, count: 'exact' });
    const { error: msgErr } = await admin.from('lumen_chat_messages').select('id', { head: true, count: 'exact' });
    dbHealthy = !dbErr && !msgErr;

    // 2. Verify Secret Code Gate hash is intact for BOTH rooms
    const gateOkMain = typeof cfgs.main.secretCodeHash === 'string' && cfgs.main.secretCodeHash.length >= 20 && cfgs.main.codeEpoch >= 1;
    const gateOkR2 = typeof cfgs.room2.secretCodeHash === 'string' && cfgs.room2.secretCodeHash.length >= 20 && cfgs.room2.codeEpoch >= 1;
    if (!gateOkMain || !gateOkR2) healsApplied.push('secret-code-gate');

    // 3. Probe signed upload route (does NOT store any junk file)
    const probePath = `chat_media/_health_probe_${Date.now()}.txt`;
    const { data: probeSigned, error: probeErr } = await admin.storage.from(BUCKET).createSignedUploadUrl(probePath, { upsert: true });
    if (!probeErr && probeSigned?.signedUrl) {
      mediaUploadsReady = true;
      mediaUploadMode = 'supabase';
    } else if (isBackupS3Configured()) {
      mediaUploadsReady = true;
      mediaUploadMode = 'backup';
      healsApplied.push('backup-upload-failover');
    }

    const healedStatus = await patchChatAgent(admin, (cur) => ({
      ...cur,
      secretCodeGateActive: true,
      backupConfigured: isBackupS3Configured(),
      dbHealthy,
      mediaUploadsReady,
      mediaUploadMode,
      autoHeals: cur.autoHeals + (healsApplied.length > 0 ? 1 : 0),
      lastHealedAt: nowIso,
      lastHealNote: healsApplied.length > 0
        ? `Auto-healed: ${healsApplied.join(', ')}`
        : (dbHealthy && mediaUploadsReady ? `Verified OK — Both rooms, DB & Media ready${isBackupS3Configured() ? ' (10 GB B2 Backup ON)' : ''}` : 'Check storage or DB permissions'),
    }));

    return jsonResp(200, {
      ok: true,
      roomId,
      agentStatus: healedStatus,
      room: {
        id: roomId,
        label: ROOM_DEFS[roomId].label,
        onlyAdminsCanText: cfg.onlyAdminsCanText,
        codeEpoch: cfg.codeEpoch,
        adminRoomSecretCode: isPermAdmin ? cfg.secretCodeAdminView : undefined,
      },
    }, cors);
  }

  return jsonResp(400, { ok: false, error: 'Unknown chat action.' }, cors);
  } catch (err: any) {
    console.error('[lumen-chat-fatal]', debugStep, err?.stack || err?.message || String(err));
    return jsonResp(500, { ok: false, error: `Chat error (${debugStep}): ${String(err?.message || 'Internal error').slice(0, 160)}` }, cors);
  }
});
