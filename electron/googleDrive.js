// ─── Google Drive backup target (Electron main process) ─────────────────────
// Professional desktop OAuth: installed-app PKCE flow with a loopback
// redirect on 127.0.0.1 (Google's recommended desktop pattern). The system
// browser shows the familiar Google sign-in + consent screen; tokens never
// touch the renderer. The refresh token lives in an OS-keychain-encrypted
// vault (safeStorage, enc:v1 envelope — same pattern as aiHandler API keys),
// so scheduled backups renew silently without any user interaction.
//
// Client id resolution order: GOOGLE_DRIVE_CLIENT_ID build env (vendor
// default, Desktop-app OAuth client) → per-connect payload (BYO client id
// from company settings) → vault-stored id from the last connect. An empty
// result means "not configured" and the UI guides the admin setup.
//
// Channels (all session-gated via authenticateIpcSession):
//   drive:status    settings.view   — { connected, email, configured }
//   drive:connect   settings.edit   — opens browser, resolves after consent
//   drive:disconnect settings.edit  — revoke (best effort) + wipe vault
//   drive:list      settings.view   — files in MaghzAccount Backups folder
//   drive:upload    settings.edit   — multipart <=8MiB, resumable above
//   drive:download  settings.view   — alt=media text
//   drive:delete    settings.edit

import { ipcMain, shell, safeStorage, app } from 'electron';
import { createServer } from 'node:http';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { authenticateIpcSession } from './dbHandler.js';
import {
  DRIVE_CORE_SCOPES,
  DRIVE_FOLDER_NAME,
  OAUTH_CALLBACK_PATH,
  TOKEN_ENDPOINT,
  REVOKE_ENDPOINT,
  USERINFO_ENDPOINT,
  RESUMABLE_THRESHOLD_BYTES,
  buildAuthUrl,
  createOAuthState,
  createPkcePair,
  chunkRanges,
  codeExchangeBody,
  isAccessTokenStale,
  parseCallback,
  refreshRequestBody,
  tokenExpiryMs,
} from './googleDriveCore.js';

const ENC_PREFIX = 'enc:v1:';
const CONNECT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/** Vendor default client id, injected at build time (Desktop-app type). */
const ENV_CLIENT_ID = (process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim();

function encryptSecret(plain) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw Object.assign(
      new Error('تشفير نظام التشغيل غير متاح — لا يمكن حفظ اتصال Google بأمان على هذا الجهاز'),
      { code: 'ENCRYPTION_UNAVAILABLE' },
    );
  }
  return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
}

function decryptSecret(stored) {
  if (!stored || !stored.startsWith(ENC_PREFIX)) return null;
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'));
  } catch {
    return null;
  }
}

function vaultPath() {
  return join(app.getPath('userData'), 'google-drive-vault.json');
}

