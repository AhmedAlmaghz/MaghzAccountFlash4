import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { BackupPage } from './BackupPage';
import { encodeBackup } from '@/core/backup/backupEngine';
import { useToastStore } from '@/core/store/toastStore';

vi.mock('@/core/i18n/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      if (!params) return key;
      return `${key} ${JSON.stringify(params)}`;
    },
    language: 'ar',
  }),
}));

import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import type { User } from '@/modules/auth/types';

// Restore I/O is the only thing stubbed: the dialog wiring, the backup
// envelope (encode/decode/checksum) and the store derivation stay real.
const restoreMocks = vi.hoisted(() => ({
  pickBackupText: vi.fn(),
  applyRestore: vi.fn(),
}));

vi.mock('@/core/backup/backupService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/backup/backupService')>();
  return {
    ...actual,
    pickBackupText: restoreMocks.pickBackupText,
    applyRestore: restoreMocks.applyRestore,
  };
});

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({
  // The adapter module also exports isElectronPg (transport selection).
  // These tests drive the adapter fallback, so it answers false.
  isElectronPg: vi.fn(() => false),
    query: vi.fn(async () => ({ success: true, rows: [] })),
    transaction: vi.fn(async () => ({ success: true })),
  })),
  isElectronPg: vi.fn(() => false),
}));

const admin: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };

function renderPage() {
  return render(
    <BrowserRouter>
      <BackupPage />
    </BrowserRouter>,
  );
}

/** Opens the restore confirmation the same way a user does: pick → verify → confirm. */
async function openRestoreConfirm() {
  fireEvent.click(screen.getByRole('button', { name: /settings\.backup\.sourceFile/ }));
  await screen.findByText('settings.backup.verifyOk');
  fireEvent.click(screen.getByRole('button', { name: 'settings.backup.restore' }));
  const dialog = await screen.findByRole('dialog');
  return { dialog, confirm: within(dialog).getByRole('button', { name: 'settings.backup.restore' }) };
}

async function backupTextFor(companyId: string): Promise<string> {
  return encodeBackup(
    { companies: [{ id: companyId, name: 'Test Company', currency: 'YER' }] },
    { companyId, companyName: 'Test Company' },
  );
}

describe('BackupPage', () => {
  beforeEach(() => {
    localStorage.clear();
    restoreMocks.pickBackupText.mockReset();
    restoreMocks.applyRestore.mockReset();
    useToastStore.getState().clearToasts();
    useAuthStore.getState().logout();
    useAuthStore.getState().login(admin);
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'Test Company', currency: 'YER' },
    });
  });

  it('renders status, create, restore, auto, drive and history sections', () => {
    renderPage();
    expect(screen.getByText('settings.backup.lastBackup')).toBeInTheDocument();
    expect(screen.getByText('settings.backup.createTitle')).toBeInTheDocument();
    expect(screen.getByText('settings.backup.restoreTitle')).toBeInTheDocument();
    expect(screen.getByText('settings.backup.autoTitle')).toBeInTheDocument();
    expect(screen.getByText('settings.backup.driveTitle')).toBeInTheDocument();
    expect(screen.getByText('settings.backup.recentTitle')).toBeInTheDocument();
  });

  it('switches destination to Drive and reveals encryption fields on demand', () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /settings\.backup\.destDrive/ }));
    expect(screen.getByRole('button', { name: /settings\.backup\.destDrive/ })).toHaveAttribute('aria-pressed', 'true');

    expect(screen.queryByLabelText('settings.backup.password')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('settings.backup.encrypt'));
    expect(screen.getByLabelText('settings.backup.password')).toBeInTheDocument();
    expect(screen.getByLabelText('settings.backup.confirmPassword')).toBeInTheDocument();
  });

  it('shows an empty-history message when nothing is recorded', () => {
    renderPage();
    expect(screen.getByText('settings.backup.historyEmpty')).toBeInTheDocument();
  });

  it('runs the restore on approve and closes the dialog', async () => {
    restoreMocks.pickBackupText.mockResolvedValue({ name: 'backup.mab', text: await backupTextFor('c1') });
    restoreMocks.applyRestore.mockResolvedValue({ restored: 1, warnings: [] });
    renderPage();

    const { dialog, confirm } = await openRestoreConfirm();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(restoreMocks.applyRestore).toHaveBeenCalledWith(
        'c1',
        expect.any(Object),
        { remapCompanyId: undefined },
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(dialog).toBeTruthy();
    expect(useToastStore.getState().toasts.some((toast) => toast.type === 'success')).toBe(true);
  });

  // Regression: on desktop PostgreSQL activeCompany stays null right after a
  // fresh login (the boot company RPC runs before authentication). The
  // confirm handler then hit `if (!restoreText || !companyId) return;` and
  // returned silently — dialog stayed open, no restore, no message.
  it('restores with the session companyId when activeCompany is not hydrated yet', async () => {
    useAppStore.setState({ activeCompany: null });
    useAuthStore.getState().logout();
    useAuthStore.getState().login({ ...admin, companyId: 'c1' });
    restoreMocks.pickBackupText.mockResolvedValue({ name: 'backup.mab', text: await backupTextFor('c1') });
    restoreMocks.applyRestore.mockResolvedValue({ restored: 1, warnings: [] });
    renderPage();

    const { confirm } = await openRestoreConfirm();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(restoreMocks.applyRestore).toHaveBeenCalledWith(
        'c1',
        expect.any(Object),
        { remapCompanyId: undefined },
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('explains the failure instead of doing nothing when no company is available', async () => {
    useAppStore.setState({ activeCompany: null });
    useAuthStore.getState().logout();
    useAuthStore.getState().login({ ...admin });
    restoreMocks.pickBackupText.mockResolvedValue({ name: 'backup.mab', text: await backupTextFor('c1') });
    renderPage();

    const { confirm } = await openRestoreConfirm();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(
        useToastStore.getState().toasts.some((toast) => toast.message === 'settings.backup.noCompany'),
      ).toBe(true),
    );
    expect(restoreMocks.applyRestore).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});
