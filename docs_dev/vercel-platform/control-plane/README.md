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
| إدراج تجهيز مستأجر | `POST /internal/provisioning` `{ slug, plan?, companyName?, adminEmail?, region?, force? }` | `202 { ok:true, queued:true, jobId, jobStatus, slug, tenantId }` أو `200 alreadyActive` أو `400/409/503 provisioning_disabled` |
| حالة تجهيز | `GET /internal/provisioning?jobId=...` أو `?slug=...` | `200 { ok:true, job }` (بلا `input` أو `error` أو بريد المدير) أو `404 unknown_provision_job` |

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
  - `createPgStore({ pool })` — PostgreSQL عبر `pg.Pool`، معاملات ذرية: حجز الرصيد يستخدم `SELECT … FOR UPDATE` على صف المحفظة، والتكرار (idempotency) يعتمد على قيود `UNIQUE` (`request_id`، `idempotency_key`، `nonce`)، فتبقى الحالة بعد إعادة التشغيل وتكون الطلبات المتزامنة آمنة عبر العمليات. الجداول: `cp_tenants` (البيانات كاملة في `data` jsonb + أعمدة `slug`/`domains` للفهرسة)، `cp_wallets`، `cp_reservations`، `cp_usage_events`، `cp_handoff_nonces`، `cp_jobs` (تحفظ `payload` للمنفّذ)، و`cp_provision_jobs` (طابور تجهيز المستأجرين المستقل بفهرس فريد جزئي على `(slug)` للحالات النشطة `queued/running` وأعمدة تأجيل `run_after` وإيجار `lease_until`). `ensureControlPlaneSchema(pool)` يطبّق DDL idempotent.
  - `createControlPlane({ store })` يستخدم المخزن المُمرَّر أو ينشئ مخزن الذاكرة من `tenants`. منطق العمل (التسعير، التحقق، HMAC، توقيع handoff) واحد للحالتين، وكل استدعاءات المخزن تُنتظر (`await`)؛ لذلك الدوال المُصدَّرة من المنصة (`findTenantBySlug`/`findTenantByHost`/`getTenant`/`registerTenant`/`updateTenant`/`verifyHandoffToken`) تُرجع القيمة مباشرة مع مخزن الذاكرة و`Promise` مع PostgreSQL (و`provisioner.mjs` ينتظرها في الحالتين).
- `authorize` و`commit` و`usage` وإنشاء المهام كلها idempotent حسب `requestId` / `idempotencyKey`، في الذاكرة وفي PostgreSQL.
- **المهام (`/internal/jobs`)**: التسجيل يتم عبر `createJob`، والتنفيذ عبر عامل المهام في `worker.mjs` (القسم التالي). تتطلب `features.sandboxJobs=true` و`limits.sandboxMinutes > 0`، وتُرفض إذا تجاوز `usedMinutes + estMinutes` الاستحقاق الشهري (`402` برمز `sandbox_minutes_quota`).
- الأسعار: `prices` لكل نموذج (دولار لكل 1000 توكن)، والافتراضي `defaultPricePer1kUsd`.
- اختبار العقد: `api/_lib/managed/platformContract.test.js` يشغّل هذه الخدمة فعلياً مع `platformClient` الحقيقي (مخزن الذاكرة).
- اختبار المخازن: `api/_lib/managed/controlPlaneStore.test.js` — اختبارات مباشرة لمخزن الذاكرة + 7 اختبارات تكامل على PostgreSQL حقيقي (قاعدة مؤقتة تُنشأ وتُحذف): بقاء المستأجرين والفهارس بعد «إعادة التشغيل»، حجز/تسوية المحفظة عبر نسختين من المنصة، ذرّية الحجوزات المتزامنة (لا يتجاوز الحد)، إزالة تكرار الاستخدام وnonces الـ handoff، المهام، وتزويد كامل عبر `provisioner` (نجاح + فشل + استئناف). يُتخطّى تلقائياً إذا لم يتوفر PostgreSQL.
- اختبار العامل: `api/_lib/managed/jobWorker.test.js` (9 اختبارات — الذاكرة + PostgreSQL حقيقي)، انظر قسم «عامل المهام» أدناه.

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
- **تقدّم التجهيز الحي (Live Progress):** يسجّل `provisioner` لقطة تقدّم خالية من الأسرار على سجل المستأجر في حقل `provisioning` (`state`, `currentStep`, `completedSteps`, `failedStep`, `plannedSteps`, `startedAt`, `finishedAt`) قبل كل خطوة وبعد نجاحها وعند الفشل (`status='failed'`) وبعد التفعيل (`state='active'`)، وأي خطأ في حفظ اللقطة لا يُسقط التشغيل. تُرجع `/internal/runtime/context` هذا الحقل بقائمة بيضاء صارمة (`publicProvisioningOf`)، ويقبل `tenantResolver` سياق المستأجر `provisioning` بلا `dbUrl` (مع بقاء الرفض `502` لأي حالة أخرى تفتقد `dbUrl`) ويستثنيه من كاش `tenantResolver` ليبقى التحديث لحظياً، ولا يُرسل `dbUrl` إطلاقاً في `/api/runtime-config` (`publicRuntimeContext`). جميع مستهلكي `resolveHost` الخمسة (Relay, AI proxy, Handoff, Jobs, JEV) يرفضون `provisioning` قبل لمس `dbUrl` (`423 tenant-provisioning`). تعرض شاشة `ManagedProvisioningScreen` شريط نسبة مئوية وقائمة الخطوات بأيقونات (منجزة/قيد التنفيذ/فاشلة/معلّقة) بلغتين، وحالة فشل برسالة تواصل مع الدعم، مع استطلاع كل 3 ثوانٍ.
- **الأسرار:** تفاصيل التشغيل (`run.steps`) ولا `provisioning` المخزّن على المستأجر لا يحتويان أي سر أو نص خطأ خام — الرابط مُخفى (`postgres://***@host/db`) وقيم المتغيرات لا تُسجَّل (المفاتيح فقط)، و`publicProvisioningOf`/`sanitizeProvisioningProgress` ينقلان الحقول المسموحة فقط.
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
- **الاختبار:** `api/_lib/managed/adapters.test.js` (11 اختباراً) يشغّل المحوّليَن فوق ناقل HTTP وهمي (يُسجّل كل طلب ويتحقق من الترويسات والجسم والاستعلام)، ويتضمن اختباراً شاملاً يشغّل `provisioner` الحقيقي مع المحوّليَن الحقيقيين ويتحقق من تسلسل الطلبات ومفاتيح البيئة المحقونة (لا `DATABASE_URL`).

