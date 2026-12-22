# منصة التحكم — تنفيذ مرجعي (Control Plane Reference)

تنفيذ مرجعي مستقل (بلا اعتماديات خارجية) للعقد الداخلي الذي يستدعيه وضع `managed` في التطبيق.
المرجع الكامل للعقد في `../APP-CHANGES.md` القسم 10.

## التشغيل محلياً

```bash
PLATFORM_SERVICE_TOKEN=dev-service-token-0123456789abcdef \
PLATFORM_SIGNING_SECRET=dev-signing-secret-0123456789abcdef \
MANAGED_BASE_DOMAIN=maghz.local \
CONTROL_PLANE_DEMO=1 DATABASE_URL=postgres://user:pass@localhost:5432/tenant \
PORT=4010 node server.mjs
```

للتخزين الدائم أضف `CONTROL_PLANE_DATABASE_URL=postgres://user:pass@localhost:5432/control_plane` (قاعدة مستقلة للمنصة، **ليست** قاعدة أي مستأجر) — يُطبَّق المخطط (`cp_*`) تلقائياً عند الإقلاع.

ثم في مشروع التشغيل (بيئة التطوير):

```
APP_MODE=managed
PLATFORM_URL=http://127.0.0.1:4010
PLATFORM_SERVICE_TOKEN=dev-service-token-0123456789abcdef
MANAGED_BASE_DOMAIN=maghz.local
MAGHZ_RELAY_SECRET=<32+ chars>
```

> ملاحظة: `readManagedConfig` يسمح بـ `http://127.0.0.1` في غير بيئة الإنتاج فقط؛
> في الإنتاج يجب أن يكون `PLATFORM_URL` على `https://` فقط.

## النقاط الداخلية

| العملية | الطلب | الاستجابة |
|---------|-------|-----------|
| سياق التشغيل | `GET /internal/runtime/context?host=acme.maghz.app` | `{ tenant, dbUrl, features, limits, ai, usage, branding, platform }` |
| تفويض AI | `POST /internal/ai/authorize` `{ tenantId, userId, companyId, model, estTokens, requestId, stream? }` | `200 { allowed, remainingUsd, reservationId }` أو `402 { allowed:false }` |
| تأكيد AI | `POST /internal/ai/commit` `{ reservationId, requestId, tenantId, failed, usage, model }` | `200 { ok, remainingUsd, chargedUsd }` |
| أحداث استخدام | `POST /internal/usage` `[{ tenantId, kind, qty, at, idempotencyKey }]` | `202 { ok, accepted }` |
| تحقق handoff | `POST /internal/handoff/verify` `{ token }` | `200 { valid:true, tenantId, email }` أو `401` |
| إنشاء مهمة | `POST /internal/jobs` `{ tenantId, userId, companyId, kind, estMinutes, payload, requestId }` | `202 { ok:true, jobId, status:'queued' }` أو `402/403/413` |
| حالة مهمة | `GET /internal/jobs?jobId=&tenantId=` | `200 { ok:true, job }` أو `404 unknown_job` |

## المصادقة

كل طلب يحمل:

```
authorization: Bearer <PLATFORM_SERVICE_TOKEN>
x-maghz-timestamp: <unix ms>          # يُرفض خارج نافذة ±5 دقائق
x-maghz-signature: hex(HMAC-SHA256(serviceToken,
  METHOD + "\n" + pathWithQuery + "\n" + timestamp + "\n" + rawBody))
```

- `pathWithQuery` يشمل سلسلة الاستعلام كما أُرسلت (مثل `/internal/runtime/context?host=acme.maghz.app`).
- `rawBody` هو النص الخام للجسم (فارغ في GET).
- التوكن والتوقيع يبقيان في متغيرات بيئة الدوال على الخادم فقط — لا `VITE_*` ولا المتصفح.

## رموز Handoff

`createHandoffToken({ tenantId, email, ttlMs })` يُنتج رمزاً بصيغة `<payload>.<sig>`:

