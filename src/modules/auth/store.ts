import { create } from 'zustand';
import { ALL_PERMISSIONS, type User, type Permission, type SessionInfo } from '@/modules/auth/types';
import { AuditLogger } from '@/core/audit';
import { disposeAiSession } from '@/modules/ai/engine/sessionBoundary';

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

const AUTH_USER_KEY = 'auth_user';
const AUTH_ACTIVITY_KEY = 'auth_last_activity';
const AUTH_FINGERPRINT_KEY = 'auth_session_fingerprint';

/**
 * Read and parse the persisted auth payload from localStorage. Returns the
 * user object plus a `wrapped` flag that tells whether the payload is the
 * versioned envelope `{ version, issuedAt, fingerprint, user }` (which
 * carries a tab-bound fingerprint) or a plain serialized user.
 */
function readStoredAuth(): { user: User | null; wrapped: boolean; fingerprint?: string; permissions?: Permission[] } {
  try {
    const raw = localStorage.getItem(AUTH_USER_KEY);
    if (!raw) return { user: null, wrapped: false };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && typeof parsed.version === 'number') {
      const user = (parsed.user ?? null) as User | null;
      const rawPerms = parsed.permissions;
      const permissions = Array.isArray(rawPerms) ? (rawPerms as Permission[]) : undefined;
      return { user, wrapped: true, fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined, permissions };
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
      return { user: parsed as unknown as User, wrapped: false };
    }
    return { user: null, wrapped: false };
  } catch {
    return { user: null, wrapped: false };
  }
}

function persistAuth(user: User, permissions: Permission[] = []): void {
  try {
    const fp = getSessionFingerprint() ?? generateFingerprint();
    setSessionFingerprint(fp);
    const envelope = { version: 2, issuedAt: Date.now(), fingerprint: fp, user, permissions };
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(envelope));
    localStorage.setItem(AUTH_ACTIVITY_KEY, String(Date.now()));
  } catch { /* storage unavailable */ }
}

function generateFingerprint(): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `fp-${rand}`;
}

function clearPersistedAuth(): void {
  try {
    localStorage.removeItem(AUTH_USER_KEY);
    localStorage.removeItem(AUTH_ACTIVITY_KEY);
    sessionStorage.removeItem(AUTH_FINGERPRINT_KEY);
  } catch { /* storage unavailable */ }
}

function setSessionFingerprint(fp: string): void {
  try {
    sessionStorage.setItem(AUTH_FINGERPRINT_KEY, fp);
  } catch { /* storage unavailable */ }
}

function getSessionFingerprint(): string | null {
  try {
    return sessionStorage.getItem(AUTH_FINGERPRINT_KEY);
  } catch {
    return null;
  }
}

// Canonical fallback matrix — MUST stay identical to electron/dbHandler.js
// FALLBACK_PERMISSIONS and pgliteAdapter SYSTEM_ROLES (parity pinned by
// src/test/permissionsParity.test.ts). Manager runs daily ops incl. HR/CRM
// but no settings administration or destructive deletes; accountant owns
// postings incl. stock/purchase posting.
const FALLBACK_PERMISSIONS: Record<string, Permission[]> = {
  manager: [
    'core.view', 'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post',
    'inventory.view', 'inventory.create', 'inventory.edit', 'inventory.post',
    'sales.view', 'sales.create', 'sales.edit', 'sales.post',
    'pos.view', 'pos.create', 'pos.post',
    'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post',
    'manufacturing.view', 'manufacturing.create', 'manufacturing.edit', 'manufacturing.post',
    'hr.view', 'hr.create', 'hr.edit', 'hr.post',
    'crm.view', 'crm.create', 'crm.edit',
    'reports.view', 'reports.export',
    'settings.view',
    'ai.use',
  ],
  accountant: [
    'core.view',
    'accounting.view', 'accounting.create', 'accounting.edit', 'accounting.post',
    'inventory.view', 'inventory.post',
    'sales.view', 'sales.create', 'sales.edit',
    'purchases.view', 'purchases.create', 'purchases.edit', 'purchases.post',
    'manufacturing.view',
    'reports.view', 'reports.export',
    'ai.use',
  ],
  sales_rep: [
    'sales.own', 'sales.create', 'sales.edit',
    'pos.own', 'pos.create', 'pos.post',
    'inventory.own',
    'crm.own', 'crm.create', 'crm.edit',
    'reports.view',
    'ai.use',
  ],
  viewer: [
    'core.view', 'accounting.view', 'inventory.view', 'sales.view',
    'purchases.view', 'manufacturing.view', 'pos.view', 'reports.view',
  ],
};