## عامل المهام (Job Worker) — `worker.mjs`

`/internal/jobs` يسجّل المهمة بحالة `queued` فقط؛ `worker.mjs` ينفّذها:

```
claimNextJob (queued → running) → handlers[kind](job) → completeJob (completed | failed)
```

```js
import { createJobWorker } from './worker.mjs';
import { createPgStore } from './store.mjs';

const worker = createJobWorker({
  store: createPgStore({ pool }),
  handlers: {
    'excel-import': async (job) => { /* تنفيذ فعلي (Vercel Sandbox/Workflow) */ return { rows: 120 }; },
    'ai-batch': async (job) => { /* ... */ },
    'report-export': async (job) => { /* ... */ },
  },
  timeoutMs: 5 * 60 * 1000,   // مهلة كل مهمة → failed عند التجاوز
  concurrency: 2,             // عدد المهام المتزامنة في الدورة
  pollMs: 1000,
  onEvent: (event) => { /* job-claimed / job-completed / job-failed / worker-error */ },
});
worker.start();               // حلقة استقصاء مستمرة
// أو بدون حلقة: await worker.runOnce() / await worker.drain({ max })
```

- **المقاول (handler)** يستلم المهمة كاملة بما فيها `payload` (المخزون يحفظ `payload` ولا يعيده في `getJob`)، ويُعيد النتيجة (تُخزَّن في `job.result`). غياب المقاول، أو رمي خطأ، أو تجاوز المهلة → `failed` مع الرسالة في `job.error`، ولا تبقى أي مهمة `running` معلّقة. الاستماع للأحداث (`onEvent`) لا يمكن أن يُسقط العامل حتى لو رمى مستمع خطأ.
- **الذرّية:** في PostgreSQL يتم الحجز بعبارة واحدة `UPDATE … WHERE id = (SELECT … WHERE status='queued' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *` — عدة عمّال (حتى في عمليات مختلفة) يتقاسمون الطابور بلا تكرار ولا تعطيل. `completeJob` يشترط `status='running'` (محاولة إكمال ثانية تُرجع `null`) ويرفض الحالات غير المعروفة.
- **`start()/stop()`:** حلقة استقصاء آمنة التكرار (`start` ثانية أثناء التشغيل لا تفعل شيئاً)؛ `stop()` يوقف الاستقصاء وينتظر انتهاء الدورة الجارية. `runOnce()` و`drain({ max })` للاستدعاء من Cron أو الاختبارات.
- **`createDemoHandlers()`:** مقاولات فورية بلا آثار جانبية (`{ simulated: true, … }`) لعارض الخدمة المحلي فقط: `CONTROL_PLANE_WORKER=1 node server.mjs` يبدأ العامل بها (مع `CONTROL_PLANE_WORKER_POLL_MS` و`CONTROL_PLANE_WORKER_CONCURRENCY`). في الإنتاج استبدلها بمقاولات حقيقية (Vercel Sandbox / Workflow).
- **واجهة التطبيق:** بطاقة «المهام الخلفية» في `src/modules/settings/components/ManagedJobsCard.tsx` (تظهر في صفحة «الاستضافة والخطة» عند `features.sandboxJobs === true`) تستخدم `jobsClient.ts` لإرسال المهام وتتبّع حالتها حتى الاكتمال؛ `e2e/vite-e2e-managed-plugin.ts` يشغّل `createJobsHandler` الحقيقي أمام منصة محلية موقّعة وعامل بـ `createDemoHandlers()` لاختبار المسار كاملاً.
- **الاختبار:** `api/_lib/managed/jobWorker.test.js` (9 اختبارات): دورة الحياة والترتيب والمقاول المفقود والخطأ والمهلة و`start/stop` ومسار HTTP مع مخزن الذاكرة، و3 اختبارات على PostgreSQL حقيقي (قاعدة مؤقتة): 6 مهام عبر عاملين متزامنين تُنفَّذ كل واحدة مرة واحدة بالضبط، تخطّي صف مقفول بـ `FOR UPDATE SKIP LOCKED`، وبقاء النتائج/الفشل عبر نسخ المنصة مع منع الإكمال المزدوج.