- `payload` = base64url لـ JSON: `{ tid, email, exp, nonce }`
- `sig` = base64url لـ HMAC-SHA256(payload, `PLATFORM_SIGNING_SECRET`)
- يُستهلك مرة واحدة (nonce) ويُرفض بعد انتهاء `exp`.
- التطبيق يتحقق عبر `/internal/handoff/verify` ثم يتأكد أن `tenantId` يطابق مستأجر النطاق.

## الحالة والحدود

- **المخزن (store):** كل الحالة القابلة للتغيير (المستأجرون، المحافظ، الحجوزات، nonces، أحداث الاستخدام، المهام) خلف واجهة مخزن في `store.mjs`:
  - `createMemoryStore({ tenants })` — متزامن، داخل العملية (الاختبارات والعرض المحلي). الحالة تُفقد عند إعادة التشغيل.
  - `createPgStore({ pool })` — PostgreSQL عبر `pg.Pool`، معاملات ذرية: حجز الرصيد يستخدم `SELECT … FOR UPDATE` على صف المحفظة، والتكرار (idempotency) يعتمد على قيود `UNIQUE` (`request_id`، `idempotency_key`، `nonce`)، فتبقى الحالة بعد إعادة التشغيل وتكون الطلبات المتزامنة آمنة عبر العمليات. الجداول: `cp_tenants` (البيانات كاملة في `data` jsonb + أعمدة `slug`/`domains` للفهرسة)، `cp_wallets`، `cp_reservations`، `cp_usage_events`، `cp_handoff_nonces`، `cp_jobs` (تحفظ `payload` للمنفّذ). `ensureControlPlaneSchema(pool)` يطبّق DDL idempotent.
  - `createControlPlane({ store })` يستخدم المخزن المُمرَّر أو ينشئ مخزن الذاكرة من `tenants`. منطق العمل (التسعير، التحقق، HMAC، توقيع handoff) واحد للحالتين، وكل استدعاءات المخزن تُنتظر (`await`)؛ لذلك الدوال المُصدَّرة من المنصة (`findTenantBySlug`/`findTenantByHost`/`getTenant`/`registerTenant`/`updateTenant`/`verifyHandoffToken`) تُرجع القيمة مباشرة مع مخزن الذاكرة و`Promise` مع PostgreSQL (و`provisioner.mjs` ينتظرها في الحالتين).
- `authorize` و`commit` و`usage` وإنشاء المهام كلها idempotent حسب `requestId` / `idempotencyKey`، في الذاكرة وفي PostgreSQL.
- المهام (`/internal/jobs`) تتطلب `features.sandboxJobs=true` و`limits.sandboxMinutes > 0`، وتُرفض إذا تجاوز `estMinutes` الاستحقاق (`402`). التنفيذ الفعلي (Sandbox/Workflow) خارج نطاق المرجع — المرجع يسجّل المهمة فقط.
- الأسعار: `prices` لكل نموذج (دولار لكل 1000 توكن)، والافتراضي `defaultPricePer1kUsd`.
- اختبار العقد: `api/_lib/managed/platformContract.test.js` يشغّل هذه الخدمة فعلياً مع `platformClient` الحقيقي (مخزن الذاكرة).
- اختبار المخازن: `api/_lib/managed/controlPlaneStore.test.js` — اختبارات مباشرة لمخزن الذاكرة + 7 اختبارات تكامل على PostgreSQL حقيقي (قاعدة مؤقتة تُنشأ وتُحذف): بقاء المستأجرين والفهارس بعد «إعادة التشغيل»، حجز/تسوية المحفظة عبر نسختين من المنصة، ذرّية الحجوزات المتزامنة (لا يتجاوز الحد)، إزالة تكرار الاستخدام وnonces الـ handoff، المهام، وتزويد كامل عبر `provisioner` (نجاح + فشل + استئناف). يُتخطّى تلقائياً إذا لم يتوفر PostgreSQL.

## التزويد الآلي (Provisioning Saga)

