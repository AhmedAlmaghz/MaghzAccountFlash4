import { describe, it, expect } from 'vitest';
import {
  DRIVE_CORE_SCOPES,
  buildAuthUrl,
  chunkRanges,
  codeExchangeBody,
  createOAuthState,
  createPkcePair,
  isAccessTokenStale,
  parseCallback,
  refreshRequestBody,
  tokenExpiryMs,
} from './googleDriveCore.js';

describe('googleDriveCore (installed-app PKCE)', () => {
  it('PKCE challenge matches the RFC 7636 Appendix B vector', () => {
    // verifier bytes are the base64url-decoded RFC example verifier.
    const verifierBytes = Buffer.from(
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      'base64url',
    );
    const pair = createPkcePair(verifierBytes);
    expect(pair.verifier).toBe('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    expect(pair.challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('generates distinct random verifiers and states', () => {
    const a = createPkcePair();
    const b = createPkcePair();
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createOAuthState()).not.toBe(createOAuthState());
  });

  it('auth URL carries offline access, consent prompt, S256 and least-privilege scopes', () => {
    const url = new URL(
      buildAuthUrl({
        clientId: 'cid.apps.googleusercontent.com',
        redirectUri: 'http://127.0.0.1:54321/oauth/callback',
        state: 'st1',
        challenge: 'ch1',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('cid.apps.googleusercontent.com');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:54321/oauth/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge')).toBe('ch1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('scope')).toBe(DRIVE_CORE_SCOPES.join(' '));
    expect(DRIVE_CORE_SCOPES[0]).toBe('https://www.googleapis.com/auth/drive.file');
  });

  it('parses callbacks and rejects state mismatches / provider errors', () => {
    expect(parseCallback('/oauth/callback?code=abc&state=s1', 's1')).toEqual({ code: 'abc', state: 's1' });
    expect(parseCallback('/oauth/callback?code=abc&state=evil', 's1')).toEqual({ error: 'state_mismatch' });
    expect(parseCallback('/oauth/callback?error=access_denied&state=s1', 's1')).toEqual({ error: 'access_denied' });
    expect(parseCallback('/oauth/callback?state=s1', 's1')).toEqual({ error: 'missing_code' });
  });

  it('token request bodies are url-encoded grants', () => {
    const exchange = new URLSearchParams(
      codeExchangeBody({ code: 'c/ode', verifier: 'v', clientId: 'cid', redirectUri: 'http://127.0.0.1:1/oauth/callback' }),
    );
    expect(exchange.get('grant_type')).toBe('authorization_code');
    expect(exchange.get('code')).toBe('c/ode');
    expect(exchange.get('code_verifier')).toBe('v');
    const refresh = new URLSearchParams(refreshRequestBody({ refreshToken: 'rt', clientId: 'cid' }));
    expect(refresh.get('grant_type')).toBe('refresh_token');
    expect(refresh.get('refresh_token')).toBe('rt');
  });

  it('staleness honors the safety margin', () => {
    const now = 1_700_000_000_000;
    expect(isAccessTokenStale(now + 60_000, now)).toBe(true); // inside 5-min margin
    expect(isAccessTokenStale(now + 10 * 60_000, now)).toBe(false);
    expect(isAccessTokenStale(0, now)).toBe(true);
    expect(isAccessTokenStale(Number.NaN, now)).toBe(true);
    expect(tokenExpiryMs(3600, now)).toBe(now + 3_600_000);
    expect(tokenExpiryMs(undefined, now)).toBe(now + 3_600_000);
  });

  it('chunk plan covers the body with 256 KiB-multiple chunks', () => {
    expect(chunkRanges(0)).toEqual([]);
    expect(chunkRanges(100)).toEqual([{ start: 0, end: 100 }]);
    const size = 8 * 1024 * 1024;
    const ranges = chunkRanges(size * 2 + 5);
    expect(ranges).toEqual([
      { start: 0, end: size },
      { start: size, end: size * 2 },
      { start: size * 2, end: size * 2 + 5 },
    ]);
    for (const r of ranges.slice(0, -1)) {
      expect((r.end - r.start) % (256 * 1024)).toBe(0);
    }
  });
});