## مقاولات التنفيذ الحقيقية (Vercel Sandbox) — `handlers.mjs`

بدلاً من `createDemoHandlers()`، يوفّر `handlers.mjs` مقاولات حقيقية تنفّذ كل نوع مهمة داخل microVM معزول عبر `@vercel/sandbox` (المُحمّل كلياً عند الطلب، فلا يعتمد عليه المرجع وقت البناء):

```js
import { createSandboxHandlers, createVercelSandboxAdapter } from './handlers.mjs';
const handlers = createSandboxHandlers({
  createSandbox: createVercelSandboxAdapter().createSandbox,
  maxVcpus: 4, maxSessionMs: 15 * 60 * 1000, image: 'vercel/sandbox/universal:latest',
});
```

- **التشغيل:** `CONTROL_PLANE_WORKER=1 CONTROL_PLANE_JOB_HANDLERS=sandbox node server.mjs` (التحويلات الاختيارية: `CONTROL_PLANE_SANDBOX_IMAGE`، `CONTROL_PLANE_SANDBOX_REGION`، `CONTROL_PLANE_SANDBOX_MAX_VCPUS`، `CONTROL_PLANE_SANDBOX_MAX_SESSION_MS`).
- **تثبيت الحزمة وبيانات الاعتماد (مُتحقَّق منها على الحزمة الفعلية):** `@vercel/sandbox` (تم التحقق على الإصدار `5.4.1`) تُثبَّت في خدمة المنصة فقط — ملف `control-plane/package.json` يعرّف تبعيات الخدمة المستقلة (`npm install` داخل `docs_dev/vercel-platform/control-plane/`) ولا تدخل في حزمة تطبيق سطح المكتب Electron. بيانات الاعتماد وفق منطق `get-credentials` في الحزمة الفعلية، بأحد مسارين: (1) `VERCEL_OIDC_TOKEN` (تلقائي على Vercel أو عبر `npx vercel link` ثم `npx vercel env pull`)؛ أو (2) **الثلاثية معاً** `VERCEL_TOKEN` + `VERCEL_TEAM_ID` (أو `VERCEL_ORG_ID`) + `VERCEL_PROJECT_ID` — ملاحظة مهمة: `VERCEL_TOKEN` وحده لا يكفي خارج Vercel ويؤدي لخطأ `Missing credentials parameters ... teamId, projectId` أو طلب تسجيل تفاعلي.
- **الاختبار الحي على حساب Vercel:** `node smoke-sandbox.mjs` يشغّل مهمة `report-export` فعلية داخل microVM حقيقي بلا أي سر قاعدة بيانات ويطبع ملف CSV الناتج و`activeCpuDurationMs` ودقائق الحوسبة القابلة للفوترة (يخرج برمز `2` مع إرشاد واضح بالعربية إن كانت بيانات الاعتماد ناقصة). كما أن `api/_lib/managed/sandboxSdkContract.test.js` يختبر `createVercelSandboxAdapter` ضد **الحزمة الحقيقية** (`@vercel/sandbox`) عبر ناقل REST/NDJSON محاكي يطبّق مخططات Zod الفعلية للحزمة — يتحقق من إرسال `networkPolicy` (`{mode:'deny-all'}`) و`persistent:false`، ورفع أرشيف الملفات المضغوط gzip (`run.mjs` و`input.json`)، وتدفّق NDJSON للأمر، وإيقاف الجلسة واستخراج `activeCpuDurationMs` وتغذية عدّاد الاستهلاك وإيقاف الجلسة حتى عند `exitCode ≠ 0`. (يُتخطّى تلقائياً إن لم تكن الحزمة مثبتة، أو يُشغَّل بتحديد `VERCEL_SANDBOX_SDK_DIR`.)
- **الأمان والتكلفة:** لا يُمرَّر أي رابط قاعدة بيانات أو مفتاح إلى الـ Sandbox؛ `networkPolicy` مقيدة (`deny-all` لاستيراد Excel وتصدير التقارير، و`{ allow: ['ai-gateway.vercel.sh'] }` لدفعات AI ببيانات اعتماد Vercel المُدارة)؛ `persistent: false` فلا تُحفظ Snapshots؛ مدة الجلسة من `estMinutes` بسقف `maxSessionMs`، و`vcpus` بسقف `maxVcpus`؛ و`stop()` يُستدعى دائماً في `finally` لإنهاء الفوترة، وتُعاد `activeCpuDurationMs` و`networkTransfer` في `job.result.usage` لاحتساب استحقاق دقائق الحوسبة.
- **سكربتات المشغّل:** ثابتة وموثوقة (لا تُبنى من بيانات المستأجر): تُكتب بيانات المستأجر إلى `input.json` وتُقرأ وقت التشغيل. `ai-batch` يستدعي AI Gateway على عناصر `items` (≤200)، `excel-import` يتحقق من `rows` مقابل `required` (≤20,000 صف) ويعيد `validRows`، و`report-export` يولّد CSV/JSON/HTML (بحد 2MB للمحتوى). مدخلات غير صالحة أو خروج بصيغة غير صحيحة أو `exitCode ≠ 0` → `failed` برسالة مقتطعة، ولا تبقى جلسة مفتوحة.

## ربط المهام ببيانات المستأجر الفعلية — `tenantDataBridge.mjs`

