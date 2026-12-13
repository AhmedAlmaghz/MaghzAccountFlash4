// ─── Google Drive OAuth core (pure logic, no Electron imports) ──────────────
// Installed-app OAuth 2.0 with PKCE + loopback redirect, per Google's current
// guidance for desktop apps (https://developers.google.com/identity/programs/
// desktop-app): system browser opens the consent screen, Google redirects to
// http://127.0.0.1:<ephemeral-port>/oauth/callback, tokens are exchanged with
// the PKCE verifier (no client secret — an installed-app client id is public
// by design). This module holds only deterministic helpers so it can be unit
// tested without Electron; electron/googleDrive.js wires IO around it.

import { createHash, randomBytes } from 'node:crypto';

/** Least-privilege file scope + identity read (shows the linked account). */
export const DRIVE_CORE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'openid',
  'email',
];

export const DRIVE_FOLDER_NAME = 'MaghzAccount Backups';
export const OAUTH_CALLBACK_PATH = '/oauth/callback';
export const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
export const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';

/** Above this many bytes, upload resumably in chunks instead of multipart. */
export const RESUMABLE_THRESHOLD_BYTES = 8 * 1024 * 1024;
/** Drive requires resumable chunks to be multiples of 256 KiB (except last). */
export const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;

function base64Url(buffer) {
  return Buffer.from(buffer)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/** PKCE verifier + S256 challenge pair (RFC 7636). */
export function createPkcePair(verifierBytes) {
  const verifier = verifierBytes ? base64Url(verifierBytes) : base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** Random anti-CSRF state value for one authorization attempt. */
export function createOAuthState() {
  return base64Url(randomBytes(24));
}

export function buildAuthUrl({ clientId, redirectUri, state, challenge, scopes = DRIVE_CORE_SCOPES }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    // prompt=consent guarantees a refresh_token on (re)connect; without it
    // Google only issues one on first consent and silent renewal later dies.
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    include_granted_scopes: 'true',
  });
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/** Parse the loopback callback request URL into { code, state, error }. */
export function parseCallback(requestUrl, expectedState) {
  let url;
  try {
    url = new URL(requestUrl, 'http://127.0.0.1');
  } catch {
    return { error: 'bad_callback_url' };
  }
  const error = url.searchParams.get('error');
  if (error) return { error };
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code) return { error: 'missing_code' };
  if (expectedState && state !== expectedState) return { error: 'state_mismatch' };
  return { code, state };
}

/** application/x-www-form-urlencoded body for the code exchange. */
export function codeExchangeBody({ code, verifier, clientId, redirectUri }) {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  }).toString();
}

/** Body for the refresh-token grant (silent renewal). */
export function refreshRequestBody({ refreshToken, clientId }) {
  return new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  }).toString();
}

/** True when the access token is expired or within the safety margin. */
export function isAccessTokenStale(expiresAtMs, nowMs = Date.now(), marginMs = 5 * 60 * 1000) {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return true;
  return nowMs >= expiresAtMs - marginMs;
}

/**
 * Chunk plan for resumable uploads: [{start, end}] with end exclusive.
 * Every chunk except the last is RESUMABLE_CHUNK_BYTES (a 256 KiB multiple).
 */
export function chunkRanges(totalBytes, chunkBytes = RESUMABLE_CHUNK_BYTES) {
  const ranges = [];
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return ranges;
  const size = chunkBytes > 0 ? chunkBytes : RESUMABLE_CHUNK_BYTES;
  for (let start = 0; start < totalBytes; start += size) {
    ranges.push({ start, end: Math.min(start + size, totalBytes) });
  }
  return ranges;
}

/** Expiry instant for a fresh token response, with a renewal margin baked in. */
export function tokenExpiryMs(expiresInSeconds, nowMs = Date.now()) {
  const seconds = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return nowMs + seconds * 1000;
}
