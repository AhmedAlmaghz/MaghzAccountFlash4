import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const DOCS = {
  'STUDY.md': {
    input: 'STUDY.md',
    output: 'STUDY.html',
    eyebrow: 'دراسة جدوى ومعمارية',
    title: 'منصة استضافة مُدارة لتطبيق MaghzERP على Vercel',
    subtitle: 'إنشاء مشاريع آلية، ربط قواعد البيانات، منح رصيد ذكاء اصطناعي وحوسبة محددة — من خطة تحكم واحدة إلى خطط مدفوعة وتجربة مجانية محدودة.',
    chips: ['22 ديسمبر 2026', 'دراسة تصوّرية — لم يُعدَّل التطبيق', '20 قسماً', 'المصادر: Vercel · Neon'],
    description: 'دراسة جدوى ومعمارية لبناء منصة استضافة مُدارة لتطبيق MaghzERP على Vercel: التزويد الآلي، قواعد البيانات، رصيد الذكاء الاصطناعي، الحوسبة، التسعير، والأمن.',
    footer: 'أُعدّت هذه الدراسة في 22 ديسمبر 2026 — الأرقام المعلَّمة «تقدير» اجتهادية وليست من التوثيق.',
  },
  'APP-CHANGES.md': {
    input: 'APP-CHANGES.md',
    output: 'APP-CHANGES.html',
    eyebrow: 'خطة تعديلات تقنية',
    title: 'تعديلات التطبيق لتفعيل وضع الاستضافة المُدارة (Managed Mode)',
    subtitle: 'نسخة الويب فقط — إضافة مسار مُدار اختياري بجانب الاستضافة الذاتية (BYOD) وسطح المكتب، دون كسر أي إعداد قائم.',
    chips: ['22 ديسمبر 2026', 'مُنفَّذة على الفرع Managed-dev', '18 قسماً', 'النطاق: نسخة الويب'],
    description: 'خطة تقنية مفصّلة لتعديلات تطبيق MaghzERP (نسخة الويب) ليعمل في وضع الاستضافة المُدارة: سياق التشغيل، حل قاعدة البيانات من الخادم، بوابة الحالة، بوابة الذكاء الاصطناعي والمحفظة، مع الحفاظ على توافق الاستضافة الذاتية.',
    footer: 'مُنفَّذة على الفرع Managed-dev في 22 ديسمبر 2026 — الاستضافة الذاتية (BYOD) وسطح المكتب بلا تغيير.',
  },
};

const cfg = DOCS[process.argv[2] || 'STUDY.md'];
if (!cfg) {
  console.error('Unknown doc. Use one of:', Object.keys(DOCS).join(', '));
  process.exit(1);
}