الـ Sandbox يبقى دائماً `deny-all` وبلا أي رابط قاعدة بيانات؛ التعامل مع بيانات المستأجر يتم **خارج microVM** في عامل خدمة المنصة عبر `tenantDataBridge.mjs` (يُفعَّل تلقائياً في `server.mjs` مع `CONTROL_PLANE_JOB_HANDLERS=sandbox`):

- **`report-export` بـ `payload.dataset`:** بدلاً من تمرير الصفوف نصياً في الطلب (الذي يحدّه سقف 32KB)، يمرّر المستخدم `{ "dataset": "sales-invoices" | "customers" | "products", "format": "csv"|"json"|"html", "limit"?: number, "filters"?: { "fromDate"?: "YYYY-MM-DD", "toDate"?: "YYYY-MM-DD" } }`. الجسر يتحقق من القائمة البيضاء الصارمة للـ SQL الثابت ويقرأ الصفوف بمعاملات **`BEGIN READ ONLY`** + `statement_timeout`، مقيّدة دائماً بـ `job.companyId` (المأخوذ من الجلسة في `/api/jobs` وليس من حمولة المستخدم). يمرّر الجسر الصفوف إلى `input.json` للـ Sandbox ليصيغها، وتعيد النتيجة `source: 'tenant-db'` و`dataset` و`truncated` (عند تجاوز السقف الافتراضي 2,000 أو `limit` المطلوب بحد أقصى 50,000 صف). القيم الرقمية تُحوَّل لأرقام JSON والتواريخ لصيغة ISO. تمرير `payload.rows` مباشرةً ما زال مدعوماً كما كان.
- **`excel-import` بـ `payload.entity`:** الكيانات المدعومة: `products` (يتطلب صلاحية `inventory.create`) و`customers` (يتطلب صلاحية `sales.create` — يفرضها `/api/jobs`).
  - **الافتراضي الآمن:** `dryRun` الافتراضي `true` — تُطبَّع الحقول (`nameAr`→`name_ar` وغيرها، مع تجاهل `company_id`/`companyId` القادمة من الصفوف) ويتحقق منها الـ Sandbox فقط دون أي كتابة في قاعدة البيانات.
  - **الكتابة الفعلية:** عند `dryRun: false` (أو `apply: true`) يأخذ الجسر `parsed.validRows` التي أجازها الـ Sandbox ويكتبها **خارج microVM** داخل معاملة واحدة (`BEGIN`/`COMMIT` مع `ROLLBACK` كامل عند أي خطأ) بعد التحقق من وجود `company_id` في `companies` ومن صحة الأرقام والبريد الإلكتروني والأطوال بقوائم أعمدة ثابتة لا تقبل أي عمود إضافي. التكرار في `code` يرفض الدفعة كلها افتراضياً، أو يتخطّى المكرر مع إحصائه في `skipped` و`skippedRows` عند `onDuplicate: "skip"`.
- **عزل وحماية إضافية:** يُعاد فحص حالة المستأجر عند التنفيذ (المستأجر الموقوف/المؤرشف/قيد التجهيز يُرفض فوراً حتى لو كان قد صُفّت مهمته سابقاً)، ويُشترط `companyId` صالح بصيغة UUID، وتُنقّى رسائل الأخطاء من سلاسل الاتصال (`postgres://***@`). مجاميع الاتصال (`pg.Pool` بحد أقصى 2 لكل قاعدة) تُغلق كلها عند إيقاف الخادم.
- **الاختبار:** `api/_lib/managed/tenantDataBridge.test.js` — اختبارات عقود ووحدات بلا شبكة + تكامل على PostgreSQL حقيقي بقاعدة مؤقتة تُحذف تلقائياً: عزل الشركتين داخل نفس القاعدة، منع تسريب بيانات الشركة الأخرى، فلاتر التاريخ، رفض SQL/معاملات غير صالحة، التراجع الذري عند صف سالب السعر، قواعد التكرار (`error`/`skip`)، استيراد المنتجين والعملاء، ورفض المستأجر الموقوف. في `ManagedJobsCard` زر «إدراج مثال» يملأ قالب JSON آمناً لكل نوع مهمة.
- **الاختبار:** `api/_lib/managed/sandboxHandlers.test.js` (10 اختبارات): محوّل `@vercel/sandbox` بمحقون، تنفيذ سكربتات المشغّل الحقيقية بـ Node (استيراد Excel، تصدير بثلاث صيغ، دفعة AI أمام بوابة محلية)، سقف المدة/vCPU وعدم تسريب الأسرار، رفض المدخلات قبل إنشاء الجلسة، `exitCode` ومخرجات غير صالحة مع إيقاف آمن، وتكامل كامل مع `createJobWorker` وحفظ النتيجة.

## احتساب دقائق الحوسبة من استخدام المهام — `computeUsage.mjs`

يربط هذا الملف `job.result.usage` الذي تعيده مقاولات `handlers.mjs` بالاستحقاق الفعلي للمستأجر (`limits.sandboxMinutes`):

