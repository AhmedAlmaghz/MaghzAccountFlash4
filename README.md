<div align="center">

# MaghzERP · مغزى

### نظام ERP محاسبي يتكلّم لغتك — ويشتغل عنك

**محاسبة مزدوجة · مخازن · مبيعات · مشتريات · تصنيع · موارد بشرية · CRM · نقاط بيع · ضرائب · وكيل ذكاء اصطناعي**
عربي أولاً (RTL) — على سطح المكتب وعلى المتصفح، ببياناتك أنت.

[![الإصدار](https://img.shields.io/github/v/tag/AhmedAlmaghz/MaghzAccountFlash4?style=for-the-badge&label=version&color=0ea5e9&sort=semver)](https://github.com/AhmedAlmaghz/MaghzAccountFlash4/releases)
[![المنصات](https://img.shields.io/badge/platform-Windows%20%7C%20Web-1e293b?style=for-the-badge)](#-جرّبه-الآن)
[![React](https://img.shields.io/badge/React-19-61dafb?style=for-the-badge&logo=react&logoColor=black)](https://react.dev)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-4169e1?style=for-the-badge&logo=postgresql&logoColor=white)](https://orm.drizzle.team)
[![Arabic First](https://img.shields.io/badge/Arabic-RTL%20First-16a34a?style=for-the-badge)](#)

<br />

[![تجربة حية](https://img.shields.io/badge/▶_تجربة_حية-MaghzERP--ai.vercel.app-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://MaghzERP-ai.vercel.app)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)
[![التوثيق](https://img.shields.io/badge/📘_دليل_المستخدم-17_قسماً-0ea5e9?style=for-the-badge)](./Docs/README.md)

<br />

**اللغة:** [English](./README.en.md) · **العربية**

</div>

---

> **تخيّل أن محاسبك لا يطلب راتباً، ولا ينسى قيداً، ولا يتذمّر من الجرد.**
> MaghzERP ليس برنامج فواتير آخر — إنه نظام يبني كل رقم من الدفتر، ويفهم «بيع ٣ كراتين لسالم بالأجل» ويحوّلها إلى فاتورة وقيد ومخزون ورصيد… بعد موافقتك.

---

## ⚡ لمحة في 30 ثانية

| | |
|---|---|
| **14 وحدة** | محاسبة، مخازن، بيع، شراء، تصنيع، رواتب، CRM، نقاط بيع، ضرائب، تقارير… كلها في تطبيق واحد |
| **250+ أداة** | وكيل «مغزى» ينفّذ عمليات حقيقية على قاعدة بياناتك — لا محادثة، بل تنفيذ |
| **4 أنظمة ضريبية** | السعودية · الإمارات · مصر · اليمن — بمحرك واحد قابل للتوسّع |
| **4,600+ مفتاح** | ترجمة عربي/إنجليزي متوازنة بالكامل، بلا نصوص معلّقة |
| **3 طرق تقييم** | متوسط مرجّح · FIFO · معياري — لكل صنف على حدة |
| **0 خادم مطلوب** | PGlite (PostgreSQL حقيقي بـ WASM) داخل المتصفح — بياناتك لا تغادر جهازك |

---

## 📸 من داخل التطبيق

<div align="center">

| لوحة التحكم | الوكيل الذكي «مغزى» |
|:---:|:---:|
| ![لوحة التحكم](Docs/ar/assets/reports/dashboard.png) | ![الوكيل الذكي](Docs/ar/assets/ai/ai-chat.png) |
| **نقاط البيع (POS)** | **محرّر الفواتير** |
| ![نقاط البيع](Docs/ar/assets/pos/terminal.png) | ![محرّر الفواتير](Docs/ar/assets/sales/invoice-editor.png) |
| **الميزانية العمومية** | **باني التقارير** |
| ![الميزانية العمومية](Docs/ar/assets/accounting/balance-sheet.png) | ![باني التقارير](Docs/ar/assets/reports/custom-builder.png) |

</div>

---

## 🎯 لماذا MaghzERP؟

### 1. الدفتر هو مصدر الحقيقة — لا الأرصدة المخزّنة
كل رصيد في النظام يُشتق من القيود نفسها (`SUM(journal_entries)`). لا توجد «أرصدة متراكمة» تنحرف بصمت بعد سنة من العمل، ولا فرق بين تقريرين لنفس الحساب.

### 2. القيد المزدوج ليس خياراً — إنه القانون
كل عملية (فاتورة، سند قبض، راتب، أمر تشغيل، إقفال) تولّد قيداً متوازناً **داخل معاملة ذرّية واحدة**. إذا فشل أي سطر، لا يُحفظ شيء. لا قيود ناقصة، ولا نصف فاتورة.

### 3. الوكيل لا يخترع
هذه ليست ميزة تسويقية — إنها هندسة:
- **كل كتابة تتوقف عند بطاقة تأكيد بشرية** (fail-closed: أي أداة غير معروفة تُعامَل ككتابة).
- **حارس التلفيق** يمسح أي ادعاء نجاح بلا تنفيذ فعلي، ويجبر النموذج على الاعتراف.
- **النموذج لا يرى SQL أبداً** — فقط أدوات مسجّلة تمرّ عبر RBAC ومهل زمنية وسجل تدقيق.
- **الضريبة تُقرأ ولا تُفترض** — نسبة غير معروفة = صفر + سؤال صريح لك.

### 4. بياناتك ملكك — حرفياً
- **وضع المتصفح:** قاعدة PostgreSQL كاملة تعمل داخل جهازك (PGlite) — لا سحابة، لا اشتراك، لا تسريب.
- **وضع سطح المكتب:** PostgreSQL محلي أو Supabase/Neon برابط واحد تلصقه.
- **نسخ احتياطي مجدول** إلى جهازك وGoogle Drive، مع تشفير اختياري بمفتاح تطبيق.
- **11 مزود ذكاء اصطناعي** (Gemini · OpenAI · Claude · DeepSeek · Mistral · Groq · xAI · Together · OpenRouter · Ollama · مخصّص) — بمفتاحك أنت، ومخزّن مشفّراً على جهازك.

### 5. مبني للمحاسب العربي، لا مُعرَّباً لاحقاً
- تقويم هجري وميلادي، تواريخ محلية دقيقة (لا انزياح `toISOString`).
- فهم 14 عائلة لهجة، وأرقام هندية/عربية، وصيغ مبالغ مثل `(1,200)` و`12,5`.
- تخطيط RTL أصيل (خصائص منطقية، لا `direction` مرقّعة)، خط Cairo، وضع داكن/فاتح.

---

## 🧩 الوحدات الأربع عشرة

| # | الوحدة | أبرز ما تفعله |
|:--:|---|---|
| 01 | **الحسابات** | شجرة حسابات IFRS، قيود يومية (مسودة/مرحّل/معكوس)، سندات قبض وصرف، أصول ثابتة وإهلاك، إقفال سنوي، فترات محاسبية |
| 02 | **المبيعات** | فواتير نقدية وآجلة، عروض أسعار، مردودات، COGS دائم، **تسعير تلقائي بآخر سعر للعميل**، عملات متعددة |
| 03 | **المشتريات** | فواتير وأوامر شراء ومردودات، كشوف موردين، أعمار ذمم، تسعير بآخر سعر شراء |
| 04 | **المخازن** | باركود، وحدات متعددة لكل صنف، جرد، تحويلات، تسويات، 3 طرق تقييم، تنبيه نقص المخزون |
| 05 | **التصنيع** | BOM، أوامر تشغيل (مخطط ← تنفيذ ← إكمال)، صرف خامات فعلي، تحليل فروق الاستهلاك |
| 06 | **نقاط البيع (POS)** | شاشة كاشير هجينة (باركود + لمس) بملء الشاشة، ورديات وفرق صندوق وتقرير Z، دفع نقدي/آجل/مختلط، إيصال 80mm |
| 07 | **الموارد البشرية** | حضور وانصراف، مسيّرات رواتب بقيد Gross-up، إجازات بأرصدة صارمة، نهاية خدمة |
| 08 | **CRM** | عملاء محتملون، فرص بلوحة Kanban بآلة حالات، مهام، متابعات تلقائية، تحويل عميل |
| 09 | **الضرائب** | محرك متعدد الدول (SA/AE/EG/YE)، فترات ضريبية، إقرار VAT مبنيّ من أرجل القيود |
| 10 | **التقارير** | لوحة KPIs موحّدة، تحليلات بيع/مخزون/ربحية، كشوف عملاء وموردين، **باني تقارير مخصّص** |
| 11 | **الوكيل الذكي** | 250+ أداة، دفعات ضخمة بموافقة واحدة، مرفقات متعددة الوسائط، ذاكرة جلسة وذاكرة طويلة |
| 12 | **الإعدادات** | شركات وفروع، عملات وأسعار صرف، مستخدمون وأدوار (RBAC)، ترقيم مستندات سنوي، نسخ احتياطي |
| 13 | **الأساس (Core)** | تهيئة، تعدد المستأجرين بعزل `company_id`، طبقة قاعدة بيانات واحدة |
| 14 | **الدخول والصلاحيات** | جلسات آمنة، مصفوفة أدوار موحّدة، سجل تدقيق، سياسة كلمة مرور واحدة صارمة (12+ حرفاً) |

---

## 🤖 «مغزى» — وكيل محاسبي، لا روبوت دردشة

<div align="center">

```text
أنت:   «سجّل فاتورة لشركة النور: 3 كراتين زيت بسعر 12,500 وكيسين أرز بـ 8,000، ضريبة 5%،
        دفع نصف المبلغ نقداً والباقي أجل 30 يوم، وسلّم البضاعة من مخزن الفرع.»

مغزى:  📋 بطاقة تأكيد واحدة تعرض: العميل · الأصناف · الوحدة · سعر كل بند · الضريبة · الإجمالي
        · المدفوع · المتبقي · المخزن · القيد المحاسبي المتوقّع

        [ موافقة ]   [ تعديل ]   [ إلغاء ]
```

</div>

| القدرة | التفصيل |
|---|---|
| **تنفيذ حقيقي** | 250+ أداة موزّعة على 8 نطاقات كتابة (بيع، شراء، محاسبة، مخزون، CRM، HR، تصنيع، إعدادات) + أدوات تشخيص تثبت ولا تخمّن |
| **دفعات ذكية** | عملية مركّبة من 20 خطوة؟ تُنفَّذ كـ DAG بمفاتيح idempotency — بموافقة واحدة، وبمعاينة جافة (`preview_batch`) قبل أي كتابة |
| **ذاكرة** | دفتر مهام للجلسة (خارج نافذة الـ30 رسالة) + حقائق مثبّتة طويلة الأمد تُحقن تلقائياً |
| **مرفقات** | صور فواتير، PDF، جداول — باستخراج متعدد الطبقات، وبيانات غير موثوقة مسوّرة لا تُنفَّذ كأوامر |
| **حدود أمان** | سقف 48 أداة/دورة، حصص استدعاء، مهل زمنية، وتصنيف 22 نوع خطأ مع توجيه ذاتي بالعربية |
| **تصحيح ذاتي** | محلّل أرقام يميّز `12,5` عن `125`، تواريخ تُتحقق من التقويم الحقيقي، ومخطّط وسائط صارم لكل أداة |

---

## 🏗️ البنية التقنية

```mermaid
flowchart LR
    A[React 19 + TypeScript<br/>Tailwind · RTL · Cairo] --> B{طبقة الوصول<br/>getDbAdapter}
    B -->|سطح المكتب| C[Electron IPC]
    C --> D[(PostgreSQL<br/>محلي / Supabase / Neon)]
    B -->|المتصفح| E[PGlite WASM<br/>IndexedDB]
    F[وكيل مغزى] --> G[منفّذ الأدوات<br/>RBAC · مهل · تدقيق]
    G --> B
    F --> H[مزود LLM<br/>11 خياراً]
```

| الطبقة | التقنية |
|---|---|
| **الواجهة** | React 19 · TypeScript 6 · Tailwind 4 · Zustand · Lucide · Recharts |
| **الجداول** | TanStack Table 8 (فرز، تصفية، تجميع، تصدير) |
| **قاعدة البيانات** | PostgreSQL + Drizzle ORM — طبقة واحدة، 22 هجرة مُدارة (`0000` → `0021`) |
| **التقارير** | محرك ReportBuilder + تصدير PDF (jsPDF) وExcel (SheetJS) وCSV — بتحميل مؤجّل |
| **المنصات** | Electron 42 (Windows NSIS + Portable) · Web (Vercel) |
| **الجودة** | Vitest · Playwright · ESLint · بوابات تكافؤ المخطط والأدوات والصلاحيات |

---

## 🚀 جرّبه الآن

<div align="center">

### ▶️ [افتح النسخة الحيّة — بلا تثبيت، بلا تسجيل](https://MaghzERP-ai.vercel.app)

تعمل مباشرة في متصفحك على قاعدة PostgreSQL داخل جهازك. أنشئ شركتك في دقيقتين وابدأ.

<br />

### ⬇️ أو انشره على حسابك في Vercel بنقرة واحدة

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)

<sub>سيُنشئ لك Vercel نسخة خاصة من المستودع ويبنيها تلقائياً — ثم أضف المتغير أدناه قبل أول دخول.</sub>

</div>

### 🔗 روابط النشر المباشر

| الوجهة | الرابط |
|---|---|
| **النسخة الحيّة (Demo)** | https://MaghzERP-ai.vercel.app |
| **نشر نسخة جديدة (Deploy Clone)** | https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp |
| **استيراد المستودع يدوياً** | https://vercel.com/new/import?s=https://github.com/AhmedAlmaghz/MaghzAccountFlash4 |
| **لوحة تحكم المشروع** | https://vercel.com/dashboard |
| **المستودع على GitHub** | https://github.com/AhmedAlmaghz/MaghzAccountFlash4 |

### ⚙️ متغيّرات البيئة على Vercel

| المتغير | إلزامي | الوظيفة |
|---|:--:|---|
| `MAGHZ_RELAY_SECRET` | ✅ | سرّ بـ32+ حرفاً عشوائياً يوقّع جلسات الوسيط. **بدونه الدخول مرفوض صراحةً (fail-closed)** — ليس خطأً بل حماية |
| `DATABASE_URL` | ⬜ | رابط PostgreSQL خارجي (Neon/Supabase). اتركه فارغاً ليعمل التطبيق بـ PGlite داخل المتصفح |
| `GOOGLE_DRIVE_CLIENT_ID` | ⬜ | تفعيل النسخ الاحتياطي إلى Google Drive (نوع *Web application*) |
| `ALLOW_PRIVATE_DB` | ⬜ | `1` للسماح بالاتصال بخوادم داخلية/localhost — للإنتاج اتركه مغلقاً |

```bash
# توليد سرّ قوي (شغّله مرة واحدة)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **ملاحظة أمنية:** لا تضع أبداً متغيرات قاعدة البيانات ببادئة `VITE_` — Vite يكشفها للمتصفح.

---

## 💻 التشغيل المحلي

```bash
# 1) التبعيات
npm install

# 2) قاعدة تطوير محلية + بيانات تجريبية (يتطلب PostgreSQL)
npm run db:reset:force

# 3a) نسخة الويب
npm run dev            # → http://localhost:5173

# 3b) نسخة سطح المكتب
npm run electron:dev

# 4) بناء المثبّت (Windows)
npm run electron:build
```

| الأمر | الوظيفة |
|---|---|
| `npm run dev` / `npm run build` | تطوير / بناء الويب |
| `npm run electron:dev` / `electron:build` | تطوير / حزم سطح المكتب |
| `npm run preflight` | البوابة الكاملة: lint + tsc + tests |
| `npm test` / `npm run test:e2e` | اختبارات الوحدات / اختبارات المتصفح |
| `npm run db:reset:force` | إعادة بناء القاعدة من الصفر + بذر بيانات |
| `npm run db:check` | كشف الانحراف بين مخطط Drizzle وSQL الفعلي |
| `npm run check:gates` | بوابات الترميز والتوافق والإدخالات |

---

## 🛡️ بوابات الجودة (إلزامية قبل أي دمج)

| البوابة | المعيار |
|---|---|
| `tsc -b` | صفر أخطاء |
| `eslint --max-warnings=0` | صفر أخطاء وصفر تحذيرات |
| `vitest run` | المجموعة الكاملة خضراء |
| `playwright test` | المسارات الحرجة: بيع، مدفوعات، إعدادات، وكيل |
| `vite build` | بناء ناجح مع فصل chunks (pdf / excel / charts / worker) |
| `toolsContract` · `schemaDrift` · `sqlNumbering` · `providerDefaults` · `preloadParity` · `aiGuards` | تكافؤ الأدوات والمخطط والصلاحيات ومزودات الذكاء |

---

## 📚 التوثيق

| المرجع | المحتوى |
|---|---|
| [`Docs/`](./Docs/README.md) | دليل المستخدم الكامل — 17 قسماً + ملاحق، بالعربية والإنجليزية، مع لقطات شاشة |
| [`Docs/CHANGELOG.md`](./Docs/CHANGELOG.md) | سجل الإصدارات التفصيلي حتى v0.89.2 |
| [`AGENTS.md`](./AGENTS.md) | المرجع المعماري وقواعد التعديل للوكلاء والمطوّرين |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | البنية والتدفقات التقنية |
| [`AI_OVERVIEW.md`](./AI_OVERVIEW.md) | خريطة وكيل مغزى: الأدوات، الحرّاس، الدفعات، العقود |
| [`TESTING.md`](./TESTING.md) · [`DEPLOYMENT.md`](./DEPLOYMENT.md) | استراتيجية الاختبار · دليل النشر |
| [`STYLEGUIDE.md`](./STYLEGUIDE.md) · [`DESIGN.md`](./DESIGN.md) | نظام التصميم والمكوّنات |

---

## 👥 لمن هذا النظام؟

- **المتاجر وشركات التوزيع** التي تبيع نقداً وبالآجل وتحتاج مخزوناً دقيقاً ونقاط بيع.
- **المنشآت الصناعية الصغيرة** التي تحتاج BOM وأوامر تشغيل وتحليل فروق تكلفة.
- **مكاتب المحاسبة** التي تدير عدة شركات وتحتاج عزلاً تاماً وتقارير قابلة للتصدير.
- **الشركات التي تريد ذكاءً اصطناعياً على بياناتها** دون تسليمها لأي طرف ثالث.

---

<div align="center">

### ابدأ الآن — لا تحتاج بطاقة، ولا خادماً، ولا انتظاراً

[![تجربة حية](https://img.shields.io/badge/▶_افتح_التطبيق-الآن-0ea5e9?style=for-the-badge)](https://MaghzERP-ai.vercel.app)
[![نشر على Vercel](https://img.shields.io/badge/▲_انشر_نسختك-Vercel-000000?style=for-the-badge&logo=vercel)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)

<br />

**MaghzERP v0.89.2** — صُنع بعناية للمحاسب العربي · MaghzAI © 2026 · جميع الحقوق محفوظة

<sub>هذا المشروع خاص. الكود والوثائق مملوكة لصاحب المشروع ولا يجوز إعادة توزيعها دون إذن.</sub>

</div>
