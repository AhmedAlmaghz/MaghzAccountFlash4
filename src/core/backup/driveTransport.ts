/**
 * Unified Google Drive transport for backups.
 *
 * Two real transports behind one interface:
 *  - Electron: main-process PKCE loopback OAuth. Tokens live in the OS
 *    keychain vault and renew silently forever — scheduled backups just
 *    work. The renderer only ever sees { connected, email }.
 *  - Web: GIS token client in the renderer. Access tokens are memory-only;
 *    `ensureConnected()` tries a silent renewal (prompt='') and reports
 *    false when the browser profile no longer grants it.
 *
 * `configured` means "a Google client id is available" (build env wins,
 * then the per-company BYO setting) — the connect button is enabled from
 * it, and when false the UI shows the one-time admin setup instead.
 */
import { DriveClient, type DriveFile } from './googleDrive';

export type { DriveFile };

export interface DriveStatus {
  connected: boolean;
  email: string | null;
  configured: boolean;
}

export interface DriveTransport {
  kind: 'electron' | 'web';
  status(): Promise<DriveStatus>;
  connect(): Promise<DriveStatus>;
  disconnect(): Promise<void>;
  ensureConnected(): Promise<boolean>;
  listBackups(): Promise<DriveFile[]>;
  uploadBackup(name: string, content: string): Promise<{ id: string }>;
  downloadBackup(fileId: string): Promise<string>;
  deleteBackup(fileId: string): Promise<void>;
}

interface ElectronDriveBridge {
  status: (payload?: { clientId?: string }) => Promise<{ success: boolean; connected?: boolean; email?: string | null; configured?: boolean; error?: string }>;
  connect: (payload?: { clientId?: string }) => Promise<{ success: boolean; connected?: boolean; email?: string | null; configured?: boolean; error?: string }>;
  disconnect: () => Promise<{ success: boolean; error?: string }>;
  listBackups: () => Promise<{ success: boolean; files?: DriveFile[]; error?: string }>;
  uploadBackup: (payload: { name: string; content: string }) => Promise<{ success: boolean; id?: string; error?: string }>;
  downloadBackup: (payload: { id: string }) => Promise<{ success: boolean; text?: string; error?: string }>;
  deleteBackup: (payload: { id: string }) => Promise<{ success: boolean; error?: string }>;
}

/** Build-time vendor client id (Electron reads its own env in main). */
export function envGoogleClientId(): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return (env?.VITE_GOOGLE_DRIVE_CLIENT_ID || '').trim();
  } catch {
    return '';
  }
}

export function electronDriveBridge(): ElectronDriveBridge | null {
  if (typeof window === 'undefined') return null;
  const db = (window as unknown as { electronDB?: { googleDrive?: ElectronDriveBridge } }).electronDB;
  return db?.googleDrive ?? null;
}

function unwrap<R, T extends { success: boolean; error?: string }>(
  res: T | null | undefined,
  pick: (r: T) => R,
): R {
  if (!res?.success) throw new Error(res?.error || 'Google Drive request failed');
  return pick(res);
}

class ElectronDriveTransport implements DriveTransport {
  readonly kind = 'electron' as const;
  private readonly bridge: ElectronDriveBridge;
  private readonly clientId: string;
  constructor(bridge: ElectronDriveBridge, clientId: string) {
    this.bridge = bridge;
    this.clientId = clientId;
  }

  async status(): Promise<DriveStatus> {
    const res = await this.bridge.status({ clientId: this.clientId || undefined });
    return unwrap(res, (r) => ({
      connected: !!r.connected,
      email: r.email ?? null,
      configured: !!r.configured,
    }));
  }

  async connect(): Promise<DriveStatus> {
    const res = await this.bridge.connect({ clientId: this.clientId || undefined });
    return unwrap(res, (r) => ({
      connected: !!r.connected,
      email: r.email ?? null,
      configured: !!r.configured,
    }));
  }

  async disconnect(): Promise<void> {
    unwrap(await this.bridge.disconnect(), () => undefined);
  }

  async ensureConnected(): Promise<boolean> {
    try {
      return (await this.status()).connected;
    } catch {
      return false;
    }
  }

  async listBackups(): Promise<DriveFile[]> {
    return unwrap(await this.bridge.listBackups(), (r) => r.files ?? []);
  }

  async uploadBackup(name: string, content: string): Promise<{ id: string }> {
    return unwrap(await this.bridge.uploadBackup({ name, content }), (r) => ({ id: String(r.id || '') }));
  }

  async downloadBackup(fileId: string): Promise<string> {
    return unwrap(await this.bridge.downloadBackup({ id: fileId }), (r) => String(r.text ?? ''));
  }

  async deleteBackup(fileId: string): Promise<void> {
    unwrap(await this.bridge.deleteBackup({ id: fileId }), () => undefined);
  }
}

class WebDriveTransport implements DriveTransport {
  readonly kind = 'web' as const;
  private readonly client: DriveClient;
  private readonly configured: boolean;
  constructor(client: DriveClient, configured: boolean) {
    this.client = client;
    this.configured = configured;
  }

  async status(): Promise<DriveStatus> {
    return {
      connected: this.client.connected,
      email: this.client.accountEmail,
      configured: this.configured,
    };
  }

  async connect(): Promise<DriveStatus> {
    await this.client.connect();
    return this.status();
  }

  async disconnect(): Promise<void> {
    this.client.disconnect();
  }

  async ensureConnected(): Promise<boolean> {
    return this.client.ensureConnected();
  }

  async listBackups(): Promise<DriveFile[]> {
    return this.client.listBackups();
  }

  async uploadBackup(name: string, content: string): Promise<{ id: string }> {
    return this.client.uploadBackup(name, content);
  }

  async downloadBackup(fileId: string): Promise<string> {
    return this.client.downloadBackup(fileId);
  }

  async deleteBackup(fileId: string): Promise<void> {
    return this.client.deleteBackup(fileId);
  }
}

/**
 * Pick the transport for this runtime. `clientId` is the BYO setting value;
 * the build-time env id is folded in here so callers pass one string.
 * On Electron the bridge exists even without a client id (main resolves
 * its own env/vault), so status() can still report `configured`.
 */
export function createDriveTransport(clientId: string): DriveTransport {
  const resolved = (clientId || '').trim() || envGoogleClientId();
  const bridge = electronDriveBridge();
  if (bridge) return new ElectronDriveTransport(bridge, resolved);
  return new WebDriveTransport(new DriveClient(resolved), !!resolved);
}