- **الاحتساب:** يُؤخذ `activeCpuDurationMs` من نتيجة `sandbox.stop()` أولاً، وإلا زمن الحائط `finishedAt - startedAt` (لأن الفشل أو المهلة يستهلكان حوسبة فعلية)، والتقريب لأعلى لأقرب دقيقة بحد أدنى دقيقة واحدة.
- **التخزين و idempotency:** أحداث من نوع `sandbox.compute` في `cp_usage_events` بمفتاح `sandbox.compute:<jobId>` (قيود UNIQUE في PostgreSQL ومجموعة مفاتيح في الذاكرة) — لا خصم مزدوج حتى لو شغّلت عدّة عمليات الخصم لنفس المهمة. المجموع الشهري يُقرأ بـ `store.getComputeUsage(tenantId, period)` (بتوقيت UTC `YYYY-MM`).
- **العامل:** `createJobWorker({ meterJob: createComputeMeter({ store }) })` يفرض الخصم بعد `completeJob` (وفي حالات الفشل/المهلة)، وأي خطأ في الخصم معزول تماماً: لا يقلب حالة المهمة ويُحتسب في `meterErrors` ويُبث حدث `job-meter-error`. مفعّل في `server.mjs` افتراضياً ويُوقَف بـ `CONTROL_PLANE_METER_JOBS=0`.
- **بوابة الإرسال:** `/internal/jobs` يرفض المهمة إذا كان `usedMinutes + estMinutes > limits.sandboxMinutes` للشهر الحالي بـ `402` و`code: sandbox_minutes_quota` (يحوّلها `/api/jobs` إلى `403 plan-limit-reached` مع `current`). السياق `/internal/runtime/context` يعيد `usage.sandbox = { usedMinutes, limitMinutes, remainingMinutes, period }`، وتعرض صفحة «الاستضافة والخطة» «المستهلك / السقف» في بطاقة حدود الاستخدام.
- **الاختبار:** `api/_lib/managed/computeUsage.test.js` (7 اختبارات: 5 للذاكرة ومسار HTTP الحقيقي `/api/jobs` + 2 على PostgreSQL حقيقي).

## واجهة المشغّل لإدارة الخطط والاشتراكات (Operator Console) — `console.mjs`

واجهة ويب عربية (RTL) مدمجة ومستقلة التبعيات تقدّمها خدمة المنصة نفسها على `GET /console` لإدارة المستأجرين وخططهم:

- **التفعيل (fail-closed):** تُفعَّل واجهة API فقط عند ضبط `CONTROL_PLANE_CONSOLE_TOKEN` بطول **24 حرفاً على الأقل**؛ بدونها تُرجع `/console/api/*` الحالة `503 console_disabled` حتى لو وُجد صفحة HTML. هذا الرمز **مستقل تماماً** عن `PLATFORM_SERVICE_TOKEN` ولا يُمرَّر أبداً في رابط URL — يُرسل فقط في ترويسة `Authorization: Bearer` ويُقارن بزمن ثابت (`timingSafeEqual` على SHA-256)، وتُحفظ نسخته في `sessionStorage` للتبويب فقط مع زر مسح فوري. لا توجد أي ترويسات CORS تسمح لمواقع خارجية بقراءة البيانات، وأي طلب `POST` بترويسة `Origin` مختلفة عن مضيف الخادم يُرفض بـ `403`.
- **الأمان في HTML:** سياسة محتوى صارمة `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`، بلا خطوط أو سكربتات خارجية ولا `onclick=` inline، و`Cache-Control: no-store` و`Referrer-Policy: no-referrer`. الصفحة العامة نفسها لا تحتوي أي بيانات مستأجرين — البيانات تأتي فقط من `/console/api/overview` بعد المصادقة.
- **عدم كشف الأسرار:** نتائج `overview` ونتائج التعديلات تُبنى بقائمة بيضاء (`sanitizeTenant`): لا يُرسل `dbUrl` إطلاقاً (يُرسل فقط `dbConfigured: boolean`) ولا أسرار أو تفاصيل أخطاء التزويد.
- **النقاط:**
  - `GET /console/api/overview` → كتالوج الخطط (`plans`) وقائمة المستأجرين (الحالة، الخطة، `limits`, `features`, رصيد المحفظة الفعلي من `store.getWallet` مع المتبقي، دقائق الحوسبة المستهلكة، `lastAdminChange`).
  - `POST /console/api/tenants/:id/plan` `{ planId, topUpAiAllowance?, syncLimits?, syncFeatures? }` — يغيّر الخطة من كتالوج الخطط الافتراضي (`DEFAULT_PLANS`: `free-trial`، `starter`، `pro`، `business`) أو من `CONTROL_PLANE_PLANS` (JSON)، ويزامن `limits` و`features` تلقائياً (يمكن إيقافها بـ `syncLimits:false` / `syncFeatures:false`) ويضبط `trialEndsAt` تلقائياً للخطة التجريبية. تغيير الخطة **لا يزيل** إيقاف الحساب (`suspended`) تلقائياً، ولا يغيّر سقف رصيد AI إلا عند `topUpAiAllowance: true` (مع الحفاظ على `usedUsd` و`periodEnd`). التغيير ينعكس فوراً في `/internal/runtime/context` الموقّع.
  - `POST /console/api/tenants/:id/status` `{ action: 'activate' | 'suspend' | 'extend_trial', trialDays?, trialEndsAt? }` — تفعيل، إيقاف مؤقت (قراءة فقط)، أو تمديد التجربة بأيام (1..365) أو بتاريخ مستقبلي صالح فقط.
  - `POST /console/api/tenants/:id/wallet` `{ topUpUsd }` أو `{ allowanceUsd }` (+ `periodEnd?` اختياري) — شحن إضافي أو تعيين سقف الرصيد ضمن حدود آمنة (`0..1,000,000$`) دون لمس `usedUsd` أو `reservedUsd`. يتم التحديث ذرياً مع سجل المستأجر في PostgreSQL.
