import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ManagedProvisioningScreen } from './ManagedScreens';
import { useAppStore } from '@/core/store';

const ctxMock = vi.fn();

vi.mock('@/core/runtime/appMode', () => ({
  getRuntimeContext: () => ctxMock(),
  isManaged: () => true,
}));

function provisioningCtx(provisioning: Record<string, unknown> | null, supportUrl?: string) {
  return {
    mode: 'managed',
    tenant: { id: 'ten_1', status: 'provisioning' },
    features: {},
    limits: {},
    provisioning,
    branding: supportUrl ? { supportUrl } : {},
    platform: {},
  };
}

describe('ManagedProvisioningScreen — live step progress', () => {
  beforeEach(() => {
    useAppStore.setState({ language: 'ar' });
    ctxMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders planned steps with localized labels, current and completed states, and progress ratio', () => {
    ctxMock.mockReturnValue(provisioningCtx({
      state: 'running',
      currentStep: 'migrate',
      completedSteps: ['neon-database'],
      failedStep: null,
      plannedSteps: ['neon-database', 'migrate', 'activate'],
      startedAt: 1,
      finishedAt: null,
    }));
    render(<ManagedProvisioningScreen onRetry={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'جارٍ تجهيز مساحتك' })).toBeTruthy();
    expect(screen.getByText('إنشاء قاعدة البيانات')).toBeTruthy();
    expect(screen.getByText('تهيئة الجداول والبيانات الأساسية')).toBeTruthy();
    expect(screen.getByText('تفعيل مساحة العمل')).toBeTruthy();
    expect(screen.getByText(/1 \/ 3 \(33%\)/)).toBeTruthy();
    expect(screen.getByText(/جارٍ التحقق من حالة التجهيز/)).toBeTruthy();
  });

  it('falls back gracefully to the spinner state when no provisioning steps exist', () => {
    ctxMock.mockReturnValue(provisioningCtx(null));
    const onRetry = vi.fn();
    render(<ManagedProvisioningScreen onRetry={onRetry} />);

    expect(screen.getByRole('heading', { name: 'جارٍ تجهيز مساحتك' })).toBeTruthy();
    expect(screen.queryByText(/تقدّم التجهيز/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows failed status and contact support link when provisioning failed', () => {
    ctxMock.mockReturnValue(provisioningCtx({
      state: 'failed',
      currentStep: null,
      completedSteps: ['neon-database'],
      failedStep: 'migrate',
      plannedSteps: ['neon-database', 'migrate', 'activate'],
      startedAt: 1,
      finishedAt: 2,
    }, 'https://console.maghz.app/support'));
    render(<ManagedProvisioningScreen onRetry={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'تعذّر إكمال التجهيز تلقائياً' })).toBeTruthy();
    expect(screen.queryByText(/جارٍ التحقق من حالة التجهيز/)).toBeNull();
    const link = screen.getByRole('link', { name: /التواصل مع الدعم/ });
    expect(link.getAttribute('href')).toBe('https://console.maghz.app/support');
  });

  it('uses English labels and fallback defaults when language is English', () => {
    useAppStore.setState({ language: 'en' });
    ctxMock.mockReturnValue(provisioningCtx({
      state: 'running',
      currentStep: 'deploy',
      completedSteps: ['neon-database', 'migrate'],
      failedStep: null,
      plannedSteps: ['neon-database', 'migrate', 'deploy'],
      startedAt: 1,
      finishedAt: null,
    }));
    render(<ManagedProvisioningScreen />);

    expect(screen.getByText('Create database')).toBeTruthy();
    expect(screen.getByText('Deploy application')).toBeTruthy();
    expect(screen.getByText(/2 \/ 3 \(67%\)/)).toBeTruthy();
  });

  it('shows the failed state when tenant status is failed even without a progress snapshot', () => {
    ctxMock.mockReturnValue({
      ...provisioningCtx(null, 'https://console.maghz.app/support'),
      tenant: { id: 'ten_1', status: 'failed' },
    });
    render(<ManagedProvisioningScreen onRetry={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'تعذّر إكمال التجهيز تلقائياً' })).toBeTruthy();
    expect(screen.queryByText(/جارٍ التحقق من حالة التجهيز/)).toBeNull();
    expect(screen.getByRole('link', { name: /التواصل مع الدعم/ })).toBeTruthy();
  });
});
