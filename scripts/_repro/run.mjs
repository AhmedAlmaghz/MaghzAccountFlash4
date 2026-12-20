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

const clickBtn = async (text, scope) =>
  page.evaluate(
    ({ text, scope }) => {
      const root = scope === 'dialog' ? document.querySelector('[role="dialog"]') : document;
      if (!root) return 'no dialog';
      const btns = [...root.querySelectorAll('button')];
      const b = btns.find((x) => x.textContent?.trim() === text || x.textContent?.includes(text));
      if (!b) return `no button "${text}" (have: ${btns.map((x) => x.textContent?.trim()).join(' | ')})`;
      b.click();
      return 'clicked';
    },
    { text, scope },
  );

console.log('pick:', await clickBtn('من ملف في الجهاز'));
await page.waitForTimeout(2500);
console.log('after pick:', JSON.stringify(await page.evaluate(() => ({
  dialogs: document.querySelectorAll('[role="dialog"]').length,
  text: document.body.innerText.includes('تم التحقق من سلامة الملف'),
  disabled: [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'استعادة البيانات').map((b) => b.disabled),
}))));

console.log('open dialog:', await clickBtn('استعادة البيانات'));
await page.waitForTimeout(500);
console.log('dialogs after open:', await page.evaluate(() => document.querySelectorAll('[role="dialog"]').length));

console.log('confirm:', await clickBtn('استعادة البيانات', 'dialog'));
await page.waitForTimeout(3000);

const result = await page.evaluate(() => ({
  dialogs: document.querySelectorAll('[role="dialog"]').length,
  calls: (window.__calls || []).length,
  toasts: Array.from(document.querySelectorAll('[role="alert"]')).map((e) => e.textContent),
  notice: Array.from(document.querySelectorAll('p')).map((p) => p.textContent).filter((t) => /تمت|فشل|كلمة/.test(t || '')),
}));
console.log('result:', JSON.stringify(result, null, 1));
await browser.close();