/**
 * Single source for "which permissions does this role effectively have":
 * super_admin → all; admin → all except core.edit; explicit DB list when
 * present; otherwise the role fallback matrix above. The service-layer
 * context (core/services/context.ts) MUST resolve through this too — it
 * previously read the raw snapshot, so fallback-only users passed UI
 * checks but failed service-layer ones.
 */
export function resolveEffectivePermissions(role: string | undefined, permissions: Permission[]): Permission[] {
  if (role === 'super_admin') return [...ALL_PERMISSIONS];
  if (role === 'admin') return ALL_PERMISSIONS.filter((p) => p !== 'core.edit');
  if (permissions.length > 0) return permissions;
  return FALLBACK_PERMISSIONS[role || ''] ?? [];
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  permissions: Permission[];
  lastActivityAt: number | null;
  // Мульти-юзер: список юзеров этой компании в рамках окна + активный пользователь.
  users: User[];
  activeUserId: string | null;

  setUser: (user: User | null) => void;
  updateStoredUser: (user: User) => void;
  login: (user: User, permissions?: Permission[]) => void;
  logout: (userId?: string) => void;
  switchUser: (userId: string, password?: string) => Promise<{ success: boolean; error?: string }>;
  // Мульти-пользователь (Phase 1/5): список активных сессий штата окна + выход из конкретной сессии.
  listSessions: () => Promise<{ success: boolean; sessions?: SessionInfo[]; error?: string }>;
  revokeSession: (targetToken: string) => Promise<{ success: boolean; revoked?: boolean; error?: string }>;
  refreshSession: () => Promise<{ success: boolean; user?: User | null; permissions?: Permission[]; error?: string }>;
  isRefreshing: boolean;
  refreshUsersList: () => Promise<User[]>;
  setLoading: (loading: boolean) => void;
  setPermissions: (permissions: Permission[]) => void;
  hasPermission: (permission: string) => boolean;
  hasRole: (roles: string[]) => boolean;
  checkSession: () => boolean;
  recordActivity: () => void;
  canAccessOwned: (modulePermission: string) => boolean;
  shouldFilterByOwner: (module: string) => boolean;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  permissions: [],
  lastActivityAt: null,
  users: [],
  activeUserId: null,
  isRefreshing: false,

  setUser: (user) => {
    const previous = get().user;
    if (previous?.id && user?.id && previous.id !== user.id) disposeAiSession();
    set({ user, isAuthenticated: !!user });
  },

  // Profile/self-service updates: refresh in-memory state AND the persisted
  // envelope, otherwise a reload would restore the stale pre-edit user.
  updateStoredUser: (user) => {
    set({ user });
    try {
      const raw = localStorage.getItem(AUTH_USER_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed.version === 'number') {
          localStorage.setItem(AUTH_USER_KEY, JSON.stringify({ ...parsed, user }));
          return;
        }
      }
      persistAuth(user, get().permissions);
    } catch { /* storage unavailable */ }
  },

  login: (user, permissions = []) => {
    const users = get().users.some((u) => u.id === user.id) ? get().users : [...get().users, user];
    set({
      user, isAuthenticated: true, isLoading: false, permissions, lastActivityAt: Date.now(),
      users, activeUserId: user.id,
    });
    persistAuth(user, permissions);
    void AuditLogger.logLogin();
    // Best-effort: refresh the multi-user users list for the Header account dropdown.
    void get().refreshUsersList().catch(() => { /* non-Electron — ignore */ });
  },

  logout: (userId?: string) => {
    const current = get();
    const targetUserId = userId ?? current.user?.id;
    const isSwitchAway = targetUserId && current.activeUserId && targetUserId !== current.activeUserId;
    if (isSwitchAway) {
      // Switch-away logout: just remove that user from the list (session stays valid).
      set({ users: current.users.filter((u) => u.id !== targetUserId) });
      return;
    }
    // Full logout: only for the active user.
    void window.electronAuth?.logout();
    set({
      user: null,
      isAuthenticated: false,
      isLoading: false,
      permissions: [],
      lastActivityAt: null,
      users: [],
      activeUserId: null,
    });
    clearPersistedAuth();
    disposeAiSession();
    if (current.user) {
      void AuditLogger.logLogout();
    }
  },

  switchUser: async (userId, password) => {
    const result = await window.electronAuth?.switchUser?.(userId, password);
    if (result?.success) {
      const user = result.user as User | null;
      const permissions = Array.isArray(result.permissions) ? (result.permissions as Permission[]) : [];
      // setUser handles disposeAiSession() on user change
      get().setUser(user);
      set({ permissions, activeUserId: userId, isAuthenticated: true, isLoading: false, lastActivityAt: Date.now() });
      if (user) {
        const users = get().users.some((u) => u.id === user.id) ? get().users : [...get().users, user];
        set({ users });
        persistAuth(user, permissions);
      }
    }
    return { success: !!result?.success, error: result?.error };
  },

  listSessions: async () => {
    try {
      const res = (await window.electronAuth?.listSessions?.()) as { success?: boolean; sessions?: SessionInfo[]; error?: string } | undefined;
      return {
        success: !!res?.success,
        sessions: Array.isArray(res?.sessions) ? res.sessions : undefined,
        error: res?.error,
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  revokeSession: async (targetToken: string) => {
    try {
      const res = (await window.electronAuth?.revokeSession?.(targetToken)) as { success?: boolean; revoked?: boolean; error?: string } | undefined;
      return { success: !!res?.success, revoked: res?.revoked, error: res?.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // Refresh the live user after a role change / deactivation on this user.
  refreshSession: async () => {
    try {
      set({ isRefreshing: true });
      const res = (await window.electronAuth?.refreshSession?.()) as { success?: boolean; user?: User | null; permissions?: Permission[]; error?: string } | undefined;
      if (res?.success && res.user) {
        const permissions = Array.isArray(res.permissions) ? res.permissions : get().permissions;
        get().setUser(res.user);
        set({ permissions, lastActivityAt: Date.now() });
      }
      return { success: !!res?.success, error: res?.error };
    } catch (e) {
      return { success: false, error: String(e) };
    } finally {
      set({ isRefreshing: false });
    }
  },

  refreshUsersList: async () => {
    try {
      const res = await window.electronAuth?.listUsers?.();
      const users = (res?.data as User[] | undefined) ?? [];
      if (Array.isArray(users) && users.length > 0) set({ users });
      return Array.isArray(users) ? users : get().users;
    } catch {
      return get().users;
    }
  },

  setLoading: (loading) => set({ isLoading: loading }),

  setPermissions: (permissions) => set({ permissions }),

  hasPermission: (permission: string) => {
    const { user, permissions } = get();
    if (!user) return false;
    // Role shortcuts stay permission-string agnostic (any future/new
    // permission is granted to super_admin, and to admin except core.edit);
    // resolveEffectivePermissions covers the list-based roles.
    if (user.role === 'super_admin') return true;
    if (user.role === 'admin') return permission !== 'core.edit';
    return resolveEffectivePermissions(user.role, permissions).includes(permission as Permission);
  },

  hasRole: (roles: string[]) => {
    const { user } = get();
    if (!user) return false;
    return roles.includes(user.role);
  },

  checkSession: () => {
    const { lastActivityAt } = get();
    if (!lastActivityAt) return false;
    if (Date.now() - lastActivityAt > SESSION_TIMEOUT_MS) {
      get().logout();
      return false;
    }
    return true;
  },

  recordActivity: () => {
    const now = Date.now();
    set({ lastActivityAt: now });
    try {
      localStorage.setItem(AUTH_ACTIVITY_KEY, String(now));
    } catch { /* storage unavailable */ }
  },

  canAccessOwned: (modulePermission: string) => {
    return get().hasPermission(modulePermission);
  },

  shouldFilterByOwner: (module: string) => {
    const { user } = get();
    if (!user) return false;
    if (user.role === 'super_admin' || user.role === 'admin') return false;
    const fullPerm = `${module}.view` as Permission;
    const ownPerm = `${module}.own` as Permission;
    if (get().hasPermission(fullPerm)) return false;
    if (get().hasPermission(ownPerm)) return true;
    return false;
  },
}));

export async function initAuth(): Promise<void> {
  const storeApi = useAuthStore.getState();

  const stored = readStoredAuth();
  const persistedUser = stored.user;

  if (!persistedUser) {
    clearPersistedAuth();
    disposeAiSession();
    storeApi.setLoading(false);
    return;
  }

  // ── Session expiry ──────────────────────────────────────────────────
  // The timestamp is persisted by login()/recordActivity(). A fresh login
  // always has it; only a crashed/reset browser can present a payload
  // without one, which we treat as a fresh (non-expired) session.
  try {
    const rawActivity = localStorage.getItem(AUTH_ACTIVITY_KEY);
    if (rawActivity !== null) {
      const lastActivity = Number(rawActivity);
      if (!Number.isFinite(lastActivity) || Date.now() - lastActivity > SESSION_TIMEOUT_MS) {
        clearPersistedAuth();
        storeApi.setLoading(false);
        return;
      }
    }
  } catch { /* storage unavailable */ }

  // ── Session fingerprint (anti session-fixation) ─────────────────────
  // The renderer binds a session fingerprint in sessionStorage at login
  // time. A persisted payload that claims a wrapped version-1 envelope but
  // has no matching fingerprint (e.g. planted by another origin/tab) is
  // rejected and wiped.
  if (stored.wrapped) {
    const tabFingerprint = getSessionFingerprint();
    if (!tabFingerprint || tabFingerprint !== stored.fingerprint) {
      clearPersistedAuth();
      storeApi.setLoading(false);
      return;
    }
  }

  // ── Stale-user guard ────────────────────────────────────────────────
  // The user row may have been deleted (or the DB reset) since the session
  // was persisted. Verify the user still exists before restoring.
  try {
    const { getDbAdapter } = await import('@/core/database/adapters');
    const adapter = await getDbAdapter();
    const check = await adapter.query(
      'SELECT 1 FROM users WHERE id = $1::uuid AND company_id = $2::uuid AND is_active = true LIMIT 1',
      [persistedUser.id, persistedUser.companyId],
    );
    const exists = !!(check && check.success && check.rows && (check.rows as unknown[]).length > 0);
    if (!exists) {
      clearPersistedAuth();
      storeApi.setLoading(false);
      return;
    }
  } catch {
    // DB unavailable — do not lock the user out of a valid local session.
  }

  try {
    // Restore activity timestamp (persisted alongside the user envelope).
    let lastActivityAt: number | null = null;
    try {
      const rawActivity = localStorage.getItem(AUTH_ACTIVITY_KEY);
      if (rawActivity !== null) {
        const parsed = Number(rawActivity);
        if (Number.isFinite(parsed)) lastActivityAt = parsed;
      }
    } catch { /* storage unavailable */ }

    // Restore permissions. In Electron the trusted server session is the
    // source of truth — re-fetch it to pick up the freshest permissions
    // (including any role/permission changes made in another window). In
    // PGlite/web, fall back to the permissions snapshot persisted at login.
    let permissions: Permission[] = stored.permissions ?? [];
    try {
      const session = await window.electronAuth?.getSession();
      if (session && session.success && Array.isArray(session.permissions)) {
        permissions = session.permissions as Permission[];
      }
    } catch { /* non-Electron or unavailable — keep persisted snapshot */ }

    useAuthStore.setState({
      user: persistedUser,
      isAuthenticated: true,
      isLoading: false,
      permissions,
      lastActivityAt: lastActivityAt ?? Date.now(),
      activeUserId: persistedUser.id,
    });
    // Best-effort multi-user list refresh (Header account dropdown).
    useAuthStore.getState().refreshUsersList().catch(() => { /* non-Electron — ignore */ });
  } catch {
    clearPersistedAuth();
    disposeAiSession();
  }

  storeApi.setLoading(false);
}
