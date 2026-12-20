import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import '@/index.css';
import { BackupPage } from '@/modules/core/components/BackupPage';
import { ToastContainer } from '@/core/ui/components/Toast';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { encodeBackup } from '@/core/backup/backupEngine';

declare global {
  interface Window {
    __calls?: unknown[];
    __backupText?: string;
    electronDB?: Record<string, unknown>;
  }
}

window.__calls = [];
window.electronDB = {
  backupCompany: async () => ({
    success: true,
    tables: { companies: [{ id: 'c1', name: 'Test Co' }] },
    warnings: [],
  }),
  restoreCompany: async (payload: unknown) => {
    window.__calls!.push(payload);
    return { success: true, restored: 12, warnings: [] };
  },
};

useAppStore.setState({
  activeCompany: { id: 'c1', name: 'Test Co', currency: 'YER' },
  language: 'ar',
});
useAuthStore.getState().login({
  id: 'u1',
  username: 'admin',
  email: 'a@b.com',
  role: 'admin',
  isActive: true,
} as never);

const tables = {
  companies: [{ id: 'c1', name: 'Test Co', currency: 'YER' }],
  customers: [{ id: 'cust1', company_id: 'c1', name: 'Customer 1' }],
};

void encodeBackup(tables as never, {
  companyId: 'c1',
  companyName: 'Test Co',
  password: new URLSearchParams(location.search).get('pwd') || undefined,
}).then((text) => {
  window.__backupText = text;
});

window.showOpenFilePicker = async () =>
  [
    {
      getFile: async () => ({
        name: 'repro.mab',
        text: async () => window.__backupText ?? '',
      }),
    },
  ] as unknown as FileSystemFileHandle[];

createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <BackupPage />
    <ToastContainer />
  </BrowserRouter>,
);
