import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { BranchesPage } from './BranchesPage';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { useToastStore } from '@/core/store/toastStore';
import { logAudit } from '@/core/utils/auditLogger';

const queryMock = vi.fn();

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(async () => ({ query: queryMock })),
}));

vi.mock('@/core/utils/auditLogger', () => ({
  logAudit: vi.fn(async () => undefined),
}));

const CID = '11111111-1111-4111-8111-111111111111';
const UID = '22222222-2222-4222-8222-222222222222';

function toastTexts() {
  return useToastStore.getState().toasts.map((t) => t.message);
}

describe('BranchesPage — save/delete result handling and plan limit message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      language: 'ar',
      activeCompany: { id: CID, name: 'الشركة التجريبية' },
    } as never);
    useAuthStore.setState({
      user: { id: UID, username: 'admin', role: 'admin', isActive: true },
      permissions: ['*'],
    } as never);
    useToastStore.getState().clearToasts();
    // Initial SELECT for branches + subsequent reloads return empty list.
    queryMock.mockImplementation(async (sql: string) => {
      if (/^\s*SELECT/i.test(sql)) return { success: true, rows: [] };
      return { success: true, rows: [{ id: 'b-1' }] };
    });
  });

  it('opens a fresh branch form from "newBranch" and shows the branch-limit upgrade toast on plan-limit-reached without false success or audit', async () => {
    render(<BranchesPage />);
    const newBtn = await screen.findByRole('button', { name: /فرع جديد|New Branch/i });
    fireEvent.click(newBtn);

    // Form inputs for a brand-new (empty-name) branch must be visible immediately.
    const nameInput = screen.getByLabelText(/اسم الفرع|Branch Name|الاسم/i);
    fireEvent.change(nameInput, { target: { value: 'الفرع الغربي' } });

    queryMock.mockImplementation(async (sql: string) => {
      if (/^\s*SELECT/i.test(sql)) return { success: true, rows: [] };
      if (/^\s*INSERT/i.test(sql)) return { success: false, errorCode: 'plan-limit-reached', error: 'plan limit reached' };
      return { success: true, rows: [] };
    });

    const saveBtn = screen.getByRole('button', { name: /^(حفظ|Save)$/ });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(toastTexts()).toContain('وصلت إلى الحد الأقصى لعدد الفروع في خطتك الحالية. يمكنك ترقية الخطة من صفحة «الاستضافة والخطة».');
    });
    expect(logAudit).not.toHaveBeenCalled();
    expect(toastTexts().some((m) => m === 'تم إنشاء الفرع بنجاح')).toBe(false);
  });

  it('saves a new branch on success with audit log and success toast', async () => {
    render(<BranchesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /فرع جديد|New Branch/i }));
    fireEvent.change(screen.getByLabelText(/اسم الفرع|Branch Name|الاسم/i), { target: { value: 'الفرع الشرقي' } });
    fireEvent.click(screen.getByRole('button', { name: /^(حفظ|Save)$/ }));

    await waitFor(() => expect(logAudit).toHaveBeenCalledTimes(1));
    expect(toastTexts().some((m) => m && m.includes('تم'))).toBe(true);
  });

  it('does not show a success toast or write audit when delete fails', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (/^\s*SELECT/i.test(sql)) {
        return { success: true, rows: [{ id: 'br-1', name: 'فرع أ', code: 'B1', is_active: true }] };
      }
      if (/^\s*DELETE/i.test(sql)) return { success: false, error: 'read-only' };
      return { success: true, rows: [] };
    });
    render(<BranchesPage />);
    // Click the row delete icon button (title or first matching in actions column).
    await waitFor(() => expect(screen.getAllByRole('button').length).toBeGreaterThan(1));
    const allButtons = screen.getAllByRole('button');
    const rowActionButtons = allButtons.filter((b) => b.closest('td'));
    expect(rowActionButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(rowActionButtons[1]);
    // Confirm dialog
    const confirmBtn = await screen.findByRole('button', { name: /حذف|Delete/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(toastTexts().length).toBe(1));
    expect(logAudit).not.toHaveBeenCalled();
  });
});
