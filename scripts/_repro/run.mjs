import { chromium } from 'playwright';

const pwd = process.argv[2] || '';
const url = `http://127.0.0.1:5199/${pwd ? `?pwd=${encodeURIComponent(pwd)}` : ''}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => console.log('[console]', m.type(), m.text()));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForFunction(() => !!window.__backupText, null, { timeout: 15000 });
console.log('backup text ready, len=', await page.evaluate(() => window.__backupText.length));

await page.getByRole('button', { name: 'من ملف في الجهاز' }).click();
await page.waitForTimeout(1200);
const afterPick = await page.evaluate(() => ({
  dialogs: document.querySelectorAll('[role="dialog"]').length,
  restoreBtnDisabled: Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'استعادة البيانات')?.disabled,
}));
console.log('after pick:', JSON.stringify(afterPick));
console.log('body snippet:', (await page.locator('body').innerText()).slice(0, 600).replace(/\n+/g, ' | '));

const restoreBtn = page.locator('button', { hasText: 'استعادة البيانات' }).first();
console.log('restore button count:', await page.locator('button', { hasText: 'استعادة البيانات' }).count());
await restoreBtn.click();
await page.waitForTimeout(400);
console.log('dialogs after open:', await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length));

const dialog = page.locator('[role="dialog"]').first();
const confirmBtn = dialog.locator('button', { hasText: 'استعادة البيانات' });
console.log('confirm button count:', await confirmBtn.count());
await confirmBtn.click();
await page.waitForTimeout(1500);

const result = await page.evaluate(() => ({
  dialogs: document.querySelectorAll('[role="dialog"]').length,
  calls: (window.__calls || []).length,
  toasts: Array.from(document.querySelectorAll('[role="alert"]')).map((e) => e.textContent),
  body: document.body.innerText.slice(0, 400),
}));
console.log('result:', JSON.stringify(result, null, 1));
await browser.close();