- **التتبّع:** كل تعديل يسجّل `lastAdminChange` على المستأجر ويطبع سطر سجل منظماً (JSON) في خادم المنصة (بلا أسرار).
- **المخزن:** أُضيفت `listTenants()` إلى كل من `createMemoryStore` و`createPgStore` (بلا حاجة لتغيير مخطط الجداول).
- **الاختبار:** `api/_lib/managed/console.test.js` (5 اختبارات عبر HTTP حقيقي): رفض الوضع المعطّل (`503`)، ورموز خاطئة أو في الرابط (`401`) وطلبات `OPTIONS` (`405`) والأصل المتقاطع (`403`)، عدم تسريب `dbUrl`، انعكاس تغيير الخطة والرصيد والإيقاف فوراً على سياق `/internal/runtime/context` الموقّع وعلى حجز رصيد AI الحقيقي (`aiAuthorize`)، وتحقق صحة التحقق من المدخلات، بالإضافة إلى تكامل PostgreSQL حقيقي مع بقاء التغييرات بعد إنشاء مخزن جديد («إعادة تشغيل»).
- **ربط التجهيز الخلفي بالـ Console:** أُضيفت بطاقة «تجهيز مساحة عمل جديدة» أعلى الجدول (`#prov-slug`، `#prov-name`، `#prov-email`، `#prov-pass` لكلمة مرور أولية اختيارية، `#prov-plan`، زر `#btn-provision`) وزر «إعادة التجهيز / استئناف التجهيز» في صفوف المستأجرين بحالة `provisioning` أو `failed` وزر «دخول كمدير» للمستأجرين النشطين ذوي `handoffSso`، مع عرض عداد التقدّم (`completed / planned`) تحت شارة الحالة. النقاط الإضافية:
  - `POST /console/api/provisioning` `{ slug, planId?, companyName?, adminEmail?, adminPassword?, region? }` — يتحقق من الخطة من الكتالوج ويمرّر الطلب إلى طابور التجهيز (`adminPassword` إن وُجدت يجب أن تكون 12+ حرفاً ورقماً، وتُحذف من `input` في `cp_provision_jobs` عند اكتمال المهمة).
  - `POST /console/api/tenants/:id/provision` `{ planId?, adminEmail?, adminPassword? }` — يستأنف أو يعيد تجهيز مساحة موجودة (بنفس `id` للمستأجر).
  - `POST /console/api/tenants/:id/handoff` `{}` — يولّد رابط دخول موحّد لمرة واحدة (`{ ok: true, url: 'https://<host>/?handoff=<token>', email, expiresInSec: 120 }`) للمستأجر `active` الذي يفعّل `features.handoffSso` وبريد مدير معروف (`adminEmail` أو `body.email`)، باستخدام `createHandoffToken` الحقيقي في المنصة. الرابط يُعرض في الواجهة كرابط `<a>` يُبنى عبر DOM API، ولا يُسجَّل الرمز في السجلات.
  - `GET /console/api/overview` يُرجع أيضاً `provisioningEnabled`، وملخص `provisioning` الآمن لكل مستأجر (عدد الخطوات المكتملة/المخططة و`state` و`currentStep` و`failedStep` فقط — بلا رسائل خطأ أو `dbUrl`)، و`recentProvisionJobs` (أحدث 15 مهمة تجهيز ببياناتها الوصفية فقط بلا `input` أو `adminEmail` أو `error`)، وفي صفوف المستأجرين `adminEmail` و`adminUsername` (لا يُحفظ `adminEmail` على سجل المستأجر أثناء التجهيز إلا عند التفعيل).

## تهيئة قاعدة المستأجر بعد الترحيلات — `tenantBootstrap.mjs`