function loadVault() {
  try {
    const path = vaultPath();
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function saveVault(vault) {
  const path = vaultPath();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(vault), 'utf8');
  renameSync(tmp, path);
}

function clearVault() {
  try {
    const path = vaultPath();
    if (existsSync(path)) writeFileSync(path, '{}', 'utf8');
  } catch {
    // best effort — a leftover husk holds no secrets once overwritten below
  }
  memoryAccessToken = null;
  memoryExpiresAt = 0;
}

let memoryAccessToken = null;
let memoryExpiresAt = 0;
let connectInFlight = false;

function resolveClientId(explicit) {
  const fromPayload = typeof explicit === 'string' ? explicit.trim() : '';
  if (fromPayload) return fromPayload;
  if (ENV_CLIENT_ID) return ENV_CLIENT_ID;
  return (loadVault()?.clientId || '').trim();
}

async function fetchUserEmail(accessToken) {
  try {
    const res = await fetch(USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.email === 'string' && data.email ? data.email : null;
  } catch {
    return null;
  }
}

async function postToken(body) {
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    const hint = data?.error === 'invalid_grant'
      ? 'انتهت جلسة Google أو أُلغي الربط — سجّل الدخول مجدداً'
      : `فشل تبادل رموز Google (${res.status}${data?.error ? `: ${data.error}` : ''})`;
    throw Object.assign(new Error(hint), {
      code: data?.error === 'invalid_grant' ? 'RECONNECT_REQUIRED' : 'TOKEN_EXCHANGE_FAILED',
    });
  }
  return data;
}

/**
 * A usable access token: memory cache → refresh grant → clear vault on
 * invalid_grant (the user must reconnect interactively). Never returns an
 * expired token.
 */
async function getAccessToken() {
  if (memoryAccessToken && !isAccessTokenStale(memoryExpiresAt)) return memoryAccessToken;
  const vault = loadVault();
  const refreshToken = decryptSecret(vault?.refreshToken);
  if (!refreshToken) {
    throw Object.assign(new Error('Not connected to Google Drive'), { code: 'NOT_CONNECTED' });
  }
  const clientId = resolveClientId(vault?.clientId);
  if (!clientId) {
    throw Object.assign(new Error('Google Client ID is not configured'), { code: 'NOT_CONFIGURED' });
  }
  let data;
  try {
    data = await postToken(refreshRequestBody({ refreshToken, clientId }));
  } catch (err) {
    if (err.code === 'RECONNECT_REQUIRED') clearVault();
    throw err;
  }
  memoryAccessToken = data.access_token;
  memoryExpiresAt = tokenExpiryMs(data.expires_in);
  // Persist the fresh access token too (defense in depth for offline reads);
  // a rotated refresh token, when Google issues one, replaces the old.
  saveVault({
    ...vault,
    accessToken: encryptSecret(memoryAccessToken),
    expiresAt: memoryExpiresAt,
    ...(data.refresh_token ? { refreshToken: encryptSecret(data.refresh_token) } : {}),
  });
  return memoryAccessToken;
}

async function driveFetch(path, init = {}) {
  const token = await getAccessToken();
  const doFetch = (t) =>
    fetch(`https://www.googleapis.com${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${t}`, ...(init.headers || {}) },
    });
  let res = await doFetch(token);
  if (res.status === 401) {
    // Token revoked/expired server-side between cache and call — force renew.
    memoryExpiresAt = 0;
    const fresh = await getAccessToken();
    res = await doFetch(fresh);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Drive request failed (${res.status}): ${body.slice(0, 300)}`);
  }
  return res;
}

async function folderId() {
  const q = encodeURIComponent(
    `mimeType = 'application/vnd.google-apps.folder' and name = '${DRIVE_FOLDER_NAME}' and trashed = false`,
  );
  const found = await (await driveFetch(`/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`)).json();
  if (found?.files?.[0]?.id) return found.files[0].id;
  const created = await (
    await driveFetch('/drive/v3/files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    })
  ).json();
  if (!created?.id) throw new Error('Could not create Drive folder');
  return created.id;
}

async function listBackups() {
  const folder = await folderId();
  const q = encodeURIComponent(`'${folder}' in parents and trashed = false`);
  const data = await (
    await driveFetch(`/drive/v3/files?q=${q}&fields=files(id,name,size,modifiedTime)&pageSize=100&orderBy=modifiedTime desc`)
  ).json();
  const files = Array.isArray(data?.files) ? data.files : [];
  return files.map((f) => ({
    id: f.id,
    name: f.name,
    size: Number(f.size ?? 0),
    modifiedTime: f.modifiedTime,
  }));
}

async function uploadMultipart(name, buffer, folder) {
  const boundary = `maghz${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const meta = JSON.stringify({ name, parents: [folder] });
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
  const body = Buffer.concat([head, buffer, tail]);
  const data = await (
    await driveFetch('/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    })
  ).json();
  if (!data?.id) throw new Error('Drive upload returned no file id');
  return data.id;
}

async function uploadResumable(name, buffer, folder) {
  const token = await getAccessToken();
  const sessionRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/json',
        'X-Upload-Content-Length': String(buffer.length),
      },
      body: JSON.stringify({ name, parents: [folder] }),
    },
  );
  const sessionUrl = sessionRes.headers.get('location');
  if (!sessionRes.ok || !sessionUrl) {
    throw new Error(`Drive resumable session failed (${sessionRes.status})`);
  }
  let fileId = null;
  for (const range of chunkRanges(buffer.length)) {
    const chunk = buffer.subarray(range.start, range.end);
    const res = await fetch(sessionUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Content-Range': `bytes ${range.start}-${range.end - 1}/${buffer.length}`,
      },
      body: chunk,
    });
    if (res.status === 200 || res.status === 201) {
      const data = await res.json().catch(() => ({}));
      fileId = data?.id || fileId;
    } else if (res.status !== 308) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`Drive chunk upload failed (${res.status}): ${bodyText.slice(0, 200)}`);
    }
  }
  if (!fileId) throw new Error('Drive resumable upload finished without a file id');
  return fileId;
}

async function uploadBackup(name, content) {
  const buffer = Buffer.from(String(content ?? ''), 'utf8');
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error('Backup is too large for Drive upload from the desktop connector');
  }
  const folder = await folderId();
  return buffer.length > RESUMABLE_THRESHOLD_BYTES
    ? uploadResumable(name, buffer, folder)
    : uploadMultipart(name, buffer, folder);
}

function callbackHtml(ok, message) {
  const color = ok ? '#059669' : '#dc2626';
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">` +
    `<title>MaghzERP</title><body style="font-family:system-ui;text-align:center;padding:48px 24px">` +
    `<h2 style="color:${color}">${ok ? 'تم الربط بنجاح' : 'تعذّر الربط'}</h2>` +
    `<p>${message}</p><p style="color:#888">يمكنك إغلاق هذه النافذة والعودة إلى التطبيق.</p></body></html>`;
}