`provisioner.mjs` ينفّذ خطوات STUDY.md §6.2 مع محوّلات (adapters) تُمرَّر من الخارج — لا شبكة هنا:

```js
import { createControlPlane } from './controlPlane.mjs';
import { createProvisioner } from './provisioner.mjs';

const plane = createControlPlane({ tenants: [], serviceToken, signingSecret, baseDomain: 'maghz.app' });
const provisioner = createProvisioner({
  plane,
  neon: neonAdapter,        // findProjectByName / createProject / deleteProject
  vercel: vercelAdapter,    // findProjectByName / createProject / setEnv / addDomain / createDeployment / getDeployment / setAiBudget / deleteProject
  migrate: async ({ databaseUrl, slug, adminEmail, companyName }) => { /* ترحيلات Drizzle + بذور */ },
  notify: async ({ tenant, adminEmail }) => { /* بريد/Webhook */ },
  baseDomain: 'maghz.app',
  platformUrl: 'https://platform.maghz.app',
  serviceToken,             // PLATFORM_SERVICE_TOKEN
  relaySecret,              // MAGHZ_RELAY_SECRET (32+ حرفاً)
});

const result = await provisioner.provisionTenant({
  slug: 'acme', companyName: 'Acme Trading', adminEmail: 'owner@acme.test',
  plan: { id: 'business', name: 'Business', dedicated: true, aiAllowanceUsd: 50, limits, features, ai },
});
```

**واجهة المحوّلات (تكفي لتنفيذها فوق `@vercel/sdk` وNeon API):**

| المحوّل | الدوال المطلوبة |
|---------|------------------|
| `neon` | `findProjectByName(name)`، `createProject({ name, region }) → { id, databaseUrl }`، `deleteProject(id)` |
| `vercel` | `findProjectByName(name)`، `createProject({ name, framework }) → { id, name }`، `setEnv(projectId, { key, value, type, target })`، `addDomain(projectId, domain)`، `createDeployment({ projectId, target, name }) → { id, readyState }`، `getDeployment(id)`، `setAiBudget({ projectId, limitUsd, refreshPeriod })`، `deleteProject(id)` |
| `migrate` | `async ({ databaseUrl, tenantId, slug, adminEmail, companyName })` — يشغّل ملفات الترحيل المُجمّعة + بذور المدير |
| `notify` | `async ({ tenant, adminEmail })` (اختياري) |

**السلوك:**

- **الخطط المشتركة** (`plan.dedicated !== true`): قاعدة بيانات + ترحيلات + تسجيل المستأجر فقط — يخدمها الـ Runtime المشترك عبر النطاق الشامل `*.baseDomain`، ولا تُنشأ مشاريع Vercel.
- **الخطط المخصصة** (`dedicated: true`): تضيف مشروع Vercel (`maghz-<slug>`)، حقن متغيرات البيئة (`APP_MODE=managed`، `PLATFORM_URL`، `PLATFORM_SERVICE_TOKEN` و`MAGHZ_RELAY_SECRET` كـ `sensitive`، `MANAGED_BASE_DOMAIN`، `TENANT_ID`/`TENANT_SLUG` — **ولا يُحقن `DATABASE_URL` أبداً** لأن الـ Runtime يحلّ قاعدة البيانات من المنصة)، إضافة النطاق، النشر مع الانتظار حتى `READY` (مهلة قابلة للضبط)، وميزانية AI للمشروع.
- **Idempotency:** البحث بالاسم `maghz-<slug>` قبل الإنشاء، والاستئناف من مستأجر حالته `failed`، وطلب متزامن لنفس الـ slug يشترك في تشغيل واحد. المستأجر النشط يعيد `alreadyActive`.
- **التعويض:** عند الفشل تُحذف الموارد التي أنشأها **هذا** التشغيل فقط بترتيب عكسي (مشروع Vercel ثم قاعدة Neon)، وتُسجَّل الحالة `failed` مع الخطوة والرسالة في `run`.
- **الأسرار:** تفاصيل التشغيل (`run.steps`) لا تحتوي أي سر — الرابط مُخفى (`postgres://***@host/db`) وقيم المتغيرات لا تُسجَّل (المفاتيح فقط).
- اختبار المرجع: `api/_lib/managed/provisioner.test.js` (13 اختباراً بمحوّلات وهمية: الخطتان، الاستئناف، التعويض، المهلة، التزامن).