const md = readFileSync(join(here, cfg.input), 'utf8').replace(/\r\n/g, '\n');
const lines = md.split('\n');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function inline(src) {
  let s = esc(src);
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

function renderTable(rows) {
  const head = splitRow(rows[0]);
  const body = rows.slice(2).map(splitRow);
  let out = '<div class="table-wrap"><table><thead><tr>';
  out += head.map((c) => `<th>${inline(c)}</th>`).join('');
  out += '</tr></thead><tbody>';
  for (const r of body) {
    out += '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>';
  }
  out += '</tbody></table></div>';
  return out;
}

function renderList(items, i, baseIndent) {
  const ordered = items[i].ordered;
  let out = ordered ? '<ol>' : '<ul>';
  while (i < items.length && items[i].indent >= baseIndent) {
    if (items[i].indent > baseIndent) {
      const [nested, ni] = renderList(items, i, items[i].indent);
      out += nested;
      i = ni;
      continue;
    }
    let li = `<li>${inline(items[i].text)}`;
    i++;
    if (i < items.length && items[i].indent > baseIndent) {
      const [nested, ni] = renderList(items, i, items[i].indent);
      li += nested;
      i = ni;
    }
    li += '</li>';
    out += li;
  }
  out += ordered ? '</ol>' : '</ul>';
  return [out, i];
}

const DIAGRAM = `
<figure class="diagram">
<svg width="100%" viewBox="0 0 680 316" role="img" xmlns="http://www.w3.org/2000/svg" aria-label="المعمارية الهجينة لمنصة استضافة MaghzERP">
<defs>
<marker id="arrowhead" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
<path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</marker>
</defs>
<g>
<rect class="dbox" x="40" y="40" width="180" height="56" rx="10" stroke-width="0.5"/>
<text x="130" y="60" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--text)" direction="rtl">المستأجر</text>
<text x="130" y="78" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--muted)" direction="rtl">متصفح · نطاق فرعي</text>
</g>
<g class="c-blue">
<rect x="250" y="40" width="180" height="56" rx="10" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="340" y="60" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">منصة التحكم</text>
<text x="340" y="78" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)" direction="rtl">تسجيل · خطط · فوترة</text>
</g>
<g class="c-blue">
<rect x="460" y="40" width="180" height="56" rx="10" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="550" y="60" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">التزويد الآلي</text>
<text x="550" y="78" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)">Neon API · Vercel SDK</text>
</g>
<line class="darr" x1="220" y1="68" x2="246" y2="68"/>
<line class="darr" x1="430" y1="68" x2="456" y2="68"/>
<g class="c-teal">
<rect x="40" y="140" width="180" height="56" rx="10" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="130" y="160" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">قاعدة Neon لكل مستأجر</text>
<text x="130" y="178" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)" direction="rtl">قاعدة ودور منفصلان</text>
</g>
<g class="c-teal">
<rect x="250" y="140" width="180" height="56" rx="10" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="340" y="160" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">مشروع Vercel مخصص</text>
<text x="340" y="178" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)" direction="rtl">للخطط الأعلى · نطاق</text>
</g>
<g class="c-teal">
<rect x="460" y="140" width="180" height="56" rx="10" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="550" y="160" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">محفظة AI وميزانية</text>
<text x="550" y="178" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)" direction="rtl">OIDC · حدود Gateway</text>
</g>
<line class="darr" x1="130" y1="96" x2="130" y2="136"/>
<line class="darr" x1="340" y1="96" x2="340" y2="136"/>
<line class="darr" x1="550" y1="96" x2="550" y2="136"/>
<line class="darr" x1="130" y1="196" x2="130" y2="232"/>
<line class="darr" x1="340" y1="196" x2="340" y2="232"/>
<line class="darr" x1="550" y1="196" x2="550" y2="232"/>
<g class="c-blue">
<rect x="40" y="236" width="600" height="60" rx="12" fill="var(--node-bg)" stroke="var(--node-border)" stroke-width="0.5"/>
<text x="340" y="258" text-anchor="middle" dominant-baseline="central" font-size="14" font-weight="600" fill="var(--node-text)" direction="rtl">Runtime — MaghzERP (Managed Mode)</text>
<text x="340" y="278" text-anchor="middle" dominant-baseline="central" font-size="12" fill="var(--node-text-sub)" direction="rtl">Host ← مستأجر ← قاعدة بيانات · بوابة حالة · قياس استهلاك</text>
</g>
</svg>
<figcaption>المعمارية الهجينة: منصة تحكم واحدة، تدفق تزويد آلي، ونسخة تشغيل مُدارة</figcaption>
</figure>`;

const STATE_HTML = `
<div class="sm" role="img" aria-label="آلة حالة المستأجر">
<span class="st">draft</span><span class="ar">→</span>
<span class="st">provisioning</span><span class="ar">→</span>
<span class="st">active</span><span class="ar">→</span>
<span class="st">past_due</span><span class="ar">→</span>
<span class="st">suspended</span><span class="ar">→</span>
<span class="st">archived</span><span class="ar">→</span>
<span class="st">deleted</span>
</div>
<p class="sm-note">فشل التزويد: <code>provisioning → failed</code> · التجديد أو الترقية: <code>past_due → active</code> · <code>suspended</code>: قراءة فقط + تصدير (لا كتابة، لا AI، لا حوسبة) · <code>archived</code>: تصدير كامل إلى Blob ثم إيقاف/حذف الموارد بعد مهلة · <code>deleted</code>: حذف نهائي مع تدقيق.</p>`;

const FLOW_HTML = `
<ol class="flow">
<li class="step"><span class="num">1</span><div>طلب AI من المستأجر</div></li>
<li class="step"><span class="num">2</span><div>Runtime يتحقق من حالة المستأجر وخطته (كاش 30–60 ثانية)</div></li>
<li class="step"><span class="num">3</span><div>Control Plane: <code>POST /internal/ai/authorize</code> مع <code>{tenantId, model, estTokens}</code>
<ul class="sub">
<li>يقرأ <code>ai_wallet</code> للفترة الحالية</li>
<li>إن <code>used + reserved + estCost &gt; allowance</code> → استجابة <code>402</code> مع رسالة ترقية</li>
<li>يحجز <code>reserved_usd</code> ويعيد طلباً موقّعاً</li>
</ul></div></li>
<li class="step"><span class="num">4</span><div>استدعاء AI Gateway عبر OIDC من النشر (بلا مفاتيح) مع وسوم <code>tenant_id</code></div></li>
<li class="step"><span class="num">5</span><div>الاستجابة تحمل <code>usage</code> (التوكنات) → نحسب التكلفة من جدول أسعار النماذج</div></li>
<li class="step"><span class="num">6</span><div>عبر Queue: إضافة سجل في <code>ai_ledger</code> وتحديث <code>ai_wallet</code> (<code>used += cost</code>، <code>reserved -= estCost</code>)</div></li>
<li class="step"><span class="num">7</span><div>عند تجاوز 80%: تنبيه للمستأجر · عند 100%: رفض ناعم ورسالة ترقية</div></li>
</ol>`;

const BOOT_HTML = `
<ol class="flow">
<li class="step"><span class="num">1</span><div><code>fetch('/api/runtime-config')</code> مع مهلة 3 ثوانٍ</div></li>
<li class="step"><span class="num">2</span><div>فشل شبكي أو 404 → <code>mode = selfhosted</code> → المسار الحالي كما هو</div></li>
<li class="step"><span class="num">3</span><div><code>mode = selfhosted</code> → المسار الحالي حرفياً</div></li>
<li class="step"><span class="num">4</span><div><code>mode = managed</code> → خزّن السياق في الذاكرة ثم:
<ul class="sub">
<li><code>provisioning</code> → شاشة «جارٍ تجهيز مساحتك» + إعادة محاولة تلقائية</li>
<li><code>suspended / archived</code> → شاشة الحالة (لا تحميل قاعدة بيانات)</li>
<li><code>active / trialing / past_due</code> → <code>completed = true</code> (تخطّي المعالج) ثم <code>getDbAdapter()</code> → Relay مُدار → فحص الشركة → شاشة الدخول</li>
<li>فشل جلب السياق في وضع مُدار → شاشة خطأ + إعادة محاولة (Fail-Closed)</li>
</ul></div></li>
</ol>`;

const AI_FLOW_HTML = `
<ol class="flow">
<li class="step"><span class="num">1</span><div>المتصفح → <code>POST /api/ai/chat/completions</code> مع <code>Authorization: Bearer &lt;relay JWT&gt;</code></div></li>
<li class="step"><span class="num">2</span><div>تحقق من JWT Relay (نفس توقيع وربط <code>relayAuth</code>) → <code>userId, companyId, role</code></div></li>
<li class="step"><span class="num">3</span><div>حلّ المستأجر من <code>Host</code> → الحالة، الخطة، سياسة AI، المحفظة</div></li>
<li class="step"><span class="num">4</span><div>رفض إن كانت الحالة <code>suspended/archived</code> أو <code>features.ai=false</code> → <code>403</code></div></li>
<li class="step"><span class="num">5</span><div>تحقق من النموذج ضد <code>ai.models</code> و<code>maxTokens</code> ضد <code>limits.maxTokensPerRequest</code> → <code>400/403</code></div></li>
<li class="step"><span class="num">6</span><div>محفظة: <code>authorize({tenantId, userId, model, estTokens, requestId})</code> → <code>402 quota_exceeded</code> إن نفد الرصيد</div></li>
<li class="step"><span class="num">7</span><div>أضف <code>stream_options: { include_usage: true }</code> للبث (لقياس التوكنات)</div></li>
<li class="step"><span class="num">8</span><div>مرّر الطلب إلى AI Gateway: <code>POST {AI_GATEWAY_URL}/v1/chat/completions</code> مع OIDC الخاص بالنشر (أو <code>AI_GATEWAY_API_KEY</code> كبديل)</div></li>
<li class="step"><span class="num">9</span><div>أعِد البث كما هو (SSE) مع تمرير رمز الحالة</div></li>
<li class="step"><span class="num">10</span><div>عند الانتهاء: <code>commit({requestId, usage})</code> → خصم المحفظة (أو تسجيل فشل)</div></li>
<li class="step"><span class="num">11</span><div>رؤوس إضافية للواجهة: <code>X-Maghz-Ai-Remaining-Usd</code></div></li>
</ol>`;

const toc = [];
let h2num = 0;
let h3count = 0;
let html = '';
let i = 0;
let skipToc = false;
let firstH1 = true;

const isTableSep = (l) => /^\s*\|?\s*:?-{2,}/.test(l) && l.includes('|');

while (i < lines.length) {
  const line = lines[i];
  const trim = line.trim();

  if (skipToc) {
    if (trim === '---') { skipToc = false; i++; continue; }
    if (/^#{1,3} /.test(line)) { skipToc = false; }
    else { i++; continue; }
  }

  if (trim === '') { i++; continue; }

  if (trim === '---') { html += '<hr>'; i++; continue; }

  if (line.startsWith('```')) {
    i++;
    const buf = [];
    while (i < lines.length && !lines[i].startsWith('```')) { buf.push(lines[i]); i++; }
    i++;
    const code = buf.join('\n');
    if (code.includes('┌')) {
      html += DIAGRAM;
    } else if (code.includes('draft ──►')) {
      html += STATE_HTML;
    } else if (code.includes('Control Plane: POST')) {
      html += FLOW_HTML;
    } else if (code.includes("fetch('/api/runtime-config'")) {
      html += BOOT_HTML;
    } else if (code.includes('Authorization: Bearer <relay JWT>')) {
      html += AI_FLOW_HTML;
    } else {
      html += `<pre dir="ltr"><code>${esc(code)}</code></pre>`;
    }
    continue;
  }

  const hm = line.match(/^(#{1,3})\s+(.*)$/);
  if (hm) {
    const level = hm[1].length;
    const text = hm[2].trim();
    if (level === 1) {
      if (firstH1) { firstH1 = false; i++; continue; }
      html += `<h1>${inline(text)}</h1>`;
    } else if (level === 2) {
      if (text.includes('جدول المحتويات')) { skipToc = true; i++; continue; }
      const numMatch = text.match(/^(\d+)\./);
      const id = numMatch ? `sec-${numMatch[1]}` : `sec-${h2num}`;
      h2num++;
      h3count = 0;
      toc.push({ id, text: text.replace(/\*\*/g, '') });
      html += `<h2 id="${id}"><a class="anchor" href="#${id}" aria-label="رابط القسم">#</a>${inline(text)}</h2>`;
    } else {
      const id = `sub-${h2num}-${h3count++}`;
      html += `<h3 id="${id}"><a class="anchor" href="#${id}" aria-label="رابط القسم">#</a>${inline(text)}</h3>`;
    }
    i++;
    continue;
  }

  if (line.startsWith('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
    const rows = [];
    while (i < lines.length && lines[i].trim().startsWith('|')) { rows.push(lines[i]); i++; }
    html += renderTable(rows);
    continue;
  }

  if (line.startsWith('>')) {
    const q = [];
    while (i < lines.length && lines[i].startsWith('>')) {
      q.push(lines[i].replace(/^>\s?/, ''));
      i++;
    }
    html += '<blockquote>' + q.filter((x) => x.trim() !== '').map((x) => `<p>${inline(x)}</p>`).join('') + '</blockquote>';
    continue;
  }

  if (/^\s*(- |\d+\. )/.test(line)) {
    const items = [];
    while (i < lines.length && /^\s*(- |\d+\. )/.test(lines[i])) {
      const raw = lines[i];
      const indent = raw.match(/^\s*/)[0].length;
      const ordered = /^\s*\d+\. /.test(raw);
      const text = raw.replace(/^\s*(- |\d+\. )/, '');
      items.push({ indent, ordered, text });
      i++;
    }
    const [listHtml] = renderList(items, 0, items[0].indent);
    html += listHtml;
    continue;
  }

  const para = [line];
  i++;
  while (i < lines.length) {
    const l = lines[i];
    const t = l.trim();
    if (t === '' || t === '---' || l.startsWith('```') || l.startsWith('|') || l.startsWith('>') || /^#{1,3} /.test(l) || /^\s*(- |\d+\. )/.test(l)) break;
    para.push(l);
    i++;
  }
  html += `<p>${inline(para.join(' '))}</p>`;
}

const tocLinks = toc.map((t) => `<a href="#${t.id}">${esc(t.text)}</a>`).join('\n');
const tocMobile = toc.map((t) => `<a href="#${t.id}">${esc(t.text)}</a>`).join('\n');

const css = `
@font-face{font-family:'Cairo';font-style:normal;font-weight:400;font-display:swap;src:url('assets/fonts/cairo-arabic-400-normal.woff2') format('woff2');unicode-range:U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0897-08E1,U+0898-08E2,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC}
@font-face{font-family:'Cairo';font-style:normal;font-weight:400;font-display:swap;src:url('assets/fonts/cairo-latin-400-normal.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Cairo';font-style:normal;font-weight:600;font-display:swap;src:url('assets/fonts/cairo-arabic-600-normal.woff2') format('woff2');unicode-range:U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0897-08E1,U+0898-08E2,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC}
@font-face{font-family:'Cairo';font-style:normal;font-weight:600;font-display:swap;src:url('assets/fonts/cairo-latin-600-normal.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Cairo';font-style:normal;font-weight:700;font-display:swap;src:url('assets/fonts/cairo-arabic-700-normal.woff2') format('woff2');unicode-range:U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0897-08E1,U+0898-08E2,U+08E3-08FF,U+200C-200E,U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC}
@font-face{font-family:'Cairo';font-style:normal;font-weight:700;font-display:swap;src:url('assets/fonts/cairo-latin-700-normal.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}

:root{
  --bg:#f1f5f9; --paper:#ffffff; --text:#0f172a; --muted:#64748b; --border:#e2e8f0;
  --primary:#2563eb; --primary-soft:#eff6ff; --primary-soft-border:#bfdbfe;
  --th:#f8fafc; --row-alt:#f8fafc; --code-bg:#0f172a; --code-text:#e2e8f0;
  --inline-code-bg:#eef2f7; --inline-code-text:#0f172a; --mark:#fef3c7;
  --shadow:0 1px 2px rgba(15,23,42,.05),0 8px 24px rgba(15,23,42,.05);
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#0b1220; --paper:#0f172a; --text:#e2e8f0; --muted:#94a3b8; --border:#1e293b;
    --primary:#60a5fa; --primary-soft:#172554; --primary-soft-border:#1e3a8a;
    --th:#111c33; --row-alt:#111c33; --code-bg:#020617; --code-text:#e2e8f0;
    --inline-code-bg:#1e293b; --inline-code-text:#e2e8f0;
    --shadow:0 1px 2px rgba(0,0,0,.4),0 8px 24px rgba(0,0,0,.35);
  }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:20px}
body{margin:0;background:var(--bg);color:var(--text);font-family:'Cairo','Segoe UI',Tahoma,sans-serif;font-size:16px;line-height:1.9;-webkit-font-smoothing:antialiased}
a{color:var(--primary);text-decoration:none;unicode-bidi:isolate;overflow-wrap:anywhere}
a:hover{text-decoration:underline}
.hero{background:#0f172a;color:#f8fafc;border-bottom:4px solid var(--primary)}
.hero-inner{max-width:1320px;margin:0 auto;padding:34px 24px 28px;display:flex;flex-wrap:wrap;gap:20px;align-items:flex-end;justify-content:space-between}
.hero .eyebrow{display:inline-block;font-size:.78rem;letter-spacing:.04em;color:#93c5fd;border:1px solid #1e3a8a;background:#172554;border-radius:999px;padding:2px 12px;margin-bottom:10px}
.hero h1{margin:0 0 8px;font-size:1.75rem;line-height:1.5;font-weight:700;color:#ffffff}
.hero p.sub{margin:0;color:#cbd5e1;font-size:.95rem;max-width:760px}
.hero .chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.chip{font-size:.78rem;color:#e2e8f0;background:#1e293b;border:1px solid #334155;border-radius:999px;padding:3px 12px}
.hero-actions{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:6px;font-family:inherit;font-size:.88rem;font-weight:600;border-radius:10px;padding:9px 16px;cursor:pointer;border:1px solid transparent;transition:background .15s,border-color .15s}
.btn-primary{background:var(--primary);color:#fff}
.btn-primary:hover{background:#1d4ed8;text-decoration:none}
.btn-ghost{background:transparent;color:#e2e8f0;border-color:#475569}
.btn-ghost:hover{background:#1e293b;text-decoration:none}
.layout{max-width:1320px;margin:0 auto;padding:26px 24px 60px;display:grid;grid-template-columns:290px minmax(0,1fr);gap:26px;align-items:start}
.sidebar{position:sticky;top:20px;max-height:calc(100vh - 40px);overflow:auto;background:var(--paper);border:1px solid var(--border);border-radius:14px;padding:16px 14px;box-shadow:var(--shadow)}
.sidebar h2{font-size:.8rem;color:var(--muted);margin:2px 8px 10px;font-weight:600;letter-spacing:.02em}
.sidebar nav{display:flex;flex-direction:column;gap:1px}
.sidebar a{display:block;font-size:.84rem;line-height:1.6;color:var(--text);padding:6px 10px;border-radius:8px;border-inline-start:2px solid transparent}
.sidebar a:hover{background:var(--th);text-decoration:none}
.sidebar a.active{background:var(--primary-soft);color:var(--primary);border-inline-start-color:var(--primary);font-weight:600}
.paper{background:var(--paper);border:1px solid var(--border);border-radius:16px;padding:34px 38px 42px;box-shadow:var(--shadow);min-width:0}
.toc-mobile{display:none;margin:0 0 22px;background:var(--th);border:1px solid var(--border);border-radius:12px;padding:10px 14px}
.toc-mobile summary{cursor:pointer;font-weight:600;font-size:.92rem}
.toc-mobile .toc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px 14px;margin-top:10px}
.toc-mobile a{font-size:.84rem;line-height:1.7}
h1,h2,h3{line-height:1.55;font-weight:700}
h2{font-size:1.42rem;margin:2.2em 0 .7em;padding-inline-start:14px;border-inline-start:4px solid var(--primary);position:relative}
h2:first-of-type{margin-top:.2em}
h3{font-size:1.12rem;margin:1.8em 0 .5em;color:var(--text)}
.anchor{position:absolute;inset-inline-start:-2px;top:0;transform:translateX(0);opacity:0;color:var(--muted);font-weight:400;font-size:.95rem;transition:opacity .15s;display:none}
h2:hover .anchor,h3:hover .anchor{opacity:.6}
p{margin:.7em 0;text-align:start;overflow-wrap:break-word}
strong{font-weight:700}
ul,ol{margin:.5em 0 1em;padding-inline-start:1.4em}
li{margin:.28em 0;overflow-wrap:anywhere}
li>ul,li>ol{margin:.25em 0 .3em}
hr{border:0;border-top:1px solid var(--border);margin:2.2em 0}
code{font-family:'SF Mono',Consolas,'Courier New',monospace;font-size:.86em;background:var(--inline-code-bg);color:var(--inline-code-text);border-radius:6px;padding:1px 6px;direction:ltr;unicode-bidi:isolate;overflow-wrap:anywhere;line-height:1.7}
pre{direction:ltr;text-align:left;background:var(--code-bg);color:var(--code-text);border-radius:12px;padding:16px 18px;overflow-x:auto;margin:1em 0 1.4em;border:1px solid #1e293b;line-height:1.65}
pre code{background:transparent;color:inherit;padding:0;border-radius:0;font-size:.82rem;display:block;white-space:pre}
blockquote{margin:1.2em 0;background:var(--primary-soft);border:1px solid var(--primary-soft-border);border-inline-start:4px solid var(--primary);border-radius:12px;padding:14px 20px}
blockquote p{margin:.35em 0;font-size:.95rem;text-align:start}
blockquote p:first-child{margin-top:0}
blockquote p:last-child{margin-bottom:0}
.table-wrap{overflow-x:auto;margin:1em 0 1.5em;border:1px solid var(--border);border-radius:12px;background:var(--paper)}
table{width:100%;border-collapse:collapse;font-size:.88rem;line-height:1.75;min-width:520px}
thead th{background:var(--th);color:var(--text);font-weight:700;text-align:start;padding:10px 12px;border-bottom:1px solid var(--border);white-space:nowrap}
tbody td{padding:9px 12px;border-bottom:1px solid var(--border);vertical-align:top;text-align:start}
tbody tr:nth-child(even){background:var(--row-alt)}
tbody tr:last-child td{border-bottom:0}
tbody td:first-child{font-weight:600}
.diagram{margin:1.4em 0;padding:14px 16px 8px;background:var(--th);border:1px solid var(--border);border-radius:14px;overflow-x:auto;direction:ltr}
.diagram svg{display:block;width:100%;min-width:560px;height:auto;font-family:'Cairo','Segoe UI',Tahoma,sans-serif}
.diagram figcaption{text-align:center;color:var(--muted);font-size:.82rem;margin-top:6px;direction:rtl}
.c-blue{--node-bg:#eff6ff;--node-border:#bfdbfe;--node-text:#1e3a8a;--node-text-sub:#2563eb}
.c-teal{--node-bg:#f0fdfa;--node-border:#99f6e4;--node-text:#115e59;--node-text-sub:#0d9488}
.dbox{fill:var(--th);stroke:var(--border)}
.darr{stroke:var(--muted);fill:none;stroke-width:1.5;marker-end:url(#arrowhead)}
.sm{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;direction:ltr;margin:1.2em 0 .6em;padding:14px 16px;border:1px solid var(--border);border-radius:12px;background:var(--th)}
.sm .st{font-family:'SF Mono',Consolas,monospace;font-size:.8rem;background:var(--paper);border:1px solid var(--border);border-radius:8px;padding:3px 10px;color:var(--text);direction:ltr}
.sm .ar{color:var(--muted);font-size:.95rem}
.sm-note{font-size:.86rem;color:var(--muted);margin:.2em 0 1.4em}
.flow{list-style:none;margin:1.2em 0 1.5em;padding:0;display:flex;flex-direction:column;gap:8px;counter-reset:none}
.flow .step{display:flex;gap:12px;align-items:flex-start;background:var(--th);border:1px solid var(--border);border-radius:10px;padding:10px 14px;font-size:.92rem;line-height:1.85}
.flow .num{flex:0 0 24px;width:24px;height:24px;border-radius:50%;background:var(--primary);color:#fff;font-size:.78rem;display:grid;place-items:center;font-weight:700;margin-top:4px;direction:ltr}
.flow .sub{margin:4px 0 0;padding-inline-start:1.2em;color:var(--muted);font-size:.86rem}
.flow .sub li{margin:.15em 0}
@media (prefers-color-scheme: dark){
  .c-blue{--node-bg:#172554;--node-border:#1e3a8a;--node-text:#dbeafe;--node-text-sub:#93c5fd}
  .c-teal{--node-bg:#042f2e;--node-border:#115e59;--node-text:#ccfbf1;--node-text-sub:#5eead4}
}
.footer{margin-top:34px;padding-top:16px;border-top:1px solid var(--border);color:var(--muted);font-size:.82rem;display:flex;flex-wrap:wrap;gap:8px 18px;justify-content:space-between}
.to-top{position:fixed;inset-inline-start:22px;bottom:22px;width:42px;height:42px;border-radius:50%;border:1px solid var(--border);background:var(--paper);color:var(--text);font-size:18px;cursor:pointer;box-shadow:var(--shadow);opacity:0;pointer-events:none;transition:opacity .2s;display:grid;place-items:center}
.to-top.show{opacity:1;pointer-events:auto}
@media (max-width:1024px){
  .layout{grid-template-columns:minmax(0,1fr);padding:18px 14px 50px}
  .sidebar{display:none}
  .toc-mobile{display:block}
  .paper{padding:24px 18px 30px}
  .hero-inner{padding:26px 18px 22px}
  .hero h1{font-size:1.35rem}
}
@media (max-width:560px){
  body{font-size:15px}
  h2{font-size:1.2rem}
  h3{font-size:1.04rem}
  p{text-align:start}
}
@media print{
  @page{margin:16mm}
  body{background:#fff;color:#000;font-size:11pt}
  .hero{background:#fff;color:#000;border-bottom:2px solid #000}
  .hero h1,.hero p.sub,.chip,.hero .eyebrow{color:#000}
  .chip,.hero .eyebrow{background:#fff;border-color:#999}
  .hero-actions,.sidebar,.toc-mobile,.to-top{display:none!important}
  .layout{display:block;padding:0;max-width:none}
  .paper{box-shadow:none;border:0;padding:0;border-radius:0}
  a{color:#000;text-decoration:none}
  pre{white-space:pre-wrap;border:1px solid #999;background:#f5f5f5;color:#000}
  pre code{color:#000}
  .diagram{break-inside:avoid}
  h2,h3{break-after:avoid}
  tr,table{break-inside:avoid}
}
`;

const js = `
(function(){
  var links = Array.prototype.slice.call(document.querySelectorAll('.sidebar a'));
  var heads = Array.prototype.slice.call(document.querySelectorAll('h2[id]'));
  if ('IntersectionObserver' in window && links.length && heads.length) {
    var map = {};
    links.forEach(function(a){ map[a.getAttribute('href').slice(1)] = a; });
    var obs = new IntersectionObserver(function(entries){
      entries.forEach(function(e){
        if (e.isIntersecting) {
          links.forEach(function(a){ a.classList.remove('active'); });
          var a = map[e.target.id];
          if (a) a.classList.add('active');
        }
      });
    }, { rootMargin: '-10% 0px -75% 0px', threshold: 0 });
    heads.forEach(function(h){ obs.observe(h); });
  }
  var btn = document.getElementById('toTop');
  window.addEventListener('scroll', function(){
    if (window.scrollY > 600) btn.classList.add('show'); else btn.classList.remove('show');
  }, { passive: true });
  btn.addEventListener('click', function(){ window.scrollTo({ top: 0, behavior: 'smooth' }); });
})();
`;

const out = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(cfg.title)} — MaghzERP</title>
<meta name="description" content="${esc(cfg.description)}">
<style>${css}</style>
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <div>
      <span class="eyebrow">${esc(cfg.eyebrow)}</span>
      <h1>${esc(cfg.title)}</h1>
      <p class="sub">${esc(cfg.subtitle)}</p>
      <div class="chips">
${cfg.chips.map((c) => `        <span class="chip">${esc(c)}</span>`).join('\n')}
      </div>
    </div>
    <div class="hero-actions">
      <button class="btn btn-primary" type="button" onclick="window.print()">طباعة / حفظ PDF</button>
      <a class="btn btn-ghost" href="${cfg.input}">نسخة Markdown</a>
    </div>
  </div>
</header>

<div class="layout">
  <aside class="sidebar">
    <h2>محتويات الوثيقة</h2>
    <nav>
${tocLinks}
    </nav>
  </aside>

  <main class="paper">
    <details class="toc-mobile">
      <summary>محتويات الوثيقة</summary>
      <div class="toc-grid">
${tocMobile}
      </div>
    </details>
    ${html}
    <div class="footer">
      <span>${esc(cfg.footer)}</span>
      <span><a href="${cfg.input}">نسخة Markdown</a></span>
    </div>
  </main>
</div>

<button class="to-top" id="toTop" type="button" aria-label="العودة إلى الأعلى">↑</button>
<script>${js}</script>
</body>
</html>
`;

writeFileSync(join(here, cfg.output), out, 'utf8');
console.log(cfg.output, 'written:', out.length, 'chars; toc entries:', toc.length);
