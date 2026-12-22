/**
 * Handoff SSO (client side, managed mode only).
 *
 * The platform console redirects an authenticated customer to the tenant
 * host with a short-lived signed token:
 *
 *     https://<tenant-host>/?handoff=<token>
 *
 * We exchange it server-side (POST /api/auth/handoff) for a regular relay
 * session JWT + user, then start the same local session a password login
 * would. The token is stripped from the address bar before the exchange so
 * it never lingers in history or gets shared accidentally.
 *
 * Self-hosted and desktop builds never call this (isManaged() is false).
 */

import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';
import { setRelayToken } from '@/core/database/relayClient';
import { useAuthStore } from './store';
import type { Permission, User } from './types';

export const HANDOFF_QUERY_PARAM = 'handoff';

export interface HandoffResult {
  applied: boolean;
  success?: boolean;
  error?: string;
}

/** Read the handoff token from the current URL (query string only). */
export function readHandoffToken(): string | null {
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get(HANDOFF_QUERY_PARAM);
    return token && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

/** Remove the handoff parameter from the address bar without navigating. */
export function stripHandoffToken(): void {
  try {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has(HANDOFF_QUERY_PARAM)) return;
    url.searchParams.delete(HANDOFF_QUERY_PARAM);
    const next = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, '', next || '/');
  } catch {
    /* history unavailable — token stays in the URL but is single-use */
  }
}

let bootToken: string | null = null;
let bootCaptured = false;

/**
 * Capture the token once, as early as possible, and strip it from the URL.
 * This MUST happen before React Router mounts: ProtectedRoute's redirect to
 * /login runs in a child effect (before the parent App effect) and replaces
 * the URL with `/login`, dropping the query string. A later read would miss
 * the token entirely.
 */
function captureBootToken(): string | null {
  if (bootCaptured) return bootToken;
  bootCaptured = true;
  bootToken = readHandoffToken();
  if (bootToken) stripHandoffToken();
  return bootToken;
}

// Module-load capture: main.tsx imports this module before rendering.
captureBootToken();

/** Test helper — allow a fresh URL to be captured between test cases. */
export function resetHandoffCaptureForTests(): void {
  bootToken = null;
  bootCaptured = false;
}

/** Exchange a handoff token for a relay session and sign the user in. */
export async function consumeHandoffToken(
  token: string,
  fetchImpl?: typeof fetch,
): Promise<{ success: boolean; error?: string }> {
  if (!isManaged()) return { success: false, error: 'not-managed' };
  const features = getRuntimeContext()?.features ?? {};
  if (features.handoffSso !== true) return { success: false, error: 'handoff-disabled' };
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { success: false, error: 'fetch-unavailable' };
  try {
    const res = await doFetch('/api/auth/handoff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Maghz-Mode': 'managed' },
      body: JSON.stringify({ token }),
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as {
      success?: boolean;
      token?: unknown;
      user?: User;
      permissions?: Permission[];
      error?: string;
      code?: string;
    } | null;
    if (!res.ok || !data || data.success !== true || typeof data.token !== 'string' || !data.user) {
      return {
        success: false,
        error: (data && (data.error || data.code)) || `handoff failed (${res.status})`,
      };
    }
    setRelayToken(data.token);
    useAuthStore.getState().login(data.user, Array.isArray(data.permissions) ? data.permissions : []);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Boot hook: if the URL carries a handoff token in managed mode, strip it
 * and exchange it. Returns `{ applied: false }` for normal visits.
 */
export async function applyHandoffFromUrl(opts?: { fetchImpl?: typeof fetch }): Promise<HandoffResult> {
  const token = captureBootToken();
  if (!token) return { applied: false };
  if (!isManaged()) return { applied: false };
  const result = await consumeHandoffToken(token, opts?.fetchImpl);
  return { applied: true, ...result };
}