- **لماذا:** الـ Relay في الوضع المُدار يحظر `bootstrap-users` و`migrate` (`managed-forbidden`) لأن المنصة مسؤولة عنهما، و`handoff` يبحث عن مستخدم ببريده في `users`. فبعد `runDrizzleMigrations` (تنشئ الجداول فقط) ينفّذ `server.mjs` مباشرةً `bootstrapTenantDatabase` داخل خطوة `migrate`.
- **ما تنشئه ذرياً في معاملة واحدة تحت قفل استشاري:** شركة واحدة باسم `companyName` (لا تدهس اسم شركة موجودة)، ومستخدم مدير باسم `admin` (الاسم القانوني لـ `relayLogin`) وبريد `adminEmail` (لمطابقة handoff) ودور `admin` وبصمة `hashPasswordNode` من `api/_lib/dbPasswords.js` (`pbkdf2:100000:...`)، ثم البذرة المرجعية الكاملة `drizzle/seeds/default_seed.sql` بفكّ `BEGIN;/COMMIT;` الخارجيين بتحقق صارم (فشل البذرة يرمّد الشركة والمستخدم معاً). لا تنشئ حساب `accountant` تجريبي ثانياً بكلمة مرور مشتركة.
- **Idempotency:** تكرار التنفيذ لا يغيّر كلمة مرور مدير قائم (`initialPassword` تعود `null` فقط عند إنشاء مستخدم جديد) ولا تكرر الجداول المرجعية. تعارض البريد مع `adminUsername` الموجود يُرفض بخطأ واضح، وقاعدة فيها مستخدمون بلا هذا المدير لا تُنشئ مديراً ثانياً.
- **تسليم كلمة المرور:** المدخلة `adminPassword` تُحفظ فقط كقيمة مُمرَّرة وتُحذف من طابور المهام عند الإكمال؛ غير المدخلة تُولَّد عشوائياً (20 حرفاً ورقماً) ولا تُحفظ في سجل المستأجر ولا خطوات الساجا ولا `provisioning` — تُمرَّر في الذاكرة إلى `notify` في `provisioner` (الذي يمرّرها لخطاف `server.mjs` الذي لا يرمي أخطاءً حمايةً من التعويض بعد التفعيل، ويرسلها عبر POST JSON على HTTPS فقط إن ضُبط `CONTROL_PLANE_ADMIN_NOTIFY_WEBHOOK`). والبديل الجاهز فوراً بلا كلمة مرور هو زر «دخول كمدير» في Console عبر handoff SSO (للخطط التي تفعّل `features.handoffSso`).
- **الاختبار:** `api/_lib/managed/tenantBootstrap.test.js` (8 اختبارات: 3 وحدات + 5 تكامل على PostgreSQL حقيقي مع ترحيلات Drizzle الكاملة وتسجيل دخول `relayLogin` وhandoff SSO الفعليين والتراجع الذري وتنقية الطابور ونقطة Console). كما اختُبرت العملية `server.mjs` كاملة مع عامل التجهيز حتى نجاح الدخول بكلمة المرور وعبر handoff.

## طابور التجهيز الخلفي المتين والعامل — `provisionQueue.mjs`

يفصل `provisionQueue.mjs` بين **استقبال طلب التجهيز** (في خادم واجهة المنصة أو نافذة المشغّل) و**تنفيذ ساجا التجهيز** (`provisioner.mjs` في عامل خلفي مستقل):

