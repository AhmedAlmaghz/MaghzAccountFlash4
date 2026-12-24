import { test, expect, type Page } from '@playwright/test';

/**
 * Managed-hosting E2E.
 *
 * The dev server runs `e2e/vite-e2e-managed-plugin.ts`, which answers
 * `/api/runtime-config`, `/api/db`, `/api/auth/handoff`, `/api/ai/*` and
 * `/api/jev-systemone` only when the request carries the `x-e2e-managed`
 * header. Each describe block selects one tenant scenario through
 * `extraHTTPHeaders`, so all other specs keep the self-hosted path.
 *
 * Scenarios: active | trialing | past_due | suspended | provisioning |
 *            archived | unavailable
 */

const ADMIN = { username: 'admin', password: 'admin1234' };
// Must match playwright.config.ts webServer URL — the cookie is origin-scoped.
const BASE_URL = 'http://127.0.0.1:5173';

async function loginManaged(page: Page): Promise<void> {
  await page.goto('/login');
  await page.waitForSelector('input[required]', { timeout: 30_000 });
  const inputs = page.locator('input[required]');
  await inputs.nth(0).fill(ADMIN.username);
  await inputs.nth(1).fill(ADMIN.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 30_000 });
  await expect(page.locator('text=لوحة التحكم').first()).toBeVisible({ timeout: 20_000 });
}

test.describe('managed — provisioning', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'provisioning' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'provisioning', url: BASE_URL }]);
  });

  test('shows the provisioning screen with live step progress and never the onboarding wizard', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'جارٍ تجهيز مساحتك' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('جارٍ التحقق من حالة التجهيز...')).toBeVisible();
    await expect(page.getByText('إنشاء قاعدة البيانات')).toBeVisible();
    await expect(page.getByText('تهيئة الجداول والبيانات الأساسية')).toBeVisible();
    await expect(page.getByText(/1 \/ 3/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'إعادة المحاولة' })).toBeVisible();
    await expect(page.locator('input[required]')).toHaveCount(0);
    // Runtime-config never exposes the (unassigned) database URL.
    const cfg = await page.evaluate(() => fetch('/api/runtime-config').then((r) => r.json()));
    expect('dbUrl' in cfg).toBe(false);
  });
});

test.describe('managed — archived', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'archived' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'archived', url: BASE_URL }]);
  });

  test('shows the archived screen', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'تمت أرشفة المساحة' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('input[required]')).toHaveCount(0);
  });
});

test.describe('managed — platform unavailable', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'unavailable' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'unavailable', url: BASE_URL }]);
  });

  test('fails closed with a retry screen instead of the BYOD wizard', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'تعذّر تحميل إعدادات التشغيل' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'إعادة المحاولة' })).toBeVisible();
    await expect(page.locator('input[required]')).toHaveCount(0);
  });
});