/**
 * Interactive connect: PKCE pair → system browser → loopback callback →
 * code exchange → vault. Resolves with the account status. Single-flight.
 */
async function connectInteractive(clientId) {
  if (connectInFlight) {
    throw Object.assign(new Error('نافذة تسجيل الدخول مفتوحة بالفعل — أكمل تسجيل الدخول في المتصفح'), {
      code: 'CONNECT_IN_PROGRESS',
    });
  }
  if (!clientId) {
    throw Object.assign(new Error('Google Client ID is not configured'), { code: 'NOT_CONFIGURED' });
  }
  connectInFlight = true;
  const { verifier, challenge } = createPkcePair();
  const state = createOAuthState();
  let server;
  let timer;
  try {
    let settle;
    const codePromise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    server = createServer((req, res) => {
      try {
        const parsed = parseCallback(req.url || '/', state);
        if (parsed.error) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(callbackHtml(false, `خطأ: ${parsed.error}`));
          settle.reject(Object.assign(new Error(`Google sign-in failed: ${parsed.error}`), { code: 'OAUTH_CALLBACK_ERROR' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackHtml(true, 'تم ربط حساب Google Drive بنجاح.'));
        settle.resolve(parsed.code);
      } catch (err) {
        settle.reject(err);
      }
    });
    const port = await new Promise((resolvePort, rejectPort) => {
      server.once('error', rejectPort);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') resolvePort(addr.port);
        else rejectPort(new Error('Could not determine loopback port'));
      });
    });
    timer = setTimeout(() => {
      settle.reject(Object.assign(new Error('انتهت مهلة تسجيل الدخول (5 دقائق)'), { code: 'CONNECT_TIMEOUT' }));
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();
    const redirectUri = `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`;
    const authUrl = buildAuthUrl({ clientId, redirectUri, state, challenge, scopes: DRIVE_CORE_SCOPES });
    await shell.openExternal(authUrl);
    const code = await codePromise;
    const data = await postToken(codeExchangeBody({ code, verifier, clientId, redirectUri }));
    if (!data.refresh_token) {
      throw Object.assign(
        new Error('لم يُستلم رمز تحديث من Google — أعد المحاولة (يُشترط موافقة واحدة تمنح الرمز)'),
        { code: 'NO_REFRESH_TOKEN' },
      );
    }
    memoryAccessToken = data.access_token;
    memoryExpiresAt = tokenExpiryMs(data.expires_in);
    const email = await fetchUserEmail(memoryAccessToken);
    saveVault({
      clientId,
      email: email || null,
      refreshToken: encryptSecret(data.refresh_token),
      accessToken: encryptSecret(memoryAccessToken),
      expiresAt: memoryExpiresAt,
      updatedAt: new Date().toISOString(),
    });
    return { connected: true, email: email || null, configured: true };
  } finally {
    connectInFlight = false;
    if (timer) clearTimeout(timer);
    try { server?.close(); } catch { /* already closed */ }
  }
}

async function disconnect() {
  const vault = loadVault();
  const refreshToken = decryptSecret(vault?.refreshToken);
  const accessToken = memoryAccessToken || decryptSecret(vault?.accessToken);
  const token = refreshToken || accessToken;
  if (token) {
    try {
      await fetch(REVOKE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
      });
    } catch {
      // best effort — local wipe proceeds regardless
    }
  }
  clearVault();
}

function statusOf(clientIdHint) {
  const vault = loadVault();
  const hasRefresh = !!decryptSecret(vault?.refreshToken);
  return {
    connected: hasRefresh,
    email: vault?.email || null,
    configured: !!resolveClientId(clientIdHint),
  };
}

const fail = (err) => ({
  success: false,
  error: err?.message || String(err),
  code: err?.code || 'DRIVE_ERROR',
});

export function registerGoogleDriveHandlers() {
  ipcMain.handle('drive:status', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.view' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      return { success: true, ...statusOf(payload.clientId) };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:connect', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      const clientId = resolveClientId(payload.clientId);
      const status = await connectInteractive(clientId);
      return { success: true, ...status };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:disconnect', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      await disconnect();
      return { success: true, connected: false };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:list', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.view' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      return { success: true, files: await listBackups() };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:upload', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      const name = String(payload.name || 'backup.mab').replace(/[\\/:*?"<>|]/g, '-');
      const id = await uploadBackup(name, String(payload.content ?? ''));
      return { success: true, id };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:download', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.view' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      const text = await (await driveFetch(`/drive/v3/files/${encodeURIComponent(String(payload.id || ''))}?alt=media`)).text();
      return { success: true, text };
    } catch (err) {
      return fail(err);
    }
  });

  ipcMain.handle('drive:delete', async (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
    if (!auth.ok) return { success: false, error: auth.error };
    try {
      await driveFetch(`/drive/v3/files/${encodeURIComponent(String(payload.id || ''))}`, { method: 'DELETE' });
      return { success: true };
    } catch (err) {
      return fail(err);
    }
  });
}