- **تسجيل مبكر للمستأجر النائب (Placeholder):** فور استدعاء `enqueue` (سواء من `POST /internal/provisioning` الموقّع بـ HMAC أو من Console) يُسجَّل المستأجر أو يُحدَّث ليصبح `status: 'provisioning'` مع `provisioning: { state: 'running', plannedSteps: [...], completedSteps: [], ... }` مطابقاً لخطة الخطوات الفعلية (`plannedStepsForPlan` في `provisioner.mjs`). وبما أن `findTenantByHost` يطابق `<slug>.<baseDomain>` عبر `findTenantBySlug` حتى قبل وجود النطاق في `domains`، فإن فتح النطاق في المتصفح من أول ثانية يعيد `200` بحالة `provisioning` ويعرض شاشة التقدّم المباشرة بدلاً من `404 unknown_tenant` أو `502`.
- **عدم التكرار على مستوى قاعدة البيانات:** جدول `cp_provision_jobs` له فهرس فريد جزئي `CREATE UNIQUE INDEX ... ON cp_provision_jobs (slug) WHERE status IN ('queued', 'running')`. حتى لو أرسلت خدمتا API متزامنتان في لحظة واحدة طلب تجهيز لنفس النطاق الفرعي، فلا يُدرج إلا صف نشط واحد في PostgreSQL ويحصل الجميع على نفس `jobId` (`duplicate: true` عند وجود مهمة نشطة سابقة). بعد اكتمال المهمة أو فشلها نهائياً يمكن إنشاء صف مهمة جديد لنفس النطاق بحرية. وعلى المستأجر النشط `alreadyActive` تُعاد النتيجة دون إنشاء مهمة ما لم يُمرَّر `force: true` صراحةً.
- **حجز ذرّي وإيجار زمني للتعافي من الأعطال:** `claimNextProvisionJob` يستخدم `FOR UPDATE SKIP LOCKED` في PostgreSQL، ويضبط `lease_until = now + leaseMs` (افتراضي 15 دقيقة، و`attempts` يُزاد عند كل حجز). إذا تعطّل عامل أثناء تنفيذ خطوة، تبقى المهمة `running` إلى أن تنتهي مدة الإيجار ثم يلتقطها عامل آخر تلقائياً بدلاً من ضياعها.
- **إعادة المحاولة التلقائية بتراجع أسي:** فشل الخطوات العابر يعيد الجدولة عبر `requeueProvisionJob` بمهلة `retryDelayMs × 2^(attempts-1)` (سقف 10 دقائق افتراضياً) مع الحفاظ على المستأجر في `status: 'provisioning'` وحالة تقدّم `running` كي لا تومض شاشة الفشل أمام المستخدم أثناء التعافي التلقائي. أما رفض الإعداد (`state: 'rejected'` مثل نقص إعدادات الخطة المخصّصة أو حساب موقوف) فيُنهي المهمة فوراً بلا محاولات إضافية. عند نفاد المحاولات (`maxAttempts`، افتراضي 3) تُصبح المهمة `failed` ويُضبط المستأجر `status: 'failed'` و`provisioning.state: 'failed'`.
- **معالجة حالة `failed` في التطبيق والمستهلكين:** حتى لا يسقط مستأجر فشل تجهيزه في `502` (لغياب `dbUrl`) أو يحاول فتح قاعدة نصف مهيأة: يسمح `tenantResolver` لحالة `failed` بغياب `dbUrl` ولا يخزّن سياقها في الكاش، ويعرض `main.tsx` عليها `ManagedProvisioningScreen` بحالة الفشل ورابط الدعم وزر إعادة المحاولة (`appMode.managedAllowsApp()` يعيد `false` و`isManagedReadOnly` يشمل الحساب الموقوف)، بينما ترفض بوابات البيانات (`relayHandler.js` و`aiProxy.js` و`jobs.js` و`handoff.js` و`/internal/ai/authorize` و`/internal/jobs` في المنصة) الحالة `failed` قبل لمس قاعدة البيانات (`423 tenant-provisioning` في طبقة التطبيق و`403` في طبقة المنصة).
- **نظافة الأسرار والبيانات الشخصية:** بيانات `input` للمهمة (مثل `adminEmail` والخطة) ورسائل الخطأ (`error`) تبقى في المخزن فقط للعامل الداخلي: تُعاد في `claimNextProvisionJob` تحت المفتاح `payload`، ولا تظهر في `getProvisionJob` أو `getPublicStatus` أو سياق التشغيل العام. ورسالة `error` المحفوظة داخلياً تُنقّى من بيانات اعتماد روابط PostgreSQL (`postgres://***@`) وتُقتطع إلى 500 حرف. وإذا أُرسلت `adminPassword` فيُحذف هذا المفتاح من عمود `input` (JSONB) في `completeProvisionJob` عند أي حالة نهائية (`completed` أو `failed`) — على الذاكرة وPostgreSQL. ولا يُسمح للتجهيز بإحياء حساب `suspended` أو `archived` (`409 tenant_suspended_or_archived`).
- **فصل دوري الإنتاج (API فقط مقابل عامل):** `createProvisioningQueue({ plane, store, provisioner })` يقبل `provisioner: null` في عقدة API بحيث تقبل `/internal/provisioning` وتسجّل المهام في PostgreSQL دون أن تلتقطها (`runOnce()` يعيد `null` عند غياب منفّذ). في `server.mjs`:
  - نقطة الاستقبال الموقّعة تعمل دائماً على أي مخزن.
  - تُبنى محوّلات التنفيذ تلقائياً عند ضبط `NEON_API_KEY` (أو `CONTROL_PLANE_NEON_API_KEY`) + `NEON_ORG_ID` اختيارياً (و`NEON_API_BASE_URL` اختياري لتوجيه الطلبات لبيئة اختبار محلية بدلاً من `https://console.neon.tech/api/v2`). الخطط المشتركة تحتاج Neon فقط (مع تنفيذ ترحيلات `electron/migrationRunner.js` عبر `runDrizzleMigrations({ connectionString })` **ثم** تهيئة البذرة `bootstrapTenantDatabase` فوراً في خطوة `migrate` نفسها)، والخطط المخصّصة تحتاج أيضاً `VERCEL_TOKEN` (+ `VERCEL_TEAM_ID`) و`CONTROL_PLANE_PUBLIC_URL` و`MAGHZ_RELAY_SECRET`.
  - تُشغَّل حلقة العامل الخلفي بضبط `CONTROL_PLANE_PROVISION_WORKER=1` (تُفصل عن `CONTROL_PLANE_WORKER` الخاص بمهام Sandbox حتى لا تُنشأ قواعد بيانات عن غير قصد). متغيرات الضبط: `CONTROL_PLANE_PROVISION_ATTEMPTS` و`CONTROL_PLANE_PROVISION_RETRY_MS` و`CONTROL_PLANE_TENANT_DB_SSL=1` (فرض TLS صارم عند الحاجة — Neon URL الذي يحوي `sslmode=require` يعمل تلقائياً بلا هذا المتغير). الإغلاق النظيف `SIGINT`/`SIGTERM` يوقف عامل التجهيز أيضاً.
- **الاختبار:** `api/_lib/managed/provisioningQueue.test.js` (10 اختبارات عبر HTTP حقيقي: 8 للذاكرة + 2 تكامل PostgreSQL حقيقي). تغطي: التوقيع والطابع الزمني ونافذة الإعادة (401) والتعطيل المغلق (`503`) و405، ظهور المستأجر النائب فوراً عبر `createPlatformClient`/`createTenantResolver` بلا `dbUrl` أو بريد مدير، منع المهام والذكاء أثناء التجهيز، idempotency التزامني، قواعد المدخلات وحماية `suspended`، إعادة المحاولة بتراجع أسي بلا وميض فشل مع تنقية كلمات المرور وعدم استلام مهام قبل حلول `runAfter`، الفشل النهائي وظهوره في `tenantResolver` ثم إعادته بنجاح من Console بنفس `tenantId`، فشل الإعداد الفوري بلا إعادة، الاسترداد من انتهاء الإيجار بعد «تعطّل العامل»، واجهة Console (CSP والنقاط والصلاحيات و`Origin` وعدم تسريب البريد)، وعلى PostgreSQL: 4 طلبات متسابقة على خادمي HTTP ومخزنين `pool` مستقلين تُنتج صفاً نشطاً واحداً وحجزاً واحداً فقط عبر `SKIP LOCKED`، والفهرس الجزئي يسمح بسجل جديد بعد اكتمال السابق، وفصل عقدة API (بلا محوّلات) عن عامل التنفيذ. كما اختُبر `server.mjs` كعملية مستقلة على PostgreSQL.
