import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ManagedJobsCard, JOBS_STORAGE_KEY } from './ManagedJobsCard';
import { useAppStore } from '@/core/store';
import { useToastStore } from '@/core/store/toastStore';
import type { JobStatusResult, SubmitJobResult } from '@/core/runtime/jobsClient';

const h = vi.hoisted(() => ({
  state: {
    managed: true,
    features: { sandboxJobs: true } as Record<string, boolean>,
    limits: { sandboxMinutes: 30 } as Record<string, number>,
  },
}));

vi.mock('@/core/runtime/appMode', () => ({
  isManaged: vi.fn(() => h.state.managed),
  getRuntimeContext: vi.fn(() => ({
    mode: 'managed',
    features: h.state.features,
    limits: h.state.limits,
  })),
}));

const submitMock = vi.fn<(input: unknown) => Promise<SubmitJobResult>>();
const statusMock = vi.fn<(id: string) => Promise<JobStatusResult>>();

vi.mock('@/core/runtime/jobsClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/runtime/jobsClient')>();
  return {
    ...actual,
    submitJob: (input: unknown) => submitMock(input),
    getJobStatus: (id: string) => statusMock(id),
  };
});

function renderCard(pollMs = 25) {
  return render(<ManagedJobsCard pollMs={pollMs} />);
}

describe('ManagedJobsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAppStore.setState({ language: 'ar' });
    useToastStore.getState().clearToasts();
    h.state.managed = true;
    h.state.features = { sandboxJobs: true };
    h.state.limits = { sandboxMinutes: 30 };
    submitMock.mockResolvedValue({ success: true, jobId: 'job_1', status: 'queued' });
    statusMock.mockResolvedValue({ success: true, job: { id: 'job_1', status: 'queued' } });
  });

  it('is hidden when not managed or the plan has no sandbox jobs', () => {
    h.state.managed = false;
    const { container } = renderCard();
    expect(container.textContent).toBe('');

    h.state.managed = true;
    h.state.features = {};
    const second = renderCard();
    expect(second.container.textContent).toBe('');
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('renders the empty state and the plan estimate note', () => {
    renderCard();
    expect(screen.getByText('المهام الخلفية')).toBeTruthy();
    expect(screen.getByText(/الحد الأقصى لخطتك: 30 دقيقة/)).toBeTruthy();
    expect(screen.getByText(/لا توجد مهام بعد/)).toBeTruthy();
  });

  it('submits the chosen job kind and estimated minutes', async () => {
    renderCard();
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'excel-import' } });
    fireEvent.change(screen.getByLabelText('المدة المتوقعة (دقائق)'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));

    await waitFor(() => expect(submitMock).toHaveBeenCalledWith({ kind: 'excel-import', payload: undefined, estMinutes: 5 }));
    const row = await screen.findByTestId('managed-job-row');
    expect(row.textContent).toContain('job_1');
    expect(row.textContent).toContain('استيراد Excel');
    expect(useToastStore.getState().toasts.some((x) => x.type === 'success')).toBe(true);
  });

  it('passes a parsed JSON payload and rejects invalid JSON without calling the server', async () => {
    renderCard();
    const payload = screen.getByLabelText('بيانات إضافية (JSON اختياري)');

    fireEvent.change(payload, { target: { value: '{"batchId":"b7"}' } });
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    await waitFor(() => expect(submitMock).toHaveBeenCalledWith({ kind: 'ai-batch', payload: { batchId: 'b7' }, estMinutes: 1 }));

    submitMock.mockClear();
    fireEvent.change(payload, { target: { value: '[1,2]' } });
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    await waitFor(() => expect(useToastStore.getState().toasts.some((x) => x.message.includes('JSON'))).toBe(true));
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range estimate before calling the server', async () => {
    renderCard();
    fireEvent.change(screen.getByLabelText('المدة المتوقعة (دقائق)'), { target: { value: '999' } });
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    await waitFor(() => expect(useToastStore.getState().toasts.some((x) => x.type === 'error')).toBe(true));
    expect(submitMock).not.toHaveBeenCalled();
  });

  it('surfaces a refused submit from the server', async () => {
    submitMock.mockResolvedValue({ success: false, code: 'plan-limit-reached', error: 'sandbox minutes exceeded' });
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('sandbox minutes exceeded'));
    expect(screen.getByText(/لا توجد مهام بعد/)).toBeTruthy();
  });

  it('polls an active job until it completes and shows the result', async () => {
    const snapshots: JobStatusResult[] = [
      { success: true, job: { id: 'job_1', status: 'running' } },
      { success: true, job: { id: 'job_1', status: 'completed', result: { rows: 12 } } },
    ];
    let call = 0;
    statusMock.mockImplementation(async () => snapshots[Math.min(call++, snapshots.length - 1)]);

    renderCard(10);
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));

    expect(await screen.findByText('مكتملة')).toBeTruthy();
    expect(screen.getByText(/"rows":12/)).toBeTruthy();
    // Polling stops once the job is terminal.
    const calls = statusMock.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(statusMock.mock.calls.length).toBe(calls);
  });

  it('shows the failure message and keeps the status badge', async () => {
    statusMock.mockResolvedValue({
      success: true,
      job: { id: 'job_1', status: 'failed', error: 'excel parse error at row 42' },
    });
    renderCard(10);
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    expect(await screen.findByText(/excel parse error at row 42/)).toBeTruthy();
    expect(screen.getByText('فاشلة')).toBeTruthy();
  });

  it('restores tracked jobs after a reload and can remove or clear finished ones', async () => {
    localStorage.setItem(
      JOBS_STORAGE_KEY,
      JSON.stringify([
        { id: 'job_a', kind: 'report-export', submittedAt: 1700000000000, status: 'completed', job: { id: 'job_a', status: 'completed', result: { ok: true } } },
        { id: 'job_b', kind: 'ai-batch', submittedAt: 1700000001000, status: 'running' },
      ]),
    );
    statusMock.mockImplementation(async (id) => ({
      success: true,
      job: { id, status: id === 'job_a' ? 'completed' : 'running' },
    }));

    renderCard(1000);
    expect(screen.getByText('job_a')).toBeTruthy();
    expect(screen.getByText('job_b')).toBeTruthy();
    expect(screen.getByText(/"ok":true/)).toBeTruthy();

    // Remove the second (still running) job, then refresh the remaining one.
    fireEvent.click(screen.getAllByRole('button', { name: 'إزالة من القائمة' })[1]);
    await waitFor(() => expect(screen.queryByText('job_b')).toBeNull());
    expect(screen.getByText('job_a')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /تحديث الحالات/ }));
    await waitFor(() => expect(statusMock).toHaveBeenCalledWith('job_a'));

    // Clear finished removes the completed job and restores the empty state.
    fireEvent.click(screen.getByRole('button', { name: /إزالة المنتهية/ }));
    await waitFor(() => expect(screen.queryByText('job_a')).toBeNull());
    expect(screen.getByText(/لا توجد مهام بعد/)).toBeTruthy();
  });

  it('marks a job as failed when the server no longer knows it', async () => {
    submitMock.mockResolvedValue({ success: true, jobId: 'job_gone', status: 'queued' });
    statusMock.mockResolvedValue({ success: false, code: 'unknown-job', error: 'not found' });
    renderCard(1000);
    fireEvent.click(screen.getByRole('button', { name: /تشغيل المهمة/ }));
    expect(await screen.findByText('فاشلة')).toBeTruthy();
    expect(screen.getByText(/not found/)).toBeTruthy();
  });
});