test.describe('managed — active tenant', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'active' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'active', url: BASE_URL }]);
  });

  test('admin signs in through the managed relay and lands on the dashboard', async ({ page }) => {
    await loginManaged(page);
    const sidebar = page.locator('aside');
    // Settings children are collapsed until the section is expanded.
    await sidebar.getByRole('link', { name: /الإعدادات/ }).getByRole('button').click();
    // Hosting entry is visible; the BYOD database settings entry is hidden.
    await expect(sidebar.getByText('الاستضافة والخطة')).toBeVisible();
    await expect(sidebar.getByText('قاعدة البيانات')).toHaveCount(0);
  });

  test('hosting page shows plan, AI credits and usage limits', async ({ page }) => {
    await loginManaged(page);
    await page.goto('/settings/hosting');
    await expect(page.getByRole('heading', { name: 'الاستضافة والخطة' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('الخطة الحالية')).toBeVisible();
    await expect(page.getByText('Pro').first()).toBeVisible();
    await expect(page.getByText('نشط').first()).toBeVisible();
    // 10 allowance - 1.25 used = 8.75 remaining
    await expect(page.getByText('$8.75').first()).toBeVisible();
    await expect(page.getByText('رصيد الذكاء الاصطناعي').first()).toBeVisible();
  });

  test('database settings route redirects to the hosting page', async ({ page }) => {
    await loginManaged(page);
    await page.goto('/settings/database');
    await expect(page).toHaveURL(/\/settings\/hosting/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'الاستضافة والخطة' })).toBeVisible({ timeout: 20_000 });
  });

  test('background jobs card submits a job and tracks it to completion', async ({ page }) => {
    await loginManaged(page);
    await page.goto('/settings/hosting');
    await expect(page.getByText('المهام الخلفية').first()).toBeVisible({ timeout: 20_000 });
    // Plan usage card shows the sandbox minutes allowance (30 on the Pro stub).
    await expect(page.getByText('دقائق المهام الخلفية')).toBeVisible();
    await expect(page.getByText('≤ 30')).toBeVisible();

    await page.getByRole('combobox').first().selectOption('report-export');
    await page.getByLabel('المدة المتوقعة (دقائق)').fill('2');
    await page.getByRole('button', { name: /تشغيل المهمة/ }).click();

    const row = page.getByTestId('managed-job-row').first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(row.getByText('تصدير تقرير')).toBeVisible();
    // The in-memory worker drains the queue: queued → running → completed.
    await expect(row.getByText('مكتملة')).toBeVisible({ timeout: 20_000 });
    await expect(row.getByText(/"simulated":true/)).toBeVisible();
  });

  test('AI settings is the managed plan view — no key inputs, gateway and JEV testable', async ({ page }) => {
    await loginManaged(page);
    await page.goto('/settings/ai');
    await expect(page.getByRole('heading', { name: 'الذكاء الاصطناعي', exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('رصيد الذكاء الاصطناعي').first()).toBeVisible();
    await expect(page.getByText('$8.75').first()).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);

    await page.getByRole('button', { name: 'اختبار البوابة' }).click();
    await expect(page.getByText('البوابة تستجيب والنماذج متاحة')).toBeVisible({ timeout: 15_000 });

    // JEV is platform-managed: status card only, no API key field.
    await expect(page.getByText('مساعد JEV (TypeSafe)')).toBeVisible();
    await page.getByRole('button', { name: 'اختبار JEV' }).click();
    await expect(page.getByText(/JEV يعمل/)).toBeVisible({ timeout: 15_000 });
  });

  test('handoff token signs the user in and is stripped from the URL', async ({ page }) => {
    await page.goto('/?handoff=e2e:admin@demo.ye');
    await expect(page.locator('text=لوحة التحكم').first()).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL((url) => !url.searchParams.has('handoff'));
    await expect(page.locator('aside')).toBeVisible();
  });

  test('an invalid handoff token does not sign the user in', async ({ page }) => {
    await page.goto('/?handoff=not-a-valid-token');
    await expect(page).toHaveURL(/\/login/, { timeout: 20_000 });
    await expect(page.locator('input[required]').first()).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL((url) => !url.searchParams.has('handoff'));
  });
});

test.describe('managed — suspended tenant', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'suspended' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'suspended', url: BASE_URL }]);
  });

  test('shows the read-only banner after sign-in', async ({ page }) => {
    await loginManaged(page);
    await expect(page.getByText('الاشتراك موقوف — الوصول للقراءة فقط والكتابة معطّلة')).toBeVisible({ timeout: 15_000 });
  });
});

test.describe('managed — trialing tenant', () => {
  test.use({ extraHTTPHeaders: { 'x-e2e-managed': 'trialing' } });
  test.beforeEach(async ({ context }) => {
    await context.addCookies([{ name: 'e2e_managed', value: 'trialing', url: BASE_URL }]);
  });

  test('shows the trial banner with interpolated days left', async ({ page }) => {
    await loginManaged(page);
    // Must interpolate {{days}} — the raw placeholder must never leak.
    await expect(page.getByText(/تجربة مجانية — متبقٍ \d+ يوم/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/\{\{days\}\}/)).toHaveCount(0);
  });
});
