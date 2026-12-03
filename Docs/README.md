---
title: "MaghzAccountPro — User Documentation / توثيق المستخدم"
sidebarTitle: "MaghzAccountPro"
slug: "README"
group: "الدليل / Guide"
language: "ar,en"
created: 2026-09-12
version: "0.36.17"
author: "Ahmed Almaghz"
---
# MaghzAccountPro — User Documentation / توثيق المستخدم

> Official user guide for **MaghzAccountPro** — an integrated ERP accounting system for SMEs.
> الدليل الرسمي لنظام **MaghzAccountPro** — نظام ERP محاسبي متكامل للمنشآت الصغيرة والمتوسطة.

| Language / اللغة | Start here / ابدأ من هنا |
|---|---|
| 🇬🇧 **English** | [en/index.md](./en/index.md) |
| 🇸🇦 **العربية** | [ar/index.md](./ar/index.md) |

Both guides mirror the same 17 sections plus appendices, with **112 screenshots** in each language folder (`en/assets/`, `ar/assets/`), captured at 2× resolution from the running app.

كلا الدليلين يغطي نفس الأقسام الـ17 إضافة إلى الملاحق، مع **112 لقطة شاشة** في مجلد كل لغة (`en/assets/`، `ar/assets/`)، ملتقطة بدقة 2× من التطبيق الفعلي.

Each guide documents the current release **v0.36.16** — same structure, same numbers, same screenshots.

كل دليل يوثّق الإصدار الحالي **v0.36.16** — نفس البنية، نفس الأرقام، نفس لقطات الشاشة.

---

## Structure / البنية

```
Docs/
├── README.md          ← this landing page / هذه الصفحة
├── CHANGELOG.md       ← raw release history / سجل الإصدارات الكامل
├── docs.json          ← Mintlify navigation / خريطة التنقل
├── ar/                ← Arabic guide (source of truth) / الدليل العربي (المصدر)
│   ├── CONVENTIONS.md
│   ├── index.md
│   ├── 01-introduction … 17-tax-jurisdictions
│   ├── Examples/      ← 10 solved scenarios / سيناريوهات محلولة
│   ├── 99-appendix/   ← glossary, permissions, shortcuts, troubleshooting, FAQ
│   └── assets/        ← 112 screenshots / لقطة شاشة
└── en/                ← English guide / الدليل الإنجليزي
    ├── CONVENTIONS.md
    ├── index.md
    ├── 01-introduction … 17-tax-jurisdictions
    ├── Examples/
    ├── 99-appendix/
    └── assets/        ← 112 screenshots / لقطة شاشة
```

## Where to find what / أين تجد ماذا

| Need / الحاجة | Arabic | English |
|---|---|---|
| **First run & login** | `02-getting-started/` | `02-getting-started/` |
| **Screen layout & search** | `03-interface/` | `03-interface/` |
| **Company, VAT, numbering** | `04-settings/` | `04-settings/` |
| **Users, roles, permissions** | `05-users-roles/` | `05-users-roles/` |
| **Journal entries & statements** | `06-accounting/` | `06-accounting/` |
| **Products, stock, valuation** | `07-inventory/` | `07-inventory/` |
| **Invoices, customers, returns** | `08-sales/` | `08-sales/` |
| **Suppliers, purchase orders** | `09-purchases/` | `09-purchases/` |
| **Cashier & shifts** | `10-pos/` | `10-pos/` |
| **BOM & work orders** | `11-manufacturing/` | `11-manufacturing/` |
| **Employees, payroll** | `12-hr/` | `12-hr/` |
| **Leads & opportunities** | `13-crm/` | `13-crm/` |
| **Dashboard & 30 reports** | `14-reports/` | `14-reports/` |
| **"Maghz" AI assistant** | `15-ai-assistant/` | `15-ai-assistant/` |
| **Rates & FX revaluation** | `16-multicurrency/` | `16-multicurrency/` |
| **Tax jurisdictions** | `17-tax-jurisdictions/` | `17-tax-jurisdictions/` |
| **Full worked examples** | `Examples/` | `Examples/` |
| **Glossary & troubleshooting** | `99-appendix/` | `99-appendix/` |

## Maintenance rule / قاعدة الصيانة

Any feature change must be reflected in **both** guides — Arabic first, then English — keeping section structure, image paths, and the terminology tables in each guide's `CONVENTIONS.md` in sync.

أي تغيير في الميزات يجب أن ينعكس على **الدليلين** — العربي أولاً ثم الإنجليزي — مع الحفاظ على تطابق البنية ومسارات الصور وجداول المصطلحات في `CONVENTIONS.md` لكل دليل.

**Reference numbers that must never drift / أرقام مرجعية لا يجوز أن تنحرف:**

| Fact / الحقيقة | Value / القيمة |
|---|---|
| Release / الإصدار | `v0.36.16` (from `package.json`) |
| Operational modules / الوحدات التشغيلية | 14 |
| Navigation groups / مجموعات التنقل | 12 |
| Permissions / الصلاحيات | 56 in 12 groups |
| Roles / الأدوار | 6 |
| Reports / التقارير | 30 + custom builder = 31 entries |
| Database tables / جداول قاعدة البيانات | 72 |
| Screenshots per language / لقطات لكل لغة | 112 |

> Verify with `node scripts/docs-lint.mjs` and `node scripts/docs-validate.mjs` — both must report zero problems.

## Version history / سجل الإصدارات

See [CHANGELOG.md](./CHANGELOG.md) — the guide version always matches `package.json` (`version`).
راجع [CHANGELOG.md](./CHANGELOG.md) — رقم الدليل يطابق `package.json` دائماً.
