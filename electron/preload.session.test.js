import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

/**
 * Preload session survival across renderer reloads.
 *
 * The boot-time company probe (and every later IPC call) authenticates with
 * the preload-closure token — which dies on every reload, landing logged-out
 * boots in the onboarding wizard instead of the login page. The token must
 * therefore persist in sessionStorage (per-window lifetime, cleared with the
 * window — same posture as the web relay JWT), be restored at preload
 * evaluation, and be wiped on logout.
 *
 * Isolation: the CJS preload is evaluated in a fresh vm context per load
 * (a renderer reload IS a fresh preload evaluation). Its `require('electron')`
 * is injected explicitly from the sandbox, so the test does not depend on
 * vi.mock/require.cache plumbing, which differs across Vitest pools
 * (forks/threads/vmThreads) and silently broke under vmThreads.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const PRELOAD_SOURCE = readFileSync(join(HERE, 'preload.cjs'), 'utf8');
const TOKEN_KEY = 'maghz-session-token';

const holder = { exposed: {}, calls: [] };

function makeElectronMock() {
  return {
    contextBridge: {
      exposeInMainWorld: (name, api) => {
        holder.exposed[name] = api;
      },
    },
    ipcRenderer: {
      invoke: async (channel, payload) => {
        holder.calls.push({ channel, payload });
        if (channel === 'auth:login') {
          return { success: true, sessionToken: 'tok-1', user: { id: 'u1' } };
        }
        if (channel === 'auth:logout') return { success: true };
        return { success: true, rows: [] };
      },
      send: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
      removeAllListeners: () => undefined,
    },
  };
}

const mockElectron = makeElectronMock();

function fakeRequire(id) {
  if (id === 'electron') return mockElectron;
  throw new Error(`preload required unexpected module: ${id}`);
}

function evaluatePreload() {
  holder.exposed = {};
  holder.calls = [];
  const sandbox = {
    require: fakeRequire,
    module: { exports: {} },
    exports: {},
    process,
    console,
    sessionStorage,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const script = new vm.Script(PRELOAD_SOURCE, { filename: 'preload.cjs' });
  script.runInContext(sandbox);
  return holder.exposed;
}

function lastCall(channel) {
  const found = [...holder.calls].reverse().find((c) => c.channel === channel);
  return found?.payload;
}

describe('preload session persistence (./preload.cjs)', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('sends a null token before any login', async () => {
    const exposed = evaluatePreload();
    await exposed.electronAuth.getSession();
    expect(lastCall('auth:get-session')).toEqual({ sessionToken: null });
  });

  it('persists the token on login and sends it afterwards', async () => {
    const exposed = evaluatePreload();
    const result = await exposed.electronAuth.login({ username: 'a', password: 'b' });
    // Never leaks to the renderer…
    expect(result.sessionToken).toBeUndefined();
    // …but survives in sessionStorage for the post-reload boot probe…
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('tok-1');
    await exposed.electronAuth.getSession();
    expect(lastCall('auth:get-session')).toEqual({ sessionToken: 'tok-1' });
  });

  it('restores a stored token at evaluation (the reload path)', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'tok-restored');
    const exposed = evaluatePreload();
    await exposed.electronAuth.getSession();
    expect(lastCall('auth:get-session')).toEqual({ sessionToken: 'tok-restored' });
  });

  it('wipes the token on logout', async () => {
    const exposed = evaluatePreload();
    await exposed.electronAuth.login({ username: 'a', password: 'b' });
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('tok-1');
    await exposed.electronAuth.logout();
    expect(sessionStorage.getItem(TOKEN_KEY)).toBeNull();
    await exposed.electronAuth.getSession();
    expect(lastCall('auth:get-session')).toEqual({ sessionToken: null });
  });
});
