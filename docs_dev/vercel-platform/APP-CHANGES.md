# خطة تعديلات التطبيق: وضع الاستضافة المُدارة (Managed Mode)

> **النطاق:** نسخة الويب فقط. تطبيق سطح المكتب (Electron) والاستضافة الذاتية (BYOD) يبقيان كما هما تماماً. الوضع المُدار **خيار إضافي** يُفعَّل بمتغيرات بيئة على مشروع Vercel الخاص بالمنصة، ولا يُستبدل به أي مسار قائم.
>
> **الهدف:** تمكين التطبيق من العمل داخل منصة الاستضافة المُدارة الموصوفة في دراسة `STUDY.md`: المستأجر يُحلّ من النطاق، قاعدة البيانات تُحدَّد من الخادم، رصيد الذكاء الاصطناعي يُدار من المنصة، والحالة/الخطة تُطبَّق على الواجهة والخادم — مع الحفاظ على توافق كامل مع من يستضيف التطبيق في استضافته الخاصة.
>
> **تاريخ الخطة:** 22 ديسمبر 2026 · **الحالة:** مُنفَّذة على الفرع `Managed-dev` (المراحل A–C + مرجع منصة التحكم) — التفاصيل في القسم 18.

---

## جدول المحتويات

0. [الخلاصة التنفيذية](#0-الخلاصة-التنفيذية)
1. [الأوضاع الثلاثة ومصفوفة السلوك](#1-الأوضاع-الثلاثة-ومصفوفة-السلوك)
2. [عقد عدم الكسر (Non-breaking rules)](#2-عقد-عدم-الكسر-non-breaking-rules)
3. [طبقة سياق التشغيل (Runtime Context)](#3-طبقة-سياق-التشغيل-runtime-context)
4. [طبقة قاعدة البيانات: من BYOD إلى الخادم](#4-طبقة-قاعدة-البيانات-من-byod-إلى-الخادم)
5. [الإقلاع والتسجيل والدخول](#5-الإقلاع-والتسجيل-والدخول)
6. [حالة المستأجر: التفعيل والتجربة والإيقاف والقراءة فقط](#6-حالة-المستأجر-التفعيل-والتجربة-والإيقاف-والقراءة-فقط)
7. [الذكاء الاصطناعي المُدار](#7-الذكاء-الاصطناعي-المُدار)
8. [الحوسبة والمهام الثقيلة (مرحلة لاحقة)](#8-الحوسبة-والمهام-الثقيلة-مرحلة-لاحقة)
9. [الواجهة والإعدادات والترجمة](#9-الواجهة-والإعدادات-والترجمة)
10. [عقد منصة التحكم](#10-عقد-منصة-التحكم)
11. [متغيرات البيئة وvercel.json](#11-متغيرات-البيئة-وverceljson)
12. [الاختبارات وبوابات الجودة](#12-الاختبارات-وبوابات-الجودة)
13. [خطة التنفيذ المرحلية](#13-خطة-التنفيذ-المرحلية)
14. [قائمة الملفات المتأثرة](#14-قائمة-الملفات-المتأثرة)
15. [ما يجب تجنّبه](#15-ما-يجب-تجنّبه)
16. [قرارات مطلوبة قبل البدء](#16-قرارات-مطلوبة-قبل-البدء)
17. [مراجع داخلية](#17-مراجع-داخلية)
18. [حالة التنفيذ على الفرع Managed-dev](#18-حالة-التنفيذ-على-الفرع-managed-dev)

---

## 0. الخلاصة التنفيذية

| # | البند | الخلاصة |
|---|-------|---------|
| 1 | **المبدأ** | إضافة مسار مُدار **بجانب** المسار الحالي، لا استبداله. أي سلوك غير مُعلَّم صراحةً يبقى كما هو. |
| 2 | **التفعيل** | `APP_MODE=managed` + `PLATFORM_URL` + `PLATFORM_SERVICE_TOKEN` + `MANAGED_BASE_DOMAIN`. غيابها = استضافة ذاتية بنفس الكود ونفس البناء. |
| 3 | **الأوضاع** | Desktop (Electron) · Web Self-hosted (BYOD، الافتراضي) · Web Managed (جديد). |
| 4 | **التغييرات الجوهرية** | (1) سياق تشغيل من الخادم، (2) حلّ قاعدة البيانات من الخادم بدل `databaseUrl` من المتصفح، (3) بوابة حالة/قراءة فقط، (4) بوابة AI على الخادم + محفظة، (5) إخفاء إعدادات DB/AI واستبدالها بصفحة «الاستضافة والخطة». |
| 5 | **ما لا يتغير** | Electron، PGlite، vault، Relay للاستضافة الذاتية، Drizzle/الترحيلات، المصادقة المحلية، النسخ الاحتياطي، i18n. |
| 6 | **أقل تدخل ممكن في AI** | المتصفح يتحدث OpenAI-compatible بالفعل؛ نُوجّه `baseUrl` إلى `/api/ai` على نفس الأصل — فتعمل شريحة المتصفح الحالية بلا إعادة كتابة. |
| 7 | **الجهد التقديري** | Phase A: 3–5 أيام · Phase B: 6–8 أيام · Phase C: 5–7 أيام · Phase D: لاحقاً. |
| 8 | **معيار النجاح** | نفس ملف البناء: على استضافة ذاتية يعمل كل شيء كالسابق؛ وعلى منصتنا يعمل المستأجر الجديد دون أي إعداد من المستخدم، ودون أي سرّ في المتصفح. |

---

## 1. الأوضاع الثلاثة ومصفوفة السلوك

| الجانب | Desktop (Electron) | Web Self-hosted (BYOD) | Web Managed (جديد) |
|--------|-------------------|------------------------|---------------------|
| الكشف | `window.electronEnv.isElectron` | `APP_MODE` غير مُعرَّف (أو `selfhosted`) | `APP_MODE=managed` + متغيرات المنصة |
| قاعدة البيانات | IPC + TCP مباشر (أو PGlite) | رابط يختاره المستخدم: Neon HTTP أو Relay `/api/db` مع `databaseUrl` | **الخادم** يحلّها من سجل المستأجر؛ لا رابط في المتصفح |
| الإعداد الأولي | معالج Onboarding (اختيار DB → شركة → بذر) | نفس المعالج | **يُتخطّى**: المنصة تنشئ القاعدة والبذور؛ المستخدم يسجّل الدخول فقط |
| المصادقة | جلسة العملية الرئيسية | مستخدمون في قاعدة المستأجر (JWT عبر Relay) | نفسها، لكن Relay يحلّ القاعدة من الخادم |
| الذكاء الاصطناعي | مفاتيح المستخدم عبر العملية الرئيسية | مفاتيح المستخدم في قاعدة بياناته/جهازه | **بلا مفاتيح**: `/api/ai/*` → AI Gateway + محفظة المنصة |
| إعدادات قاعدة البيانات | ظاهرة | ظاهرة | مخفية (تُستبدل بصفحة «الاستضافة والخطة») |
| إعدادات AI | ظاهرة (مزوّد/مفتاح/نموذج) | ظاهرة | للقراءة فقط: الخطة، الاستهلاك، النماذج المتاحة، ترقية |
| PGlite | متاح | متاح | **ممنوع** (فشل صريح، لا تراجع صامت) |
| الملفات الثنائية | نفسها | نفسها | نفسها (بناء واحد) |

---

## 2. عقد عدم الكسر (Non-breaking rules)

هذه القواعد تُختبر آلياً في CI:

| # | القاعدة | لماذا |
|---|---------|-------|
| R1 | غياب `APP_MODE=managed` يعني سلوكاً مطابقاً 100% للإصدار الحالي | الاستضافة الذاتية لا تنكسر |
| R2 | كل الفروع الجديدة خلف `isManaged()`؛ لا تعديل على مسارات Electron (`electron/*`, `electronPgAdapter`, `window.electronAI`) | سطح المكتب خارج النطاق |
| R3 | لا تغيير في معنى مفاتيح `localStorage` القائمة (`maghzaccount-db-mode`, `maghzaccount-connections`, `maghzaccount-onboarding`, `maghzaccount-relay-token`) | لا فقدان إعدادات أو جلسات |
| R4 | الوضع المُدار **Fail-Closed**: لا يسقط إلى PGlite ولا يقبل `databaseUrl` من العميل ولا يعرض معالج الإعداد | لا يمكن تجاوز العزل |
| R5 | لا سرّ (رابط قاعدة، توكن منصة، مفتاح AI) يصل المتصفح أو يُخزَّن في `localStorage` | أمن |
| R6 | عقد `/api/db` للاستضافة الذاتية كما هو؛ التغيير يحدث فقط عند `mode=managed` | Relay الحالي يعمل حرفياً |
| R7 | بناء واحد لكل الأوضاع (لا `VITE_*` يحدد الوضع)؛ التمييز وقت التشغيل عبر `/api/runtime-config` | نشر أبسط ومنع تسريب إعدادات |
| R8 | كل نص جديد في `ar.json` و`en.json` بمفاتيح متوازنة | قاعدة i18n في `AGENTS.md` |
| R9 | الميزات الجديدة (SSO handoff، الحوسبة، إعادة التعيين) خلف أعلام `features` من سياق التشغيل | إطلاق تدريجي |
| R10 | مجموعة اختبارات الوضع الذاتي الحالية تمر دون تغيير | حماية الانحدار |

---

## 3. طبقة سياق التشغيل (Runtime Context)

### 3.1 لماذا طبقة مستقلة؟

الوضع ليس خاصية تُخزَّن في `localStorage` (يمكن العبث بها)، ولا متغير `VITE_` (يُثبَّت وقت البناء). الصحيح: **قرار الخادم** يُقرأ مرة عند الإقلاع ويُحفظ في الذاكرة فقط.

### 3.2 الملفات الجديدة

| الملف | الدور |
|-------|-------|
| `src/core/runtime/appMode.ts` | قراءة `/api/runtime-config`، تخزين السياق في الذاكرة، `isManaged()`، `getRuntimeContext()`، `getAppMode()`، خطاف `useRuntimeContext` |
| `api/runtime-config.ts` | نقطة النهاية العامة (بلا أسرار) التي تُرجع السياق |
| `api/_lib/managed/config.js` | قراءة متغيرات المنصة والتحقق منها (Fail-Closed) |
| `api/_lib/managed/platformClient.js` | عميل منصة التحكم: توقيع الطلبات، مهلة، إعادة محاولة، قاطع دائرة |
| `api/_lib/managed/tenantResolver.js` | `Host → سياق المستأجر` مع كاش وذاكرة سلبية |

### 3.3 استجابة `/api/runtime-config`

```json
{
  "mode": "managed",
  "tenant": {
    "id": "ten_01J...",
    "slug": "acme",
    "name": "شركة أكمي",
    "status": "trialing",
    "plan": { "id": "trial", "name": "تجربة", "trialEndsAt": "2027-01-05T00:00:00Z" },
    "readOnly": false
  },
  "features": { "ai": true, "sandboxJobs": false, "handoffSso": false, "resetData": false, "backupRestore": true },
  "limits": { "users": 2, "companies": 1, "aiUsdMonthly": 0.5, "sandboxMinutes": 0, "maxTokensPerRequest": 4096 },
  "ai": { "models": ["deepseek/deepseek-v4-flash", "zai/glm-5.3"], "defaultModel": "deepseek/deepseek-v4-flash" },
  "branding": { "appName": "MaghzERP", "supportUrl": "https://maghz.app/support" },
  "platform": { "consoleUrl": "https://console.maghz.app" }
}
```

- **بلا أسرار إطلاقاً**: لا `databaseUrl` ولا توكنات.
- `Cache-Control: no-store` (الحالة تتغير: تجربة → مدفوعة → موقوفة).
- عند `APP_MODE !== 'managed'` يُرجع `{ "mode": "selfhosted" }` (أو 404 في الاستضافات القديمة) → التطبيق يتبع المسار الحالي.

### 3.4 تسلسل الإقلاع في `src/main.tsx`

```
1. fetch('/api/runtime-config', { signal: timeout(3s) })
   ├─ فشل شبكي / 404 → mode = 'selfhosted' (المسار الحالي كما هو)
   ├─ mode = 'selfhosted' → المسار الحالي حرفياً
   └─ mode = 'managed' → خزّن السياق:
        ├─ status = provisioning → شاشة «جارٍ تجهيز مساحتك» + إعادة محاولة تلقائية
        ├─ status = suspended/archived → شاشة الحالة (لا تحميل قاعدة)
        ├─ status = active/trialing/past_due → completed = true (تخطّي المعالج)
        │     ثم getDbAdapter() → Relay مُدار → فحص الشركة → شاشة الدخول
        └─ فشل جلب السياق في وضع مُدار → شاشة خطأ + إعادة محاولة (Fail-Closed)
```

> مهم: في الوضع المُدار لا يُسمح بتحويل «قاعدة فارغة» إلى معالج الإعداد (`main.tsx` حالياً يعيد فتح المعالج عند `isEmptyDatabaseResult`). إن كانت القاعدة فارغة هنا فالتزويد لم يكتمل: شاشة «قيد التجهيز» وليس معالجاً.

### 3.5 قبل اكتمال الجلب

`getDbAdapter()` قد تُستدعى من مسارات مبكرة (auth store، boot probe). الحل: `ensureRuntimeContext()` مُتزامنة عبر Promise واحد (`memoized promise`) تنتظرها `acquireDbAdapter()` و`authApi.login()` و`browserAiBridge` في وضع الويب. في Electron تعيد فوراً `{ mode: 'desktop' }`.

---

## 4. طبقة قاعدة البيانات: من BYOD إلى الخادم

### 4.1 الخادم: حلّ المستأجر بدل `databaseUrl`

**الوضع الحالي:** كل إجراءات `api/_lib/relayHandler.js` (`login`, `query`, `transaction`, `migrate`, `bootstrap-users`, `reset`, `pingdb`) تقرأ `body.databaseUrl` وتبني منه Pool وتتحقق من الـ JWT ببصمة القاعدة (`dbFingerprint`).

**المطلوب:** إضافة دالة حقن في `createRelayHandler(deps)`:

```js
// api/_lib/relayHandler.js — الفكرة
const target = await resolveTarget({ body, headers, env });
// selfhosted: { url: body.databaseUrl, source: 'client' }   ← السلوك الحالي
// managed   : { url: ctx.dbUrl, tenantId: ctx.tenant.id, status, readOnly, source: 'platform' }
```

| التغيير | التفصيل |
|---------|---------|
| مصدر الرابط | في `managed`: **يُتجاهل `body.databaseUrl` تماماً** (يُحذف من الطلب أو يُرفض بـ 400 `managed-client-url-forbidden` إن أُرسل) |
| حلّ المستأجر | `req.headers.host` → تحقق من النطاق (`MANAGED_BASE_DOMAIN` أو نطاق مخصص من المنصة) → كاش 60 ثانية → `GET {PLATFORM_URL}/internal/runtime/context?host=...` |
| الحالة | `suspended`/`archived` → 403 `tenant-suspended` (أو `tenant-archived`)، `provisioning` → 423 `tenant-provisioning` |
| القراءة فقط | `readOnly: true` → `guardFor` يرفض أي عبارة غير `SELECT` (بما فيها داخل `transaction`) بـ 403 `tenant-read-only` |
| الإجراءات المحظورة | في `managed`: `migrate` و`bootstrap-users` و`pingdb` مرفوضة بـ 403 `managed-forbidden` (تُنفَّذ من المنصة وليس من المتصفح)؛ `reset` خلف علم `features.resetData` |
| الربط | الـ JWT يبقى مرتبطاً ببصمة القاعدة (`dbh`) — يعمل كما هو؛ إضافة اختيارية `tid` (معرّف المستأجر) والتحقق منه |
| الكاش | كاش في الذاكرة لكل نسخة دالة (60 ثانية) + كاش سلبي 10 ثوانٍ للرفض؛ عند 401/403 من المنصة يُبطل الكاش ويعاد الجلب مرة واحدة |
| الفشل | تعذّر الوصول للمنصة → 503 `platform-unavailable` (Fail-Closed، لا رجوع إلى رابط من العميل) |
| الأسرار | `dbUrl` يبقى في الخادم فقط؛ يُمرَّر إلى `parseDbUrl` و`getPool` ولا يدخل أي استجابة أو سجل |

**`api/db.ts`:** يبقى نحيفاً؛ يمرّر `req.headers` و`req.headers.host` إلى الـ handler. لا تغيير في العقد الخارجي للاستضافة الذاتية.

### 4.2 العميل: مصنع المحوّلات و`relayClient`

| الملف / الدالة | التغيير المطلوب |
|----------------|------------------|
| `src/core/database/adapters/index.ts` → `getDbMode()` | في `managed` تُعيد `'pg'` دائماً (تتجاهل `localStorage`) |
| نفس الملف → `acquireDbAdapter()` | **فرع مُدار أولاً** قبل PGlite: إن `isManaged()` → استخدم `relayHttpAdapter` مباشرة (لا `getActiveRemoteUrl`، لا Neon HTTP مباشر، لا PGlite، لا `probeServerDatabase`)؛ فشل الاتصال يرمي خطأً مصنّفاً (`ManagedUnavailableError` مع `code`) |
| نفس الملف → `isRelayRouteActive()` | في `managed` تُعيد `true` (لأن المسار أصبح Relay دائماً، وليس Neon HTTP) |
| `src/core/database/relayClient.ts` → `relayLogin`, `relayCall` | في `managed` لا يُرسل `databaseUrl` في الجسم؛ يضيف ترويسة `X-Maghz-Mode: managed` اختيارياً للتشخيص |
| `src/core/database/connectionVault.ts` | في `managed`: `saveRemoteConnection`/`deleteRemoteConnection` تُرجع `{ success:false, error:'managed-locked' }`؛ `getActiveRemoteUrl` تُعيد `null` (لا تُستدعى أصلاً) |
| `src/core/database/databaseSetup.ts` | لا تغيير جوهري؛ `checkDatabaseHasData` يعمل عبر المحوّل (المحلول من الخادم) |
| `src/core/database/adapters/neonHttpAdapter.ts` | لا تغيير (يبقى للاستضافة الذاتية فقط) |

**ملاحظة مهمة:** `relayHttpAdapter` الحالي يستدعي `getActiveRemoteUrl()`؟ يجب فحصه؛ إن كان كذلك تُضاف حالة `managed` تتجاوز الجلب. (راجع `src/core/database/adapters/relayHttpAdapter.ts` أثناء التنفيذ.)

### 4.3 لماذا يبقى الـ Relay هو المسار في الوضع المُدار؟

قاعدة المستأجر Neon، لكن المتصفح لا يملك رابطها ولا يجب أن يملكه. الـ Relay الحالي مبني على `pg` في الخادم ويُطبّق `relayGuard` (صلاحيات الجداول، منع DDL، منع الأعمدة الحساسة، حدود الصفوف/الحجم) — نفس العقد الأمني المطلوب. تمرير الرابط من الخادم فقط يحوّل الـ Relay من «وسيط BYOD» إلى «بوابة بيانات المستأجر» دون إعادة كتابة.

---

## 5. الإقلاع والتسجيل والدخول

### 5.1 بوابة الإقلاع (`src/main.tsx`)

| الحالة | السلوك المطلوب |
|--------|----------------|
| `selfhosted` | لا شيء يتغير |
| `managed` + `provisioning` | شاشة تجهيز + Polling كل 3 ثوانٍ لـ `/api/runtime-config` |
| `managed` + `suspended/archived` | شاشة حالة + رابط الدفع/الدعم (لا تحميل قاعدة بيانات) |
| `managed` + `active/trialing/past_due` | `completed = true` فوراً (تخطّي المعالج)، ثم مسار DB الحالي |
| `managed` + قاعدة فارغة | شاشة «قيد التجهيز» + إعادة محاولة؛ **ممنوع** فتح `OnboardingWizard` |
| `managed` + تعذّر السياق | شاشة خطأ + إعادة محاولة (Fail-Closed) |

### 5.2 تسجيل الدخول (`src/modules/auth/api.ts`)

- `authApi.login`: في `managed` يستدعي `relayLogin(undefined, username, password)` — لا `getActiveRemoteUrl()`.
- الـ JWT الناتج يبقى في `sessionStorage` (`maghzaccount-relay-token`) — لا تغيير.
- `initAuth` يبقى كما هو (يعيد بناء المستخدم من التخزين المحلي).

### 5.3 دخول سلس من لوحة التحكم (اختياري — Phase C)

**المشكلة:** المستخدم دفع في منصة التحكم ثم يضطر لإدخال كلمة مرور أخرى في التطبيق.

**الحل المقترح:**
1. منصة التحكم تصدر رمز تسليم قصير العمر (60 ثانية، لمرة واحدة) موقّعاً بمفتاح `PLATFORM_SIGNING_SECRET` يحتوي `{ tenantId, email, nonce, exp }`.
2. المتصفح يفتح `https://acme.maghz.app/#/handoff?token=...` (أو `POST /api/auth/handoff`).
3. نقطة النهاية `api/auth/handoff.ts` تتحقق من التوقيع والمهلة والـ nonce (يُستهلك في قاعدة التحكم)، ثم تبحث عن المستخدم بالبريد في قاعدة المستأجر، وتُصدر JWT جلسة بنفس آلية `issueRelayToken` (نفس البصمة والصلاحيات).
4. الواجهة تخزّن الـ JWT في `sessionStorage` وتدخل مباشرة.

- لا كلمة مرور عابرة، ولا حساب مكرر، والرمز لا يظهر في السجلات (يُستهلك فوراً).
- خلف علم `features.handoffSso`؛ عند تعطيله يبقى الدخول المحلي العادي.

---

## 6. حالة المستأجر: التفعيل والتجربة والإيقاف والقراءة فقط

**المصدر الوحيد للحقيقة هو الخادم** (Relay/بوابة AI)، والواجهة مرآة فقط.

| الحالة | الكتابة | القراءة/التصدير | AI | الواجهة | رمز HTTP |
|--------|---------|------------------|-----|---------|----------|
| `active` | مسموحة | مسموحة | حسب المحفظة | عادي | 200 |
| `trialing` | مسموحة | مسموحة | حسب رصيد التجربة | شريط عدّاد أيام + ترقية | 200 |
| `past_due` | مسموحة (فترة سماح) | مسموحة | حسب المحفظة | شريط تحذير + زر تحديث الدفع | 200 |
| `suspended` | مرفوضة | مسموحة | مرفوض | شاشة/شريط قراءة فقط + تصدير | 403 `tenant-suspended` |
| `archived` | مرفوضة | مرفوضة (البيانات أُرشفت) | مرفوض | شاشة أرشفة + تواصل | 410 `tenant-archived` |
| `provisioning` | مرفوضة | مرفوضة | مرفوض | شاشة تجهيز | 423 `tenant-provisioning` |

**التنفيذ:**
- الخادم: فحص الحالة في `relayHandler` قبل أي استعلام (من سياق المستأجر المُخزَّن مع الـ Pool)؛ `guardFor` يطبّق وضع القراءة فقط.
- الواجهة: مكوّن `ManagedStatusBanner` في `src/app/layout.tsx` يقرأ السياق، ويعرض: أيام التجربة المتبقية، `past_due`، «قراءة فقط»، وزر «إدارة الاشتراك» إلى `platform.consoleUrl`.
- عند استجابة 403 `tenant-suspended` من أي استدعاء: تُحدَّث الواجهة إلى وضع القراءة فقط (بدون إعادة تحميل).
- صفحات محظورة في `managed`: `settings/database` → إعادة توجيه إلى `settings/hosting`؛ `settings/reset` → إخفاء/تعطيل إن `features.resetData=false`.

---

## 7. الذكاء الاصطناعي المُدار

### 7.1 المبدأ وأقل تدخل ممكن

الوضع الحالي: `browserBridge` يقرأ `baseUrl` و`apiKey` من جدول `settings` (فئة `ai`) ثم ينادي:

```
POST {baseUrl}/chat/completions   (Authorization: Bearer {apiKey})
GET  {baseUrl}/models
```

هذا **نفس بروتوكول OpenAI** الذي يتحدثه AI Gateway. لذلك في الوضع المُدار:

- `baseUrl` الفعلي = `${location.origin}/api/ai`
- `apiKey` الفعلي = **رمز جلسة Relay** (JWT) وليس مفتاح مزوّد
- النموذج = من `ai.models` في سياق التشغيل (مع السماح فقط بما في القائمة)

بهذا لا تتغير `callChatCompletion` ولا `runStream` ولا منطق الأدوات/البث/الدفعات — فقط **طبقة حل الإعدادات** و**بوابة الخادم**.

### 7.2 جانب العميل (`src/modules/ai/api/browserBridge.ts`)

| الدالة | التغيير |
|--------|---------|
| `readAiSettingsFast` / `readApiKey` | في `managed`: تتجاوز قراءة جدول `settings`؛ تعيد `baseUrl = origin + '/api/ai'`، `apiKey = getRelayToken()`، `model = ctx.ai.defaultModel` |
| `readFallbackConfig` | في `managed`: تُعطَّل (لا مسار احتياطي ثانٍ) |
| `callChatCompletion` / `runStream` | لا تغيير في الجسم؛ إضافة: إذا كان `managed` و`Authorization` يحمل JWT، تُضاف ترويسة `X-Maghz-Tenant` (اختياري للتشخيص) — والتحقق من 401 → مسح الجلسة وتوجيه للدخول |
| `getConfig` | في `managed`: يعيد `AiPublicConfig` مع حقول جديدة `managed: true`, `usage: { usedUsd, allowanceUsd, periodEnd }`, `allowedModels`, ولا يعيد أي مفتاح/عنوان مزوّد |
| `saveConfig` | في `managed`: يُرجع `{ success:false, error:'managed-locked' }` |
| `testConnection` / `listModels` | في `managed`: `listModels` تنادي `/api/ai/models` (المسموح للخطة)؛ `testConnection` تعيد نجاحاً محلياً أو تُعطَّل في الواجهة |
| `startStream` | نفس المسار — البث SSE يمر عبر البوابة |
| `batch` / الأدوات / حفظ الجلسات | لا تغيير |

**حماية إضافية:** `normalizeBaseUrl` يقبل `https` أو `http` للمضيف المحلي — `location.origin` في الإنتاج `https` وفي التطوير `http://localhost`، كلاهما مقبول.

### 7.3 جانب الخادم: `/api/ai/*`

**الملفات الجديدة:**
- `api/ai/chat/completions.ts` (POST)
- `api/ai/models.ts` (GET)
- `api/_lib/managed/aiProxy.js` (المنطق المشترك: المصادقة، السياسة، المحفظة، التمرير، القياس)
- `api/_lib/managed/aiGateway.js` (عميل AI Gateway + OIDC)

**تسلسل الطلب:**

```
المتصفح → POST /api/ai/chat/completions   (Authorization: Bearer <relay JWT>)
  1. تحقق من JWT Relay (نفس توقيع/ربط relayAuth) → userId, companyId, role
  2. حلّ المستأجر من Host → status, plan, ai policy, wallet
  3. رفض إن suspended/archived أو features.ai=false  → 403
  4. تحقق من النموذج ضد ai.models و maxTokens ضد limits.maxTokensPerRequest → 400/403
  5. محفظة: authorize({tenantId, userId, model, estTokens, requestId}) → 402 quota_exceeded إن نفد
  6. أضف stream_options: { include_usage: true } للبث (لقياس التوكنات)
  7. مرّر الطلب إلى AI Gateway:
       POST {AI_GATEWAY_URL}/v1/chat/completions
       Authorization: Bearer <OIDC token الخاص بالنشر>
       (أو AI_GATEWAY_API_KEY كبديل احتياطي)
  8. أعِد البث كما هو (SSE) مع تمرير رمز الحالة
  9. عند الانتهاء: commit({requestId, usage}) → خصم المحفظة (أو تسجيل فشل)
 10. رؤوس إضافية للواجهة: X-Maghz-Ai-Remaining-Usd
```

| البند | التفصيل |
|-------|---------|
| OIDC | داخل نشرات Vercel يتوفر رمز OIDC تلقائياً (`VERCEL_OIDC_TOKEN` / `getVercelOidcToken()` من `@vercel/functions`)؛ AI Gateway يقبله بلا مفاتيح. `AI_GATEWAY_API_KEY` احتياطي للتطوير المحلي فقط |
| البث | Node runtime مع `res.write` (أو Web Streams) و`maxDuration` مناسب (القسم 11)؛ لا تُجمّع الاستجابة في الذاكرة |
| القياس | من `usage` في الاستجابة (للطلبات غير المبثوثة) ومن آخر جزء في SSE (للبث مع `include_usage`)؛ عند انقطاع البث: تسجيل تقديري وتصحيح لاحق |
| 402 | تُترجم إلى `{ error: { type: 'quota_exceeded', message } }` بصيغة OpenAI ليعرضها المتصفح كرسالة مفهومة |
| 401 | JWT منتهٍ/غير صالح → `{ error: { type: 'session_expired' } }` + مسح جلسة العميل |
| JEV | `api/jev-systemone.ts`: في `managed` يتجاهل `apiKey` من الجسم، يستخدم مفتاح المنصة (`JEV_PLATFORM_KEY`) بعد فحص الحالة والمحفظة، ويسجّل الاستهلاك (أو يُعطَّل خلف علم حتى يُنقل) |
| حدود المعدل | حد لكل مستخدم/مستأجر (ذاكرة النسخة + حد Gateway للفريق)؛ إرجاع 429 مع `Retry-After` |

### 7.4 المحفظة والحدود

- **مصدر الحقيقة:** `ai_wallet` في قاعدة التحكم؛ التطبيق لا يرى إلا `usedUsd/allowanceUsd/periodEnd` عبر `/api/runtime-config`.
- **الطبقات الدفاعية:** (1) فحص المحفظة قبل الطلب، (2) ميزانية AI Gateway على مستوى المشروع للخطط المخصصة (تُضبط من المنصة)، (3) ميزانية الفريق كسقف أخير.
- **تسامح التعطل:** إذا تعذّر `authorize` (المنصة down) → **Fail-Closed** (503 `platform-unavailable`) مع سماح محدود اختياري (كاش رصيد آخر 60 ثانية) — قرار يُضبط في `platformClient`.
- **Idempotency:** `requestId = randomUUID()` يُرسل مع authorize وcommit؛ إعادة المحاولة لا تخصم مرتين.
- **بلا تغيير:** `ai.token_budget_per_session` و`ai.rate_limit_hour` يبقيان يعملان كضوابط إضافية من إعدادات المستخدم.

### 7.5 واجهة إعدادات AI (`src/modules/ai/components/AiSettingsPage.tsx`)

| العنصر | في الوضع المُدار |
|--------|-------------------|
| نموذج المزوّد/الرابط/المفتاح/النماذج | **يُخفى بالكامل** |
| بطاقة الخطة | تُعرض: الخطة، الرصيد المتبقي، تاريخ التجديد، شريط استخدام |
| النموذج الافتراضي | قائمة منسدلة من `ai.models` (المسموح فقط) |
| النماذج الاحتياطية | تُخفى |
| مفتاح JEV | يُخفى (يُدار من المنصة) |
| زر «إدارة الخطة / شراء رصيد» | يفتح `platform.consoleUrl` |
| اختبار الاتصال | يُستبدل بعرض حالة البوابة (`GET /api/ai/models`) |

---

## 8. الحوسبة والمهام الثقيلة (مرحلة لاحقة)

لا شيء منها مطلوب لإطلاق الوضع المُدار (v1):

- التصدير الحالي (`xlsx`, `jsPDF`) يتم في المتصفح — يبقى كما هو.
- النسخ الاحتياطي (`src/core/backup/*`) يتم عبر المحوّل — يعمل، مع تعطيل الاستعادة/التصفير إذا قررت المنصة ذلك (`features.backupRestore`, `features.resetData`).
- عند الحاجة لاحقاً (استيراد Excel ضخم، دفعات AI طويلة، تقارير مجدولة): نقطة `POST /api/jobs` تستدعي منصة التحكم التي تشغّل Sandbox/Workflow وتعيد `jobId`، مع فحص استحقاق `limits.sandboxMinutes`. تُنفَّذ خلف علم `features.sandboxJobs` وتحتاج واجهة تقدّم للمهام — مرحلة D.

---

## 9. الواجهة والإعدادات والترجمة

| الموقع | التغيير |
|--------|---------|
| `src/app/layout.tsx` | إضافة `ManagedStatusBanner` أعلى المحتوى (تجربة/متأخر/قراءة فقط)؛ إخفاء عناصر القائمة المرتبطة بقاعدة البيانات عند `managed` |
| `src/app/router.tsx` | مسار `/settings/hosting` (صفحة جديدة)؛ حارس للمسارات المحظورة (`database`, `reset`) |
| `src/modules/settings/components/HostingPage.tsx` (جديد) | الخطة، الحالة، الاستخدام (AI/تخزين/مستخدمون)، تاريخ التجديد، روابط الفاتورة والدعم والترقية، زر «تصدير نسخة احتياطية» |
| `DatabaseSettingsPage.tsx` | في `managed` تُعيد التوجيه إلى `hosting` (لا تُعرض) |
| `ResetOnboardingPage.tsx` | في `managed` معطّلة إلا إذا `features.resetData` |
| `AboutPage.tsx` | رابط `version.json` الحالي مثبّت على `https://maghz-account.vercel.app/version.json` — يجب أن يصبح نسبياً `/version.json` أو من `branding` |
| `OnboardingWizard.tsx` | لا يُفتح في `managed` (الحارس في `main.tsx`)؛ يبقى للاستضافة الذاتية |
| `src/core/i18n/ar.json` + `en.json` | مجموعة مفاتيح `managed.*` جديدة (أدناه) |
| صفحة الدخول | (اختياري) اسم/شعار المستأجر من `branding` |

**مفاتيح الترجمة المقترحة (~25 مفتاحاً، تُضاف للغتين):**

```
managed.banner.trialDaysLeft
managed.banner.pastDue
managed.banner.readOnly
managed.banner.suspended
managed.banner.upgradeCta
managed.provisioning.title / desc
managed.suspended.title / desc / exportCta / supportCta
managed.archived.title / desc
managed.hosting.title / plan / status / renewsAt / usage / users / storage / aiCredits
managed.hosting.exportBackup / openConsole / support
managed.ai.title / remaining / resetsAt / model / upgrade / exhausted / sessionExpired
managed.errors.platformUnavailable / tenantSuspended / readOnly / managedForbidden / clientUrlForbidden
```

---

## 10. عقد منصة التحكم

ما يحتاجه التطبيق من منصة التحكم (الخدمات الداخلية — ليست عامة):

| العملية | الطلب | الاستجابة | ملاحظات |
|---------|-------|-----------|---------|
| سياق التشغيل | `GET {PLATFORM_URL}/internal/runtime/context?host=acme.maghz.app` | `{ tenant, dbUrl, status, readOnly, plan, features, limits, ai, branding }` | `dbUrl` سرّي؛ يُخزَّن مؤقتاً في ذاكرة الدالة فقط؛ مهلة 2 ثانية |
| تفويض AI | `POST /internal/ai/authorize` `{ tenantId, userId, model, estTokens, requestId }` | `{ allowed, remainingUsd, reservationId }` أو 402 | idempotent بـ `requestId` |
| تأكيد AI | `POST /internal/ai/commit` `{ reservationId, requestId, usage: { promptTokens, completionTokens, model } }` | `{ ok, remainingUsd }` | يُستدعى مرة واحدة (أو تسجيل فشل) |
| أحداث استخدام | `POST /internal/usage` `[{ tenantId, kind, qty, at, idempotencyKey }]` | `202` | دفعات كل 60 ثانية (اختياري v1) |
| تحقق handoff | `POST /internal/handoff/verify` `{ token }` | `{ tenantId, email }` | لمرة واحدة (nonce) |
| إنشاء مهمة | `POST /internal/jobs` `{ tenantId, userId, companyId, kind, estMinutes, payload, requestId }` | `202 { jobId, status }` أو `402/403/413` | Phase D؛ idempotent بـ `requestId`؛ يتطلب `features.sandboxJobs` و`limits.sandboxMinutes` |
| حالة مهمة | `GET /internal/jobs?jobId=&tenantId=` | `{ job }` أو `404` | Phase D؛ تُعاد فقط لمستأجرها |
| إدراج تجهيز مستأجر | `POST /internal/provisioning` `{ slug, plan?, companyName?, adminEmail?, region?, force? }` | `202 { ok, queued, jobId, jobStatus, slug, tenantId }` أو `200 alreadyActive` أو `400/409/503` | يوقّع بـ HMAC نفسه؛ يسجّل مستأجراً نائباً `provisioning` فوراً ويضعه في طابور `cp_provision_jobs` |
| حالة تجهيز مستأجر | `GET /internal/provisioning?jobId=...` أو `?slug=...` | `{ ok, job }` أو `404` | قائمة بيضاء للحالة فقط — بلا `input` أو `adminEmail` أو `error` |

**المصادقة بين التطبيق والمنصة:**
- `Authorization: Bearer {PLATFORM_SERVICE_TOKEN}` + ترويسة `X-Maghz-Timestamp` + توقيع HMAC-SHA256 للجسم بمفتاح `PLATFORM_SERVICE_TOKEN` (أو مفتاح توقيع منفصل)، نافذة 5 دقائق لمنع الإعادة.
- HTTPS فقط؛ عنوان المنصة من متغير بيئة (لا من الطلب).
- توكن الخدمة موجود فقط في متغيرات بيئة دالة Vercel — **لا** `VITE_`، ولا يصل المتصفح، ولا يُسجَّل.
- توكن Vercel (`VERCEL_TOKEN`) **لا يوضع أبداً** في مشروع التشغيل؛ يبقى في منصة التحكم وحدها.

---

## 11. متغيرات البيئة وvercel.json

| المتغير | مطلوب في | الوصف |
|---------|----------|-------|
| `APP_MODE` | managed | `managed` لتفعيل الوضع؛ غيابه = selfhosted |
| `PLATFORM_URL` | managed | عنوان منصة التحكم الداخلي (https) |
| `PLATFORM_SERVICE_TOKEN` | managed | توكن الخدمة + مفتاح توقيع الطلبات |
| `MANAGED_BASE_DOMAIN` | managed | نطاق المنصة الأساسي (مثل `maghz.app`) لاشتقاق/التحقق من النطاقات الفرعية |
| `TENANT_ID` | managed (اختياري) | تثبيت المستأجر في مشروع مخصص (للتشخيص/تسريع الحل) |
| `AI_GATEWAY_URL` | managed (اختياري) | افتراضي `https://ai-gateway.vercel.sh` |
| `AI_GATEWAY_API_KEY` | managed (تطوير فقط) | بديل عن OIDC محلياً |
| `JEV_PLATFORM_KEY` | managed (عند تفعيل JEV) | مفتاح منصة JEV |
| `PLATFORM_SIGNING_SECRET` | managed (عند تفعيل handoff) | توقيع رموز التسليم |

**`vercel.json` — إضافات مقترحة (لا تغيّر إعادة التوجيه الحالية):**

```json
{
  "functions": {
    "api/db.ts": { "maxDuration": 60 },
    "api/ai/chat/completions.ts": { "maxDuration": 300 },
    "api/runtime-config.ts": { "maxDuration": 10 }
  }
}
```

- ضع الدوال في نفس منطقة قاعدة Neon (مثلاً `fra1` مع Neon Frankfurt) عبر إعدادات المشروع/`vercel.json`.
- لا تستخدم `regions` متعددة في v1 (يزيد تعقيد الكاش).
- تأكد أن `Content-Type: text/event-stream` يمر دون Buffering من أي طبقة وسيطة.

---

## 12. الاختبارات وبوابات الجودة

| النوع | ما يُختبر | ملفات مقترحة |
|-------|-----------|---------------|
| وحدة — سياق | `selfhosted` افتراضي؛ `managed` مع حقول ناقصة يفشل؛ تحويل الحالات | `src/core/runtime/appMode.test.ts` |
| وحدة — Relay | حلّ المستأجر؛ رفض `databaseUrl` في managed؛ حظر migrate/bootstrap؛ القراءة فقط؛ 423/403/410 | `api/_lib/managed/tenantResolver.test.js`، `api/_lib/relayHandler.managed.test.js` |
| وحدة — عميل | `getDbMode`/`isRelayRouteActive`/`acquireDbAdapter` في managed لا تلمس vault/PGlite | `src/core/database/adapters/managed.test.ts` |
| وحدة — AI | توجيه baseUrl؛ إخفاء المفاتيح؛ 402/401؛ تمرير البث؛ حساب usage | `src/modules/ai/api/browserBridge.managed.test.ts`، `api/_lib/managed/aiProxy.test.js` |
| عقد | مطابقة استجابة المنصة المتوقعة (Zod/JSON Schema) | `api/_lib/managed/platformContract.test.js` |
| تكامل | Relay حقيقي + Postgres اختباري + منصة وهمية | `api/_lib/managed/relay.integration.test.js` |
| E2E | مسار managed: دخول → CRUD → AI بث → إيقاف/قراءة فقط | `e2e/managed.spec.ts` + stub منصة في `vite` |
| انحدار | كل اختبارات الوضع الذاتي الحالية بلا تعديل | `npm run preflight` + `npm run check:gates` |
| ثوابت | لا `databaseUrl` في طلبات managed (اختبار ثابت)؛ لا مفاتيح سرية في `VITE_*` | `src/core/runtime/managed.static.test.ts` |
| i18n | توازن `ar.json`/`en.json` بعد الإضافة | اختبار التوازن القائم |

---

## 13. خطة التنفيذ المرحلية

| المرحلة | المدة | المخرجات | معيار القبول |
|---------|------|----------|---------------|
| **A — الأساس** | 3–5 أيام | `appMode` + `/api/runtime-config` + `tenantResolver` + فرع managed في المحوّلات والـ Relay + تخطّي المعالج + بوابة الحالة | مستأجر تجريبي يفتح رابطه ويسجّل الدخول دون أي إعداد؛ الاستضافة الذاتية تعمل كما هي |
| **B — الذكاء الاصطناعي** | 6–8 أيام | `/api/ai/*` + المحفظة (authorize/commit) + تعديلات `browserBridge` + صفحة AI للقراءة فقط + عدّاد الاستهلاك | محادثة كاملة مع أدوات وبث تنجح؛ نفاد الرصيد يعطي رسالة ترقية؛ لا مفتاح في المتصفح |
| **C — النضج** | 5–7 أيام | القراءة فقط/الإيقاف الكامل، صفحة «الاستضافة والخطة»، تصدير، handoff SSO، JEV، لافتات، إخفاء الإعدادات، اختبارات E2E | تجربة إيقاف/تأخر سداد تعمل من الطرفين؛ فحص أمني بلا ملاحظات حرجة |
| **D — الحوسبة والحدود** | لاحقاً | `/api/jobs` (Sandbox)، فرض حدود المستخدمين/الشركات على الخادم، تعدد المناطق | يُفتح حسب حاجة الخطط الأعلى |

> الترتيب مقصود: A تجعل التطبيق «يعمل مُداراً»، B تجعله «قابلاً للبيع» (الذكاء الاصطناعي هو المنتج)، C تجعله «قابلاً للتشغيل الآلي»، D توسّع.

---

## 14. قائمة الملفات المتأثرة

### ملفات جديدة

| الملف | الدور |
|-------|-------|
| `src/core/runtime/appMode.ts` | سياق التشغيل في العميل + `isManaged()` |
| `api/runtime-config.ts` | نقطة نهاية السياق العام |
| `api/health.ts` | فحص صحة (للـ readiness probes) |
| `api/_lib/managed/config.js` | التحقق من متغيرات الوضع المُدار |
| `api/_lib/managed/platformClient.js` | عميل المنصة (توقيع، مهلة، قاطع دائرة) |
| `api/_lib/managed/tenantResolver.js` | `Host → مستأجر` + كاش |
| `api/_lib/managed/aiProxy.js` | منطق بوابة AI |
| `api/_lib/managed/aiGateway.js` | عميل AI Gateway (OIDC) |
| `api/ai/chat/completions.ts` | نقطة OpenAI-compatible للبث/الطلبات |
| `api/ai/models.ts` | قائمة النماذج المسموحة |
| `api/auth/handoff.ts` | دخول سلس من لوحة التحكم |
| `src/modules/settings/components/HostingPage.tsx` | صفحة الخطة والاستهلاك |
| `src/modules/settings/components/ManagedStatusBanner.tsx` | لافتات الحالة |
| اختبارات مطابقة للملفات أعلاه | — |

### ملفات معدَّلة

| الملف | التعديل |
|-------|---------|
| `api/_lib/relayHandler.js` | `resolveTarget`؛ تجاهل `databaseUrl` في managed؛ حظر migrate/bootstrap/pingdb؛ بوابة الحالة والقراءة فقط |
| `api/db.ts` | تمرير `host`/الترويسات؛ لا تغيير في العقد الخارجي |
| `api/_lib/relayAuth.js` | (اختياري) ادعاء `tid` والتحقق منه |
| `api/jev-systemone.ts` | فرع managed: بلا مفتاح عميل + محفظة |
| `src/main.tsx` | إقلاع غير متزامن مع السياق؛ شاشات provisioning/suspended/error |
| `src/core/database/adapters/index.ts` | `getDbMode`/`acquireDbAdapter`/`isRelayRouteActive` في managed |
| `src/core/database/relayClient.ts` | عدم إرسال `databaseUrl` في managed |
| `src/core/database/connectionVault.ts` | قفل عمليات الحفظ/التفعيل في managed |
| `src/core/database/adapters/relayHttpAdapter.ts` | تجاوز جلب الرابط المحلي في managed |
| `src/modules/auth/api.ts` | `login` بلا `getActiveRemoteUrl` في managed |
| `src/modules/ai/api/browserBridge.ts` | حل الإعدادات المُدار، `getConfig`/`saveConfig`/`listModels` |
| `src/modules/ai/types.ts` | حقول `AiPublicConfig` الاختيارية للوضع المُدار |
| `src/modules/ai/components/AiSettingsPage.tsx` | واجهة للقراءة فقط + الاستهلاك |
| `src/modules/settings/components/DatabaseSettingsPage.tsx` | تحويل إلى `hosting` في managed |
| `src/modules/settings/components/ResetOnboardingPage.tsx` | تعطيل في managed |
| `src/modules/settings/components/AboutPage.tsx` | رابط الإصدار نسبي |
| `src/app/layout.tsx` | اللافتة + عناصر القائمة |
| `src/app/router.tsx` | مسار `settings/hosting` + الحراس |
| `src/core/i18n/ar.json`, `en.json` | مفاتيح `managed.*` |
| `vercel.json` | إعدادات الدوال والمنطقة |
| `src/app/onboarding/OnboardingWizard.tsx` | لا تغيير مطلوب (يُتخطّى من `main.tsx`) |

---

## 15. ما يجب تجنّبه

| الخطأ | لماذا |
|-------|-------|
| جعل `managed` هو الافتراضي أو حذف مسار BYOD | يكسر كل المستضيفين ذاتياً والـ Electron |
| إرسال `databaseUrl` إلى المتصفح أو تخزينه في `localStorage` | يعيد ثغرة BYOD إلى منصة مُدارة |
| الاعتماد على `localStorage` لتحديد الوضع | قابل للعبث؛ الوضع قرار خادم |
| استخدام `VERCEL_TOKEN` داخل مشروع التشغيل | أكبر سطح هجوم ممكن؛ يبقى في منصة التحكم |
| بناء نسخة مختلفة لكل مستأجر (`VITE_TENANT`) | يضاعف البناء والاختبار؛ السياق وقت التشغيل |
| تطبيق الحدود في الواجهة فقط | يمكن تجاوزها بطلبات مباشرة |
| إعادة كتابة `browserBridge` أو مسار البث | لا حاجة؛ توجيه `baseUrl` يكفي |
| لمس `electron/` أو `aiHandler.js` أو `electronPgAdapter` | خارج النطاق ومخاطرة انحدار عالية |
| نسيان `i18n` أو كسر توازن `ar/en` | يكسر بوابات المشروع |
| إسقاط الوضع المُدار إلى PGlite عند فشل السياق | يخلق «قاعدة فارغة» ويوهم المستخدم بفقدان بياناته |

---

## 16. قرارات مطلوبة قبل البدء

1. **حدود الكتابة عند الإيقاف:** هل `suspended` = قراءة + تصدير فقط (المقترح)، أم إيقاف كامل مع صفحة واحدة؟
2. **`past_due`:** كم يوم سماح قبل التحويل إلى قراءة فقط؟ (المقترح 5 أيام)
3. **JEV:** يُدار عبر المنصة في v1 أم يُعطَّل مؤقتاً؟
4. **SSO handoff:** نبدأ به في Phase C أم نكتفي بالدخول المحلي أولاً؟
5. **الاستعادة/التصفير في الوضع المُدار:** تصدير فقط أم يُسمح للمدير بالاستعادة والتصفير؟
6. **النطاق المخصص:** هل يظهر اسم المستأجر/شعاره في صفحة الدخول (branding) أم يبقى هوية MaghzERP موحدة؟
7. **فرض حدود المستخدمين/الشركات:** واجهة فقط في v1 أم رفض على الخادم منذ البداية؟ (المقترح: الخادم في Phase D، والواجهة في B)
8. **اسم متغير الوضع:** `APP_MODE=managed` كما في هذه الخطة أم تفضيل آخر (مثل `EDITION`/`DEPLOYMENT_MODE`)؟

---

## 17. مراجع داخلية

- الدراسة الكاملة: `docs_dev/vercel-platform/STUDY.md` (والنسخة `STUDY.html`)
- دليل الوكلاء: `AGENTS.md` (قواعد TypeScript، i18n، قاعدة البيانات الواحدة)
- طبقة البيانات: `src/core/database/adapters/index.ts`، `connectionVault.ts`، `relayClient.ts`، `databaseSetup.ts`
- الـ Relay: `api/db.ts`، `api/_lib/relayHandler.js`، `api/_lib/relayGuard.js`، `api/_lib/relayAuth.js`
- الإقلاع: `src/main.tsx`، `src/app/emptyDb.ts`، `src/app/onboarding/OnboardingWizard.tsx`
- المصادقة: `src/modules/auth/api.ts`
- الذكاء الاصطناعي: `src/modules/ai/api/browserBridge.ts`، `src/modules/ai/api/index.ts`، `src/modules/ai/api/providers.ts`، `src/modules/ai/types.ts`، `src/modules/ai/components/AiSettingsPage.tsx`، `api/jev-systemone.ts`
- الإعدادات: `src/modules/settings/components/DatabaseSettingsPage.tsx`، `ResetOnboardingPage.tsx`، `AboutPage.tsx`، `src/app/layout.tsx`، `src/app/router.tsx`
- النشر: `vercel.json`، `vite.config.ts`
- التوثيق الخارجي: توثيق Vercel for Platforms وAI Gateway وSandbox وNeon (روابط في القسم 20 من `STUDY.md`)

---

## 18. حالة التنفيذ على الفرع Managed-dev

> آخر تحديث: 22 ديسمبر 2026 — الفرع `Managed-dev`، والاستضافة الذاتية وسطح المكتب لم يُمسّا (كل الفروق خلف `isManaged()` أو `APP_MODE=managed`).

### 18.1 المراحل المكتملة

| المرحلة | الحالة | أبرز الملفات |
|---------|--------|--------------|
| **A — الأساس** | ✅ مكتملة | `api/_lib/managed/{config,platformClient,tenantResolver,runtime}.js`، `api/runtime-config.ts`، `api/health.ts`، `api/_lib/relayHandler.js` (فرع managed)، `src/core/runtime/appMode.ts`، `src/main.tsx` |
| **B — الذكاء الاصطناعي** | ✅ مكتملة | `api/_lib/managed/{aiGateway,aiProxy}.js`، `api/ai/chat/completions.ts`، `api/ai/models.ts`، `api/jev-systemone.ts` (فرع managed)، `src/modules/ai/api/browserBridge.ts`، `src/modules/ai/components/ManagedAiSettingsView.tsx` |
| **C — النضج** | ✅ مكتملة | لافتات الحالة (`ManagedStatusBanner`)، صفحة «الاستضافة والخطة» (`HostingPage`)، إخفاء إعدادات DB/AI، **دخول سلس Handoff SSO**، **JEV مُدار + بطاقة اختبار**، **E2E managed**، **اختبار عقد المنصة**، **بوابة ثوابت ثابتة** |
| **D — الحوسبة والحدود** | 🟡 جزئياً (الخادم) | فرض حدود المستخدمين/الشركات في الـ Relay، `POST/GET /api/jobs` خلف `features.sandboxJobs` + `limits.sandboxMinutes`، عقد `/internal/jobs` في مرجع المنصة — راجع 18.4 |

### 18.2 إضافات المرحلة C (هذا التسليم)

| المكوّن | الملفات | الوصف |
|---------|---------|-------|
| **Handoff SSO — الخادم** | `api/_lib/managed/handoff.js` (+ `handoff.d.ts`)، `api/auth/handoff.ts` | `POST /api/auth/handoff` يتحقق من رمز موقّع أحادي الاستخدام عبر `platform.verifyHandoff`، **ويربطه بمستأجر الـ Host** (رمز مستأجر آخر = 401)، ثم يبحث عن المستخدم النشط بالبريد ويُصدر JWT للـ Relay بنفس عقد الدخول العادي. الحالات: 423 تجهيز، 410 مؤرشف، 403 الخطة لا تتضمن `handoffSso`، 401 رمز غير صالح/مستخدم غير موجود. |
| **Handoff SSO — العميل** | `src/modules/auth/handoff.ts`، `src/main.tsx`، `src/modules/auth/components/LoginPage.tsx` | التقاط الرمز من `?handoff=` **عند تحميل الوحدة قبل تركيب الـ Router** (حتى لا يفقده تحويل `ProtectedRoute` إلى `/login`)، ثم إزالته من الرابط فوراً (`history.replaceState`). التبادل يتم فقط في `managed` ومع `features.handoffSso === true`. إصلاح بوابة الإقلاع: شاشة «قيد التجهيز» لا تظهر قبل تسجيل الدخول (لا Relay Token بعد). |
| **JEV مُدار** | `src/modules/ai/jev/jevConfig.ts`، `jevClient.ts`، `ManagedAiSettingsView.tsx`، `jevManaged.test.ts` | لا مفاتيح في المتصفح: `apiKey` = JWT الـ Relay، والخادم يستبدله بـ `JEV_PLATFORM_KEY`. تعطيل `setJevSetting` في managed (`managed-locked`). **ممنوع السقوط إلى SDK المباشر** عند فشل الـ Relay. بطاقة «مساعد JEV (TypeSafe)» في إعدادات AI تظهر فقط عند `features.jev === true` مع زر اختبار. |
| **E2E managed** | `e2e/managed.spec.ts`، `e2e/vite-e2e-managed-plugin.ts`، `vite.e2e.config.ts` | 11 اختباراً على الـ Relay و`handoff` الحقيقيين مع منصة وهمية تُفعَّل بترويسة `x-e2e-managed` وكوكي `e2e_managed` (تُلغي شيم `window.electronAuth` كي يسلك الدخول مسار الـ Relay). تغطي: التجهيز/الأرشفة/تعذّر المنصة، الدخول، صفحة الاستضافة، إعادة توجيه `settings/database`، إعدادات AI (رصيد، بلا حقول مفاتيح، اختبار البوابة، اختبار JEV)، handoff صالح/غير صالح، لافتة الإيقاف، والتجربة المجانية. |
| **مرجع منصة التحكم** | `docs_dev/vercel-platform/control-plane/{controlPlane.mjs,server.mjs,README.md}` | تنفيذ مرجعي بلا تبعيات للنقاط الخمس الداخلية (§10): التحقق من التوقيع HMAC ونافذة 5 دقائق، سياق المستأجر، محفظة hold/settle، idempotency، أحداث استخدام 202، ورموز handoff أحادية الاستخدام. يعمل محلياً: `node docs_dev/vercel-platform/control-plane/server.mjs`. |
| **اختبار العقد** | `api/_lib/managed/platformContract.test.js` | 20 اختباراً يشغّل خادم HTTP حقيقياً لمرجع المنصة مع `createPlatformClient`/`createTenantResolver` الفعليين: شكل السياق وقبوله في `normalizeContext`، الإيقاف = قراءة فقط، idempotency للـ authorize/commit، 402/403/400، الاستخدام 202 مع إزالة التكرار، handoff (صالح/منتهٍ/مُعاد/مستأجر خاطئ/مُعدَّل)، ورفض التوقيع/الترويسة/الطابع الزمني. |
| **بوابة الثوابت** | `src/core/runtime/managed.static.test.ts` | 26 تأكيداً ثابتاً: لا أسرار خادم في `src/`، لا `VITE_*` لسر، لا استدعاء `/internal/*` من المتصفح، عدم إرسال `databaseUrl` في managed، `/api/runtime-config` بلا `dbUrl`، حظر `migrate`/`bootstrap-users`، عدم سقوط JEV إلى SDK المباشر، والتقاط رمز handoff قبل الرسم. |

### 18.3 إضافات المرحلة D (هذا التسليم)

| المكوّن | الملفات | الوصف |
|---------|---------|-------|
| **فرض حدود الخطة على الخادم** | `api/_lib/managed/limits.js`، `api/_lib/relayHandler.js`، `limits.test.js` | في الوضع المُدار يرفض الـ Relay أي `INSERT INTO users` / `INSERT INTO companies` / `INSERT INTO branches` يتجاوز `limits.users` / `limits.companies` / `limits.branches` بالرمز `403 plan-limit-reached` (`limit`, `max`, `current`) — بما في ذلك الصيغة المقتبسة `"branches"` و`"public".users`. العدّ يتم داخل نفس المعاملة بعد `LOCK TABLE … IN SHARE ROW EXCLUSIVE MODE` (يمنع تسرّب طلبين متزامنين فوق الحد)، ويعمل على مساري `query` و`transaction`. غياب الحد = بلا حد، والاستضافة الذاتية لا تمرّ بهذا الفحص إطلاقاً. |
| **رسالة ترقية في الواجهة** | `src/core/i18n/translate.ts`، `src/modules/auth/api.ts`، `src/core/api/company.ts`، `src/core/database/adapters/relayHttpAdapter.ts`، `managed.limits.*` | `translate()` غير-هوك للوحدات النقية؛ `relayHttpAdapter` يمرّر `code` إلى `errorCode`؛ `createUser`/`createCompany` يحوّلان `plan-limit-reached` إلى رسالة عربية/إنجليزية توجّه لصفحة «الاستضافة والخطة». |
| **المهام الخلفية `/api/jobs`** | `api/_lib/managed/jobs.js` (+ `jobs.d.ts`)، `api/jobs.ts`، `vercel.json`، `jobs.test.js`، `src/core/runtime/jobsClient.ts` (+ اختباره) | `POST /api/jobs` `{ kind, payload?, estMinutes?, requestId? }` يتحقق من الجلسة (JWT مربوط بقاعدة المستأجر)، حالة المستأجر (423/410/403)، `features.sandboxJobs === true` (وإلا `403 sandbox-disabled`)، الصلاحية حسب النوع (`ai-batch→ai.use`، `excel-import→inventory.create`، `report-export→reports.export`)، و`limits.sandboxMinutes` (وإلا `403 plan-limit-reached`)، ثم يستدعي المنصة ويعيد `202 { jobId, status }`. `GET /api/jobs?jobId=` يعيد حالة المهمة لمستأجرها فقط. المستأجر/المستخدم/الشركة تُؤخذ من الخادم لا من الجسم. عميل المتصفح `jobsClient.ts` يوفّر `submitJob`/`getJobStatus`/`waitForJob` (يتطلب `isManaged()` و`features.sandboxJobs`). |
| **عقد المنصة للمهام** | `docs_dev/vercel-platform/control-plane/controlPlane.mjs`، `platformClient.js` | `POST /internal/jobs` (idempotent بـ `requestId`، رفض تجاوز الاستحقاق 402، حد حجم الحمولة 32KB → 413) و`GET /internal/jobs?jobId=&tenantId=` (404 لمستأجر آخر). |
| **اختبار تكامل حقيقي** | `api/_lib/managed/relay.integration.test.js` | يشغّل Relay الحقيقي على PostgreSQL محلي بقاعدة مؤقتة تُنشأ وتُحذف تلقائياً: دخول PBKDF2 حقيقي → JWT → استعلامات/معاملات فعلية، عزل التوكن بين قواعد البيانات، حدود المستخدمين/الشركات على SQL حقيقي مع القفل، القراءة فقط للموقوف، 410/423، وحظر migrate/bootstrap/reset. يُتخطّى تلقائياً إذا لم يتوفر PostgreSQL. |
| **مرجع التزويد الآلي** | `docs_dev/vercel-platform/control-plane/provisioner.mjs`، `provisioner.test.js` | تنفيذ خطوات STUDY §6.2 بمحوّلات قابلة للحقن (Neon/Vercel/الترحيلات/الإشعار): الخطط المشتركة تنشئ قاعدة + ترحيلات + تسجيل فقط، والمخصصة تضيف مشروع Vercel + متغيرات بيئة (بلا `DATABASE_URL`) + نطاق + نشر بانتظار `READY` + ميزانية AI. Idempotent بالبحث بالاسم، تعويض عكسي عند الفشل (يحذف ما أنشأه التشغيل فقط)، استئناف المستأجر `failed`، دمج الطلبات المتزامنة، وإخفاء الأسرار من سجلات التشغيل. أُضيفت لمرجع المنصة `registerTenant/updateTenant/getTenant/findTenantBySlug/findTenantByHost`. |
| **تحديث اختبار العقد والبوابة** | `platformContract.test.js` (23 اختباراً)، `managed.static.test.ts` (28 تأكيداً) | تغطية `/internal/jobs` في العقد، وتثبيت حدود الخطة وبوابة المهام في البوابة الثابتة. |
| **محوّلات HTTP الحقيقية (Neon + Vercel)** | `docs_dev/vercel-platform/control-plane/adapters.mjs`، `api/_lib/managed/adapters.test.js`، `provisioner.mjs` | `createNeonAdapter` فوق Neon API v2 (`GET /projects` بمطابقة اسم تامة، `POST /projects` ثم انتظار `GET /operations/{id}` حتى `finished`، `DELETE /projects/{id}`) و`createVercelAdapter` فوق Vercel REST (`GET /v9/projects/{name}` مع 404 = غير موجود، `POST /v11/projects`، `POST /v10/projects/{id}/env?upsert=true` مع فشل عند `failed`، `POST /v10/projects/{id}/domains`، `POST /v13/deployments` بدمج `deploymentSpec`، `GET /v13/deployments/{id}`، `PUT /ai-gateway/budgets`، `DELETE /v9/projects/{id}`). `teamId` في الاستعلام، توكنات Bearer لا تُسجَّل، مهلة لكل طلب (`AbortController`) ومهلة لعمليات Neon، و`fetchImpl` قابل للحقن. `provisioner` يمرّر `name: project.name` للنشر. الاختبار (11 اختباراً) يشغّل المحوّلين فوق ناقل HTTP وهمي، بما فيه تدفق تزويد كامل بالمحوّلين الحقيقيين يثبّت تسلسل الطلبات ومفاتيح البيئة (بلا `DATABASE_URL`). |
| **تخزين منصة التحكم في PostgreSQL** | `docs_dev/vercel-platform/control-plane/store.mjs`، `controlPlane.mjs`، `server.mjs`، `provisioner.mjs`، `controlPlaneStore.test.js` | استخراج كل الحالة القابلة للتغيير إلى واجهة مخزن: `createMemoryStore` (متزامن — الاختبارات/العرض) و`createPgStore({ pool })` (PostgreSQL، معاملات ذرية). الجداول `cp_tenants` (البيانات في `data` jsonb + `slug`/`domains` للفهرسة)، `cp_wallets`، `cp_reservations`، `cp_usage_events`، `cp_handoff_nonces`، `cp_jobs` (مع `payload`)؛ `ensureControlPlaneSchema` يطبّق DDL idempotent. حجز الرصيد `SELECT … FOR UPDATE` على المحفظة، والتكرار عبر قيود `UNIQUE` (`request_id`، `idempotency_key`، `nonce`) — فالحالة تبقى بعد إعادة التشغيل والطلبات المتزامنة آمنة عبر العمليات. منطق العمل (تسعير، تحقق، HMAC، توقيع handoff) واحد للحالتين؛ الدوال المُصدَّرة تُرجع القيمة مع الذاكرة و`Promise` مع PostgreSQL و`provisioner` ينتظرها. `server.mjs` يستخدم `CONTROL_PLANE_DATABASE_URL` عند توفره (مع بذر المستأجرين الناقصين فقط) وإلا الذاكرة. الاختبار (10: 3 لمخزن الذاكرة + 7 تكامل على PostgreSQL حقيقي بقاعدة مؤقتة): بقاء المستأجرين/الفهارس بعد إعادة التشغيل، حجز/تسوية عبر نسختين، ذرّية الحجوزات المتزامنة، إزالة تكرار الاستخدام وnonces، المهام، وتزويد كامل عبر `provisioner` (نجاح/فشل/استئناف). |
| **عامل تنفيذ المهام (Job Worker)** | `docs_dev/vercel-platform/control-plane/worker.mjs`، `store.mjs` (`claimNextJob`/`completeJob`)، `server.mjs`، `jobWorker.test.js` | تنفيذ مهام `/internal/jobs` بعد تسجيلها `queued`: `claimNextJob` (queued → running) ثم `handlers[kind](job)` (يستلم `payload`) ثم `completeJob` (completed/failed). في PostgreSQL الحجز بعبارة `UPDATE … FOR UPDATE SKIP LOCKED LIMIT 1 RETURNING *` ذرية عبر العمّال/العمليات، و`completeJob` يشترط `status='running'` (لا إكمال مزدوج) ويرفض الحالات غير المعروفة. مقاول مفقود أو خطأ أو تجاوز `timeoutMs` → `failed` مع الرسالة في `job.error` دون ترك أي مهمة `running`؛ الاستماع للأحداث معزول. `start()/stop()` حلقة استقصاء (مع `concurrency` و`pollMs`) و`runOnce()`/`drain()` للاستدعاء المباشر/Cron. `createDemoHandlers()` مقاولات فورية `{ simulated: true }` لعارض الخدمة المحلي (`CONTROL_PLANE_WORKER=1`). الاختبار (9: 6 للذاكرة + 3 على PostgreSQL حقيقي): الترتيب والمقاول المفقود/الخطأ/المهلة و`start/stop` ومسار HTTP، و6 مهام عبر عاملين متزامنين تُنفَّذ كل واحدة مرة واحدة، وتخطّي صف مقفول بـ `SKIP LOCKED`، وبقاء النتائج/الفشل عبر نسخ المنصة. |
| **واجهة تقدّم المهام في التطبيق** | `src/modules/settings/components/ManagedJobsCard.tsx` (+ اختبارها)، `HostingPage.tsx`، `managed.jobs.*` في `ar.json`/`en.json`، `e2e/vite-e2e-managed-plugin.ts`، `e2e/managed.spec.ts`، `managed.static.test.ts` | بطاقة «المهام الخلفية» في صفحة «الاستضافة والخطة» تظهر فقط عند `features.sandboxJobs === true`، وتستدعي `submitJob`/`getJobStatus` من `jobsClient.ts` (JWT الجلسة يُرفق تلقائياً، بلا وصول مباشر للمنصة من المتصفح). اختيار نوع المهمة (`ai-batch`/`excel-import`/`report-export`)، مدة متوقعة، وحمولة JSON اختيارية؛ استعراض الحالة (`queued`/`running`/`completed`/`failed`/`canceled`) مع النتيجة أو رسالة الخطأ، تحديث يدوي، إزالة/مسح المنتهية، واستئناف تتبّع المهام بعد إعادة التحميل عبر `localStorage`. استقصاء تلقائي للمهام النشطة يتوقف عند الحالة النهائية، وتُعرض `limits.sandboxMinutes` في بطاقة حدود الاستخدام. الاختبار (10: إخفاء عند تعطيل الميزة، الإرسال، التحقق من JSON والمدة، رفض الخادم، الاستقصاء حتى الاكتمال، الفشل، الاستعادة، `unknown-job`) + اختبار E2E فعلي يمرّ عبر `createJobsHandler` وخدمة منصة محلية موقّعة بـ HMAC وعامل مهام بذاكرة (محوّل `createDemoHandlers`). |

| **مقاولات تنفيذ فعليّة عبر Vercel Sandbox** | `docs_dev/vercel-platform/control-plane/handlers.mjs`، `server.mjs`، `api/_lib/managed/sandboxHandlers.test.js` | `createSandboxHandlers({ createSandbox })` يوفّر مقاولات حقيقية للأنواع الثلاثة داخل microVM معزول (`@vercel/sandbox` يُحمّل كلياً عبر `createVercelSandboxAdapter`)، مع `CONTROL_PLANE_JOB_HANDLERS=sandbox` في `server.mjs`. سكربتات مشغّل ثابتة (لا تُبنى من بيانات المستأجر) تقرأ `input.json` وتنفّذ: `ai-batch` (≤200 عنصر عبر AI Gateway)، `excel-import` (≤20,000 صف مع التحقق من `required`)، `report-export` (CSV/JSON/HTML بحد 2MB). أمان وتكلفة: لا أسرار أو روابط قاعدة بيانات داخل الـ Sandbox، `networkPolicy` مقيدة لكل نوع، `persistent: false`، مدة الجلسة من `estMinutes` بسقف `maxSessionMs`، `vcpus` بسقف `maxVcpus`، و`stop()` دائماً في `finally` مع إعادة `activeCpuDurationMs`/`networkTransfer` في `job.result.usage` لاحتساب الاستحقاق. الاختبار (10: تنفيذ سكربتات المشغّل الحقيقية بـ Node أمام بوابة AI محلية، المحوّل، السقوف وعدم تسريب الأسرار، رفض المدخلات، `exitCode`/مخرجات غير صالحة مع إيقاف آمن، وتكامل مع `createJobWorker`). |
| **احتساب دقائق الحوسبة (Compute Usage Metering)** | `docs_dev/vercel-platform/control-plane/computeUsage.mjs`، `worker.mjs` (`meterJob`)، `store.mjs` (`getComputeUsage`)، `controlPlane.mjs`، `jobs.js`، `HostingPage.tsx`، `api/_lib/managed/computeUsage.test.js` | `handlers.mjs` يعيد `job.result.usage.activeCpuDurationMs` و`computeUsage.mjs` يحوّله إلى دقائق حوسبة قابلة للفوترة: أساس الاحتساب `activeCpuDurationMs` (الأدق) ثم زمن الحائط `finishedAt - startedAt` عند الفشل/المهلة قبل التقرير (الحوسبة استُهلكت فعلاً)، والتقريب لأعلى بحد أدنى دقيقة واحدة (`max(1, ceil(ms/60000))`). الحفظ في `cp_usage_events` بنوع `sandbox.compute` ومفتاح idempotency `sandbox.compute:<jobId>`، فلا تُحتسب مهمة مرتين حتى مع عاملين متوازيين. `createJobWorker({ meterJob })` يفرض الخصم بعد `completeJob` ويُغلّف أخطاء الخصم بعزل تام (`meterErrors` + حدث `job-meter-error` دون قلب حالة المهمة). بوابة `/internal/jobs` ترفض تجاوز السقف الشهري (`usedMinutes + estMinutes > limits.sandboxMinutes` → `402` برمز `sandbox_minutes_quota`) وتُرجع `/internal/runtime/context` الحقل `usage.sandbox` (`usedMinutes/limitMinutes/remainingMinutes/period`)، فيترجمه `/api/jobs` إلى `403 plan-limit-reached` مع `current` وتعرضه بطاقة حدود الاستخدام بصفحة «الاستضافة والخطة». مفعّل افتراضياً في `server.mjs` (`CONTROL_PLANE_METER_JOBS=0` لإيقافه). الاختبار (7: 5 للذاكرة وبوابة HTTP الحقيقية `/api/jobs` + 2 على PostgreSQL حقيقي للتخزين المتقاطع ومنع الخصم المزدوج). |
| **تقدّم التجهيز الحي وشاشة التجهيز خطوة بخطوة** | `docs_dev/vercel-platform/control-plane/provisioner.mjs`، `controlPlane.mjs`، `api/_lib/managed/tenantResolver.js`، `src/core/runtime/appMode.ts`، `src/app/ManagedScreens.tsx`، `managed.provisioning.*` في `ar.json`/`en.json`، `provisioningProgress.test.js`، `ManagedScreens.test.tsx`، `e2e/vite-e2e-managed-plugin.ts`، `e2e/managed.spec.ts` | **إصلاح خلل حقيقي:** كان المستأجر قيد التجهيز (بلا `dbUrl` بعد) يسقط في `normalizeContext` → `502 platform-bad-response` → شاشة خطأ الإقلاع (`ManagedBootErrorScreen`) بدلاً من `ManagedProvisioningScreen`، فيصبح استطلاع الـ3 ثوانٍ بلا معنى. الآن: (1) `provisioner` يحفظ لقطة تقدّم خالية من الأسرار في `tenant.provisioning` قبل كل خطوة وبعدها وعند الفشل (`status='failed'`) وبعد التفعيل؛ (2) `/internal/runtime/context` يُرجع `dbUrl: tenant.dbUrl \|\| ''` و`provisioning` بقائمة بيضاء (`state`, `currentStep`, `completedSteps`, `failedStep`, `plannedSteps`, `startedAt`, `finishedAt`)؛ (3) `tenantResolver` يسمح بغياب `dbUrl` **فقط** لحالة `provisioning` (ويبقى `502` لغيرها)، ويمرّر `provisioning` منقّحاً في `publicRuntimeContext` (دون `dbUrl`)، ويتخطّى الكاش للمستأجرين قيد التجهيز ليظهر التحديث فوراً؛ (4) الأمان مضمون لأن جميع مستهلكي `resolveHost` الستة يرفضون `provisioning` قبل لمس `dbUrl` (مُختبر: Relay يعيد `423` بلا أي اتصال قاعدة بيانات)؛ (5) شاشة `ManagedProvisioningScreen` تعرض شريط نسبة مئوية (`done / total (%)`)، وخطوات مترجمة بأيقونات حالة، وحالة فشل (`failedTitle`/`failedDesc`) مع رابط الدعم وزر إعادة المحاولة. الاختبارات: `provisioningProgress.test.js` (5 اختبارات تكامل تشمل Relay ومنصة HTTP حقيقية) + `ManagedScreens.test.tsx` (4 اختبارات UI بالعربية والإنجليزية وحالة الفشل) + تحديث اختبار E2E للتجهيز. |

| **ربط مهام التصدير والاستيراد ببيانات المستأجر الفعلية** | `docs_dev/vercel-platform/control-plane/tenantDataBridge.mjs`، `handlers.mjs`، `server.mjs`، `api/_lib/managed/jobs.js`، `ManagedJobsCard.tsx`، `ar.json`/`en.json`، `api/_lib/managed/tenantDataBridge.test.js` | الجسر يعمل **خارج** الـ Sandbox (الذي يبقى `networkPolicy: 'deny-all'` وبلا أي أسرار أو رابط DB). للتصدير: `payload.dataset` من قائمة بيضاء ثابتة (`sales-invoices`, `customers`, `products`) يُقرأ من قاعدة المستأجر بمعاملة `BEGIN READ ONLY` و`statement_timeout` ومرشحات تاريخ اختيارية ومحدود دائماً بـ `job.companyId` من الجلسة (مع `truncated` وتحويل الأرقام)، ثم يُرسل للـ Sandbox لتنسيق CSV/JSON/HTML — فيتجاوز قيد حجم حمولة الطلب (32KB) بأمان. للاستيراد: `payload.entity` (`products` بصلاحية `inventory.create` أو `customers` بصلاحية `sales.create` في `jobs.js`) مع تطبيع الأسماء وتجاهل `company_id` من الصفوف؛ الافتراضي الآمن `dryRun: true` (تحقق فقط بلا كتابة)، وعند `dryRun: false` يكتب الجسر الصفوف التي أجازها الـ Sandbox خارج microVM في معاملة واحدة ذرية (`ROLLBACK` عند أي خطأ) مع فحص `companyId` في `companies`، وصلاحيات الأنواع، والتكرار (`error` افتراضي أو `skip` بإحصاء `skipped`). يُعاد فحص حالة المستأجر وقت التنفيذ (رفض الموقوف/المؤرشف) وتُنقّى الأخطاء من روابط الاتصال، وزر «إدراج مثال» في بطاقة المهام يملأ قالباً لكل نوع. |
| **واجهة Console لإدارة الخطط والاشتراكات للمشغّل** | `docs_dev/vercel-platform/control-plane/console.mjs`، `store.mjs` (`listTenants`)، `server.mjs`، `api/_lib/managed/console.test.js` | واجهة عربية RTL بلا تبعيات خارجية على `GET /console` مع نقاط `/console/api/*` محمية برمز مشغّل مستقل `CONTROL_PLANE_CONSOLE_TOKEN` (24+ حرفاً، `Authorization: Bearer` بمقارنة ثابتة الزمن، fail-closed بـ `503` عند غيابه، رفض التوكن في الرابط أو `Origin` متقاطع `403`، وبلا CORS). HTML برأس CSP صارم (`default-src 'none'`...) وبلا أي بيانات داخله. النقاط: `overview` (بيانات منقّحة بقائمة بيضاء بلا `dbUrl` — فقط `dbConfigured`، ومحفظة الرصيد الفعلية ودقائق الحوسبة)، تغيير الخطة من كتالوج خطط (افتراضي أو `CONTROL_PLANE_PLANS`) مع مزامنة `limits`/`features` وخيار مزامنة سقف رصيد AI مع الحفاظ على `usedUsd` وعدم إلغاء إيقاف الحساب تلقائياً، تغيير الحالة (`activate`/`suspend`/`extend_trial` بأيام أو تاريخ مستقبلي)، وشحن/تعديل رصيد المحفظة ضمن حدود آمنة دون تغيير المستهلك. التعديلات ذرية في PostgreSQL وتنعكس فوراً في `/internal/runtime/context` الموقّع وحجز رصيد AI الفعلي، مع تسجيل `lastAdminChange` وسجل تدقيق. |
| **التحقق من `@vercel/sandbox` الحقيقية وحزمة نشر مستقلة** | `docs_dev/vercel-platform/control-plane/package.json`، `smoke-sandbox.mjs`، `api/_lib/managed/sandboxSdkContract.test.js` | تثبيت الحزمة الفعلية (`@vercel/sandbox` بإصدار `5.4.1`) في مجلد معزول والتحقق من توافق `createVercelSandboxAdapter` مع نوعياتها ومخططات Zod الفعلية. أُضيف `package.json` مستقل لخدمة المنصة في `control-plane/` يضم `@vercel/sandbox` و`pg` (تُثبَّت هناك فقط ولا تدخل حزمة سطح المكتب). اختبار `sandboxSdkContract.test.js` يشغّل فئة `Sandbox` الحقيقية فوق ناقل `fetch` محاكي (مخططات Zod الحقيقية، NDJSON، وأرشيف ملفات `application/gzip` مفكوك بالفحص) ويثبت إرسال `networkPolicy` و`persistent:false` ورفع `run.mjs`/`input.json` وقراءة النتيجة واستخراج `activeCpuDurationMs` وخصمها وإيقاف الجلسة حتى عند الفشل. أما التشغيل الحي على حساب Vercel فيتم عبر `node smoke-sandbox.mjs` بعد توفير `VERCEL_OIDC_TOKEN` أو الثلاثية `VERCEL_TOKEN`+`VERCEL_TEAM_ID`+`VERCEL_PROJECT_ID` (تبيّن من مصدر الحزمة أن `VERCEL_TOKEN` وحده لا يكفي خارج Vercel). |

| **طابور التجهيز الخلفي المتين + نقطة `/internal/provisioning` + ربط Console بالتجهيز** | `docs_dev/vercel-platform/control-plane/provisionQueue.mjs`، `store.mjs` (`cp_provision_jobs`)، `provisioner.mjs` (`plannedStepsForPlan` + رفض `suspended/archived`)، `controlPlane.mjs` (`/internal/provisioning` POST/GET + `setProvisioningService`)، `server.mjs`، `console.mjs`، `api/_lib/managed/tenantResolver.js`، `api/_lib/relayHandler.js`، `api/_lib/managed/{aiProxy,jobs,handoff}.js`، `src/core/runtime/appMode.ts`، `src/main.tsx`، `src/app/ManagedScreens.tsx`، `api/_lib/managed/provisioningQueue.test.js` | ينفّذ `provisionTenant` في طابور مستقل دائم (`cp_provision_jobs`) بمعزل تام عن `cp_jobs` (فلا تظهر مهام التجهيز في `GET /internal/jobs` ولا تُحاسَب دقائق Sandbox عليها): (1) **مستأجر نائب فوري:** يُسجَّل/يُحدَّث المستأجر `status: 'provisioning'` مع لقطة تقدّم `plannedSteps` (من `plannedStepsFor` المشتركة) قبل الإدراج، فيحلّ `acme.<baseDomain>` عبر `findByBaseDomain` فوراً بـ `200` و`status: 'provisioning'` ويعرض `ManagedProvisioningScreen` من أول ثانية بدل `404`؛ (2) **idempotency على مستوى PostgreSQL:** فهرس فريد جزئي `cp_provision_jobs_active_slug_idx` على `(slug) WHERE status IN ('queued','running')` يمنع تعدّد المهام النشطة لنفس النطاق حتى مع إنتاج متزامن من عمليات API مختلفة (والخاسر في السباق يحصل على المهمة القائمة `duplicate: true`)، ويسمح بصف جديد بعد اكتمال السابق؛ وعلى المستأجر النشط `alreadyActive` بلا إعادة تنفيذ ما لم يُمرَّر `force: true`، وعلى الموقوف/المؤرشف `409` بلا إحياء؛ (3) **عامل خلفي متين:** حجز ذرّي `FOR UPDATE SKIP LOCKED` مع إيجار `lease_until` يستعيد المهام العالقة عند تعطّل العامل، وإعادة محاولة تلقائية بتراجع أسي (`run_after` و`requeueProvisionJob`) تبقي المستأجر في `provisioning` أثناء الانتظار (بلا وميض شاشة الفشل)، والرفض الإعدادي (`state: 'rejected'`) يفشل فوراً بلا محاولات؛ عند استنفاد `maxAttempts` يصبح المستأجر `status: 'failed'` و`provisioning.state: 'failed'`؛ (4) **عقد HMAC:** `POST /internal/provisioning` و`GET /internal/provisioning?jobId=|slug=` محميان بنفس التحقق من Bearer + الطابع الزمني (نافذة 5 دقائق) + توقيع HMAC في `controlPlane.handle` (فشل مغلق `503 provisioning_disabled` عند غياب الخدمة، و405 للطرق الأخرى)؛ الاستجابة لحالة المهمة بيضاء (`id, slug, status, attempts, maxAttempts, runAfter, createdAt, startedAt, finishedAt, tenantStatus`) بلا `input` (`adminEmail`) ولا `error` الخام الذي يُنقّى منه كلمة مرور PostgreSQL داخل المخزن؛ (5) **معالجة `failed` من طرف إلى طرف:** سابقاً كان فشل التجهيز بلا `dbUrl` يسقط في `502` في `tenantResolver` أو يفتح قاعدة غير مهيأة؛ الآن `tenantResolver` يقبل غياب `dbUrl` لـ `provisioning` و`failed` معاً ويتخطّى كاشهما ويجعل `readOnly = true` لـ `failed`، و`main.tsx` و`ManagedScreens.tsx` و`appMode.managedAllowsApp` تعرض/تحترم شاشة الفشل مع زر إعادة المحاولة ورابط الدعم، وجميع بوابات البيانات (Relay وAI وJEV عبر `aiProxy` والمهام و`handoff` و`/internal/ai/authorize` و`/internal/jobs` في المنصة) ترفض `failed` قبل لمس القاعدة؛ (6) **Console و`server.mjs`:** بطاقة «تجهيز مساحة عمل جديدة» وزر «إعادة/استئناف التجهيز» في Console عبر `POST /console/api/provisioning` و`POST /console/api/tenants/:id/provision` وحقول `provisioning`/`recentProvisionJobs`/`provisioningEnabled` في `overview`، وفصل عقد API (تُدرج فقط) عن عقد العامل (`CONTROL_PLANE_PROVISION_WORKER=1` + `NEON_API_KEY`، مع محوّل Vercel للخطط المخصّصة وترحيلات `runDrizzleMigrations` الحقيقية خارج الـ Sandbox وإيقاف نظيف عند SIGTERM). |

| **بذر الشركة وحساب المدير الأول في قاعدة المستأجر (دورة الدخول الكاملة)** | `docs_dev/vercel-platform/control-plane/tenantBootstrap.mjs`، `server.mjs`، `provisioner.mjs`، `provisionQueue.mjs`، `store.mjs`، `console.mjs`، `api/_lib/managed/tenantBootstrap.test.js` | **إغلاق آخر حاجز قبل استخدام المستأجر الجديد:** الـ Relay في الوضع المُدار يحظر `migrate` و`bootstrap-users` (`managed-forbidden`)، و`handoff` يبحث عن المستخدم بالبريد في جدول `users` بقاعدة المستأجر — فبعد الترحيلات وحدها (`runDrizzleMigrations` التي تنفّذ الجداول فقط) لا يستطيع أحد الدخول. الآن تخطوة `migrate` في `server.mjs` تنفّذ بعد الترحيلات دالة `bootstrapTenantDatabase` في **معاملة واحدة ذرية** على اتصال واحد تحت قفل استشاري `pg_advisory_xact_lock`: (1) إنشاء الشركة (`companyName`/`currency`) أو إبقاء الموجودة دون دهس اسمها (رفض قاعدة فيها >1 شركة)؛ (2) إنشاء مستخدم المدير باسم مستخدم `admin` (الاسم القانوني الذي ينتظره `relayLogin`) وبريد `adminEmail` (المستخدم في handoff SSO) ودور `admin` وبصمة PBKDF2 من `api/_lib/dbPasswords.js` (نفس الغلاف الذي يتحقّق منه `relayHandler`) — بلا حساب `accountant` تجريبي ثانٍ بكلمة مرور مشتركة؛ (3) تشغيل البذرة المرجعية القانونية `drizzle/seeds/default_seed.sql` (شجرة الحسابات، العملات، VAT، الفروع، أنواع المنتجات، الوحدات، مراكز التكلفة، الصناديق، الحسابات الافتراضية، الفئات، الرواتب، تسلسلات المستندات والأدوار) داخل نفس المعاملة بعد فكّ `BEGIN;/COMMIT;` الخارجيين بحارس صارم (فشل البذرة يرمّد الشركة والمستخدم معاً — مُختبر على PG). **Idempotency وأمان كلمة المرور:** إعادة التنفيذ لا تغيّر كلمة مرور مدير موجود ولا تنشئ مديراً ثانياً (`adminUsername` يطابق بريداً آخر = خطأ تعارض صريح، وقاعدة لها مستخدمون بلا هذا المدير ترفض إنشاء مدير ثانٍ). كلمة المرور: إما `adminPassword` اختيارية لكل مهمة (12+ حرفاً ورقماً) تُحذف من `input` في `cp_provision_jobs` فور انتهاء المهمة (`completeProvisionJob` على الذاكرة وPG)، وإما تُولَّد عشوائياً في الذاكرة ولا تُحفظ إطلاقاً في سجل المستأجر أو خطوات `run.steps` أو لقطة التقدّم — تُمرَّر في الذاكرة فقط إلى خطاف `notify` (في `server.mjs` لا يرمي أخطاءً أبداً كي لا يشغّل تعويض الحذف بعد التفعيل، مع دعم webhook عبر HTTPS اختياري `CONTROL_PLANE_ADMIN_NOTIFY_WEBHOOK`). كما أُضيف في Console زر «دخول كمدير» (وحقل كلمة مرور أولية اختياري في نموذج التجهيز) عبر `POST /console/api/tenants/:id/handoff` الذي يولّد رابط `https://<host>/?handoff=<token>` لمرة واحدة بصلاحية 120 ثانية (يشترط مستأجراً `active` و`features.handoffSso === true` وبريد مدير صالحاً) ويرسله للواجهة ليعرضه كرابط `<a target="_blank" rel="noopener noreferrer">` يبنى بـ DOM API. وأُصلح حارس استئناف Neon في `provisioner` حتى لا يكتب `dbUrl = undefined` إن أعاد `findProjectByName` `{ id, name }` بلا رابط اتصال. |

### 18.4 التحقق المُجرى

- `npx vitest run api/_lib/managed src/core/runtime src/modules/ai/jev src/modules/auth/handoff.test.ts src/core/i18n/translate.test.ts` — كل الملفات تمر، بما فيها:
  - `platformContract.test.js` — 23 اختباراً (سياق، محفظة، استخدام، handoff، توقيع، مهام).
  - `provisioner.test.js` — 13 اختباراً (تخطيط مشترك/مخصص، استئناف، تعويض، مهلة نشر، تزامن).
  - `adapters.test.js` — 11 اختباراً (محوّل Neon، محوّل Vercel، وتدفق تزويد كامل فوق HTTP وهمي).
  - `controlPlaneStore.test.js` — 10 اختبارات (3 لمخزن الذاكرة + 7 تكامل على PostgreSQL حقيقي: إعادة التشغيل، التزامن، idempotency، المهام، التزويد).
  - `jobWorker.test.js` — 9 اختبارات (6 لمخزن الذاكرة + 3 على PostgreSQL حقيقي: حجز ذرّي عبر عاملين، `SKIP LOCKED`، بقاء النتائج).
  - `sandboxHandlers.test.js` — 10 اختبارات (محوّل `@vercel/sandbox`، تنفيذ سكربتات المشغّل الحقيقية بـ Node، السقوف والأمان، الإخفاق الآمن، وتكامل العامل).
  - `computeUsage.test.js` — 7 اختبارات (5 للذاكرة وبوابة `/api/jobs` الحقيقية عبر HTTP + 2 على PostgreSQL حقيقي لمنع الخصم المزدوج والتخزين المتقاطع).
  - `provisioningProgress.test.js` — 5 اختبارات (التقدّم الحي بلا `dbUrl` ولا تسريب أسرار، تخطّي الكاش، `502` للحالات الأخرى، رفض Relay بـ `423`، وقائمة بيضاء صارمة في `/internal/runtime/context`).
  - `tenantDataBridge.test.js` — 6 اختبارات (3 عقود/واجهة بلا شبكة + 3 تكامل PostgreSQL حقيقي وسكربتات مشغّل فعلية: عزل الشركات، التراجع الذري، التكرار، منع تزوير `companyId`).
  - `console.test.js` — 5 اختبارات (HTTP حقيقي أمان وفشل-مغلق وتوكن/CSRF/عدم تسريب `dbUrl` + تكامل عقد `/internal/*` الموقّع + PostgreSQL مع بقاء التغيير بعد إعادة التشغيل).
  - `sandboxSdkContract.test.js` — اختباران يشغّلان حزمة `@vercel/sandbox` الحقيقية (`5.4.1`) عبر ناقل محاكي بمخططات Zod الفعلية مع الاحتساب والإيقاف الآمن (يُتخطّى تلقائياً عند غياب الحزمة ما لم تُحدَّد `VERCEL_SANDBOX_SDK_DIR`).
  - `src/app/ManagedScreens.test.tsx` — 5 اختبارات (عرض الخطوات بالعربية والإنجليزية ونسبة الإنجاز، الحالة الفارغة وإعادة المحاولة، حالة الفشل ورابط الدعم، وعرض حالة الفشل عند `tenant.status='failed'` حتى مع غياب لقطة تقدّم).
  - `provisioningQueue.test.js` — 10 اختبارات عبر HTTP حقيقي موقّع بـ HMAC (8 للذاكرة + 2 تكامل PostgreSQL حقيقي بقاعدة مؤقتة): التوقيع/نافذة الطابع الزمني و503 المغلق، ظهور المستأجر النائب فوراً بلا `dbUrl` أو تسريب `adminEmail`، منع حجز AI والمهام أثناء التجهيز وبعد فشله، منع التكرار التزامني (4 طلبات متسابقة عبر خادمي HTTP ومخزنين/PG pool مستقلين تعطي `jobId` واحداً وصفاً نشطاً واحداً)، قيود الفهرس الجزئي (صف جديد بعد الاكتمال)، `FOR UPDATE SKIP LOCKED` وحجز واحد بين عاملين، الاسترداد بعد انتهاء إيجار العامل المتعطل، إعادة المحاولة بتراجع أسي بلا وميض فشل مع تنقية كلمة مرور الاتصال، فشل الإعداد الفوري بلا إعادة، حماية المستأجر الموقوف (`409`)، إعادة التجهيز من Console بنفس `tenantId` حتى النجاح، وعدم مشاركة بريد المدير في `overview` أو `/internal/provisioning`.
  - تجربة تشغيل حيّة لـ `server.mjs` كعملية مستقلة متصلة بـ PostgreSQL عبر `CONTROL_PLANE_DATABASE_URL`: قبول `POST /internal/provisioning` الموقّع (`202`) وحلّ النطاق فوراً في `/internal/runtime/context` بحالة `provisioning` وخطواته المخططة، ثم إغلاق نظيف بحذف القاعدة المؤقتة (تحقق كذلك من عدم بقاء أي قاعدة `maghz_prov*` مؤقتة).
  - `relay.integration.test.js` — 8 اختبارات على PostgreSQL حقيقي.
  - `jobs.test.js` — 13 اختباراً؛ `limits.test.js` — 8 اختبارات؛ `relayHandler.managed.test.js` — 16 اختباراً.
  - `managed.static.test.ts` — 29 تأكيداً ثابتاً (منها تثبيت بوابة واجهة المهام واستحالة استدعاء `/api/jobs` أو `/internal/` مباشرة من المكوّن).
- `npx tsc -b` — بلا أخطاء.
- `npx eslint` على كل الملفات المعدَّلة/الجديدة — بلا ملاحظات.
- `npm run check:gates` — يمر (ترميز، شيم، محرّرون).
- `npx vitest run src/modules/settings/components/ManagedJobsCard.test.tsx src/core/i18n/i18n.test.ts src/core/runtime/jobsClient.test.ts src/core/runtime/managed.static.test.ts` — 4 ملفات / 52 اختباراً ناجحة.
- `npx playwright test e2e/managed.spec.ts` — 12/12 ناجحة (على قاعدة مؤقتة تُنشأ ثم تُحذف)، بما فيها شاشة التجهيز خطوة بخطوة (الخطوة المنجزة والحالية ونسبة `1 / 3` وغياب مفتاح `dbUrl` من `/api/runtime-config`) وإرسال مهمة «تصدير تقرير» وتتبّعها حتى `مكتملة` مع النتيجة.
- تشغيل `vitest` على هذه البيئة (Windows) يجب أن يتم بمسار كامل بحرف قرص كبير (`node "E:/.../node_modules/vitest/vitest.mjs" run ...`) لأن `process.cwd()` تعود بحرف `e:` صغير فيسبب ازدواج نسخة ESM الخطأ `Vitest failed to find the current suite`.
- `npx playwright test e2e/01-auth.spec.ts` — 4/4 ناجحة (مسار الاستضافة الذاتية سليم).
- `tenantBootstrap.test.js` (8 اختبارات، كلها ناجحة — 3 وحدات بلا شبكة + 5 تكامل PostgreSQL حقيقي بقواعد مؤقتة ومخطط Drizzle الكامل):
  - توليد كلمة مرور عشوائية قوية وصيغتها، فكّ `BEGIN;/COMMIT;` الخارجيين فقط مع رفض الأشكال المخالفة، ورفض المدخلات غير الصالحة قبل فتح أي اتصال.
  - ترحيل حقيقي ثم `bootstrapTenantDatabase` ببريد `Owner@Example.com` (يُطبَّع إلى أحرف صغيرة): شركة واحدة، مستخدم `admin` واحد بصمة PBKDF2 صالحة، ≥5 أدوار، ≥30 حساباً، العملات/الفروع/الحسابات الافتراضية/التسلسلات مبذورة، وبلا حساب `accountant` ثانٍ — ثم **دخول ناجح عبر `createRelayHandler` الفعلي** بنفس كلمة المرور (وفشل بكلمة خاطئة)، و**دخول ناجح عبر `createHandoffHandler` الحقيقي مع تحقّق HMAC عبر خادم المنصة HTTP** ببريد المدير وبصلاحيات الدور.
  - إعادة التنفيذ Idempotent بلا تغيير كلمة المرور ولا تكرار الشركة/الحسابات/الأدوار، ورفض تعارض البريد لنفس `username` ورفض إنشاء مدير ثانٍ لقاعدة فيها مستخدمون.
  - فشل البذرة المرجعية (جدول غير موجود) يرمّد إدراج الشركة والمستخدم معاً (`companies = 0` و`users = 0`).
  - تمرير `adminPassword` إلى `provisioner` ورفض القصيرة (`400`) وحذفها من `input` بعد الاكتمال في الذاكرة وفي عمود JSONB بـ PostgreSQL، وعدم ظهورها في الحالة العامة ولا في `overview`.
  - نقطة Console للـ handoff (200 برابط صالح، و409 لخطة بلا `handoffSso` أو مستأجر غير نشط، و401 لرمز مشغّل خاطئ، و`overview` بلا `dbUrl` ولا `initialAdminPassword`).
- **تجربة `server.mjs` حيّة كاملة من الطابور إلى تسجيل الدخول:** شُغّلت العملية الفعلية `node server.mjs` بمخزن PostgreSQL وعامل تجهيز مفعّل (`CONTROL_PLANE_PROVISION_WORKER=1`) و`NEON_API_BASE_URL` موجّه إلى خادم HTTP محلي يحاكي Neon API ويعيد رابط قاعدة مستأجر مؤقتة محلية: رؤية حالة `provisioning` حيّة على النطاق أولاً، ثم ترحيل جميع الملفات (`0000`–الأخير) وزرع الشركة `شركة الدورة الكاملة` والمدير `ceo@fullcycle.test`، واكتمال المهمة وحذف `adminPassword` من `input` في PG، ونجاح تسجيل الدخول بكلمة المرور المختارة عبر `relayLogin` الحقيقي وكذلك عبر رابط handoff من Console. نُظّفت القواعد المؤقتة بالكامل (تبقّت فقط قاعدة النسخ الاحتياطي القديمة الموجودة مسبقاً).
- ملاحظة بيئة Windows لاختبارات PostgreSQL: شيم `node-language-shim.cjs` الممرَّر عبر `NODE_OPTIONS` قد يعلّق مرحلة PBKDF2 في مصادقة SCRAM (`pg` يتصل ثم ينتهي `connectionTimeout` أو `query_timeout` رغم أن PostgreSQL سليم). الحل المُختبر لتشغيل حزم PG: `NODE_OPTIONS='' node "E:/.../node_modules/vitest/vitest.mjs" run ... --pool=threads --no-file-parallelism` (أما البرامج/العمليات المستقلة فتُشغَّل مع `NODE_OPTIONS=''` و`pool` الافتراضي).

### 18.5 ما تبقّى

1. **مقاولات تنفيذ فعليّة واحتساب الحوسبة**: اكتملت بمحوّل `handlers.mjs` وتُفعَّل عبر `CONTROL_PLANE_JOB_HANDLERS=sandbox` مع احتساب دقائق الحوسبة (`computeUsage.mjs`) وربط مهام التصدير والاستيراد ببيانات المستأجر الفعلية خارج الـ Sandbox (`tenantDataBridge.mjs`)، والتحقق من توافق المحوّل مع حزمة `@vercel/sandbox@5.4.1` الحقيقية وتهيئة `package.json` المستقل لخدمة المنصة. **يبقى فقط**: تشغيل `smoke-sandbox.mjs` على حساب Vercel حقيقي بعد توفير بيانات الاعتماد (`VERCEL_OIDC_TOKEN` أو `VERCEL_TOKEN`+`VERCEL_TEAM_ID`+`VERCEL_PROJECT_ID`) — لم يكن هناك توكن في بيئة العمل المحلية.
2. **منصة التحكم الحقيقية**: الحالة في مخزن PostgreSQL (`store.mjs` + `CONTROL_PLANE_DATABASE_URL`)، ومحوّلا `neon` و`vercel` جاهزان في `adapters.mjs`، وشاشة التجهيز تعرض التقدّم الحي خطوة بخطوة من اللحظة الأولى (مستأجر نائب فوري + طابور `cp_provision_jobs` دائم وعامل `provisionQueue.mjs` بإعادة محاولة وإيجارات استرداد)، وأُضيفت لوحة المشغّل (`console.mjs` على `/console` برمز `CONTROL_PLANE_CONSOLE_TOKEN`) لإدارة الخطط والاشتراكات والرصيد والتعليق والتجربة وإدراج/إعادة التجهيز، ونقطة استقبال HMAC موقّعة `POST /internal/provisioning` واستعلام `GET /internal/provisioning`، وأُنجزت **تهيئة قاعدة المستأجر كاملة بعد الترحيلات** (`tenantBootstrap.mjs`: الشركة + مدير باسم `admin` وبريد `adminEmail` + البذرة المرجعية `default_seed.sql` ذرياً، مع حذف `adminPassword` من الطابور بعد الإكمال، وزر «دخول كمدير» برابط handoff لمرة واحدة في Console) واختُبرت الدورة الكاملة على `server.mjs` الحقيقي حتى تسجيل الدخول بنجاح. **يبقى فقط** (يتطلب بيانات اعتماد ونشراً خارجياً): تشغيل المحوّلات فعلياً على حسابي Neon وVercel الحقيقيين (توفير `NEON_API_KEY` و`VERCEL_TOKEN` + `CONTROL_PLANE_PUBLIC_URL` + `MAGHZ_RELAY_SECRET` وتشغيل `CONTROL_PLANE_PROVISION_WORKER=1` على نسخة PostgreSQL المنصة نفسها) وضبط قناة تسليم كلمة المرور الأولية عند استخدام كلمة عشوائية لخطة لا تفعّل `handoffSso` (تفعيل `CONTROL_PLANE_ADMIN_NOTIFY_WEBHOOK` لإرسالها عبر قناة آمنة، أو توفير `adminPassword` عند الإدراج).
3. **تعدد المناطق وحدود الخطة:** حد الفروع `limits.branches` **أُنجز** — مفروض على الخادم في `limits.js`/`relayHandler` (قفل المعاملة + فحص العدّ)، ومضاف إلى `DEFAULT_PLANS` في Console (`1/2/5/25` للفروع حسب الخطة مع عرضه في بطاقة الخطة وصفحة «الاستضافة والخطة»)، مع رسالة ترقية `managed.limits.branchesReached` في `BranchesPage.tsx` و`core/api.ts` `createBranch`. وأُصلح خللان في `BranchesPage.tsx` أثناء ذلك: عدم فحص `result.success` قبل إظهار رسالة النجاح وتسجيل التدقيق (في الحفظ والحذف)، وعدم فتح نموذج «فرع جديد» الفارغ عند الضغط على زر الإضافة (أضيفت حالة `showForm` صريحة) — ومغطى باختبارات مكوّن جديدة في `BranchesPage.test.tsx` واختبار SQL حقيقي في `relay.integration.test.js`. يبقى مفتوحاً حسب الحاجة: مناطق تشغيل دوال Vercel متعددة للمشاريع المخصّصة (تمرير `region` لـ Neon مدعوم أصلاً عبر `createProject({ region })`).
4. **الترحيل إلى الإنتاج**: رفع الفرع، ضبط متغيرات البيئة على مشروع التشغيل (`APP_MODE=managed`، `PLATFORM_URL`، `PLATFORM_SERVICE_TOKEN`، `MANAGED_BASE_DOMAIN`، `VERCEL_OIDC_TOKEN`، `JEV_PLATFORM_KEY`، `MAGHZ_RELAY_SECRET`)، ونشر مشروع منصة التحكم المنفصل.