### محوّلات HTTP الحقيقية — `adapters.mjs`

`adapters.mjs` ينفّذ واجهة المحوّلات أعلاه فوق **Neon API v2** و**Vercel REST** مباشرةً عبر `fetch` (بلا اعتماديات خارجية، و`fetchImpl` قابل للحقن للاختبار دون شبكة):

```js
import { createNeonAdapter, createVercelAdapter } from './adapters.mjs';

const neon = createNeonAdapter({
  apiKey: process.env.NEON_API_KEY,
  orgId: process.env.NEON_ORG_ID,          // اختياري
  pgVersion: 17,                           // اختياري (الافتراضي 17)
});

const vercel = createVercelAdapter({
  token: process.env.VERCEL_TOKEN,
  teamId: process.env.VERCEL_TEAM_ID,      // فريق الاستضافة المُدارة (Pro)
  deploymentSpec: {                        // جسم النشر فوق { project, target, name }
    gitSource: { type: 'github', repoId: 42, ref: 'main' },
  },
});
```

| المحوّل | نقاط النهاية المستخدمة | ملاحظات |
|---------|------------------------|---------|
| `neon` | `GET /projects?search=&limit=100[&org_id=]`، `POST /projects`، `GET /operations/{id}`، `DELETE /projects/{id}` | مطابقة الاسم **تامة** (يتجاهل النتائج الجزئية)؛ `createProject` ينتظر انتهاء كل العمليات (`finished`) قبل إرجاع `databaseUrl` كي يتمكن الترحيل من الاتصال؛ الحذف يتجاهل 404. |
| `vercel` | `GET /v9/projects/{name}`، `POST /v11/projects`، `POST /v10/projects/{id}/env?upsert=true`، `POST /v10/projects/{id}/domains`، `POST /v13/deployments`، `GET /v13/deployments/{id}`، `PUT /ai-gateway/budgets`، `DELETE /v9/projects/{id}` | `teamId` يُمرَّر في سلسلة الاستعلام عند ضبطه؛ `setEnv` يفشل إذا أعاد Vercel أي عنصر في `failed`؛ `findProjectByName` يعتبر 404 = غير موجود؛ الحذف يتجاهل 404. |

- **البيئة المطلوبة في الإنتاج:** `NEON_API_KEY`، `VERCEL_TOKEN`، `VERCEL_TEAM_ID` (اختياري `NEON_ORG_ID`). تبقى في بيئة خدمة التزويد فقط ولا تُسجَّل — التوكنات تُرسَل في ترويسة `Authorization: Bearer` ولا تظهر في رسائل الأخطاء (الحالة + رسالة المزوّد فقط).
- **`deploymentSpec`:** جسم `POST /v13/deployments` يتطلب مصدراً (مثل `gitSource` أو `files`)؛ يُمرَّر عبر هذا الخيار ويُدمج مع `{ project, target, name }` التي يبنيها المحوّل. بدونه سيرفض Vercel النشر.
- **المهلات:** مهلة كل طلب `timeoutMs` (15 ثانية افتراضياً، عبر `AbortController`)، ومهلة انتظار عمليات Neon `operationTimeoutMs` (دقيقتان) مع فحص كل `operationPollMs` (ثانية).
- **الاختبار:** `api/_lib/managed/adapters.test.js` (11 اختباراً) يشغّل المحوّلين فوق ناقل HTTP وهمي (يُسجّل كل طلب ويتحقق من الترويسات والجسم والاستعلام)، ويتضمن اختباراً شاملاً يشغّل `provisioner` الحقيقي مع المحوّلين الحقيقيين ويتحقق من تسلسل الطلبات ومفاتيح البيئة المحقونة (لا `DATABASE_URL`).
