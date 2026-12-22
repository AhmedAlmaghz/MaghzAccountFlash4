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

- الحالة (المحافظ، الحجوزات، nonces، أحداث الاستخدام، المهام) في الذاكرة — استبدلها بقاعدة بيانات حقيقية في الإنتاج.
- `authorize` و`commit` و`usage` وإنشاء المهام كلها idempotent حسب `requestId` / `idempotencyKey`.
- المهام (`/internal/jobs`) تتطلب `features.sandboxJobs=true` و`limits.sandboxMinutes > 0`، وتُرفض إذا تجاوز `estMinutes` الاستحقاق (`402`). التنفيذ الفعلي (Sandbox/Workflow) خارج نطاق المرجع — المرجع يسجّل المهمة فقط.
- الأسعار: `prices` لكل نموذج (دولار لكل 1000 توكن)، والافتراضي `defaultPricePer1kUsd`.
- اختبار العقد: `api/_lib/managed/platformContract.test.js` يشغّل هذه الخدمة فعلياً مع `platformClient` الحقيقي.
