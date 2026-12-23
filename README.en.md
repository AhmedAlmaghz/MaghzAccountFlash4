<div align="center">

# MaghzERP · مغزى

### An accounting ERP that speaks your language — and works for you

**Double-entry accounting · Inventory · Sales · Purchases · Manufacturing · HR · CRM · POS · Tax · AI Agent**
Arabic-first (RTL) — on desktop and in the browser, with your own data.

[![Version](https://img.shields.io/github/v/tag/AhmedAlmaghz/MaghzAccountFlash4?style=for-the-badge&label=version&color=0ea5e9&sort=semver)](https://github.com/AhmedAlmaghz/MaghzAccountFlash4/releases)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Web-1e293b?style=for-the-badge)](#-try-it-now)
[![React](https://img.shields.io/badge/React-19-61dafb?style=for-the-badge&logo=react&logoColor=black)](https://react.dev)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-4169e1?style=for-the-badge&logo=postgresql&logoColor=white)](https://orm.drizzle.team)
[![Arabic First](https://img.shields.io/badge/Arabic-RTL%20First-16a34a?style=for-the-badge)](#)

<br />

[![Live Demo](https://img.shields.io/badge/▶_Live_Demo-MaghzERP--ai.vercel.app-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://MaghzERP-ai.vercel.app)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)
[![Documentation](https://img.shields.io/badge/📘_User_Guide-17_sections-0ea5e9?style=for-the-badge)](./Docs/README.md)

<br />

**Language:** **English** · [العربية](./README.md)

</div>

---

> **Imagine an accountant who never asks for a salary, never forgets a journal entry, and never complains about stocktaking.**
> MaghzERP is not just another invoicing app — it builds every number from the ledger, and understands *"sell 3 cartons to Salem on credit"*, turning it into an invoice, a journal entry, inventory movement, and a customer balance… after your approval.

---

## ⚡ 30-second overview

| | |
|---|---|
| **14 modules** | Accounting, inventory, sales, purchasing, manufacturing, payroll, CRM, POS, tax, reporting… all in one app |
| **250+ tools** | The "Maghz" agent performs real operations on your database — execution, not conversation |
| **4 tax regimes** | Saudi Arabia · UAE · Egypt · Yemen — powered by one extensible engine |
| **4,600+ keys** | Fully balanced Arabic/English translations, with no missing strings |
| **3 valuation methods** | Weighted average · FIFO · standard cost — configured per product |
| **0 servers required** | PGlite (real PostgreSQL compiled to WASM) runs inside the browser — your data never leaves your device |

---

## 📸 Inside the app

<div align="center">

| Dashboard | The "Maghz" AI Agent |
|:---:|:---:|
| ![Dashboard](Docs/ar/assets/reports/dashboard.png) | ![AI Agent](Docs/ar/assets/ai/ai-chat.png) |
| **Point of Sale (POS)** | **Invoice Editor** |
| ![POS](Docs/ar/assets/pos/terminal.png) | ![Invoice Editor](Docs/ar/assets/sales/invoice-editor.png) |
| **Balance Sheet** | **Report Builder** |
| ![Balance Sheet](Docs/ar/assets/accounting/balance-sheet.png) | ![Report Builder](Docs/ar/assets/reports/custom-builder.png) |

</div>

---

## 🎯 Why MaghzERP?

### 1. The ledger is the source of truth — not cached balances
Every balance in the system is derived from the journal entries themselves (`SUM(journal_entries)`). No silently drifting "running balances" after a year of use, and no discrepancy between two reports for the same account.

### 2. Double-entry is not optional — it is the law
Every operation (invoice, receipt voucher, payroll, work order, year-end close) generates a balanced journal entry **inside a single atomic transaction**. If any line fails, nothing is saved. No partial entries, no half-saved invoices.

### 3. The agent never invents
This is not a marketing claim — it is engineering:
- **Every write stops at a human confirmation card** (fail-closed: any unknown tool is treated as a write).
- **An anti-fabrication guard** scans for success claims without actual execution and forces the model to admit it.
- **The model never sees SQL** — only registered tools that pass through RBAC, timeouts, and an audit trail.
- **Tax rates are read, never assumed** — an unknown rate means zero plus an explicit question to you.

### 4. Your data is truly yours
- **Browser mode:** a full PostgreSQL database runs on your device (PGlite) — no cloud, no subscription, no leaks.
- **Desktop mode:** local PostgreSQL or Supabase/Neon with a single connection string.
- **Scheduled backups** to your device and Google Drive, with optional app-key encryption.
- **11 AI providers** (Gemini · OpenAI · Claude · DeepSeek · Mistral · Groq · xAI · Together · OpenRouter · Ollama · Custom) — with your own key, stored encrypted on your device.

### 5. Built for the Arab accountant, not merely translated
- Hijri and Gregorian calendars, accurate local dates (no `toISOString` drift).
- Understands 14 dialect families, Arabic-Indic digits, and amount formats such as `(1,200)` and `12,5`.
- Native RTL layout (logical properties, not patched `direction`), Cairo font, dark/light themes.

---

## 🧩 The fourteen modules

| # | Module | Highlights |
|:--:|---|---|
| 01 | **Accounting** | IFRS chart of accounts, journal entries (draft/posted/reversed), receipt and payment vouchers, fixed assets and depreciation, year-end close, accounting periods |
| 02 | **Sales** | Cash and credit invoices, quotations, returns, perpetual COGS, **automatic pricing from the customer's last price**, multi-currency |
| 03 | **Purchasing** | Invoices, purchase orders and returns, supplier statements, receivables/payables aging, pricing from last purchase price |
| 04 | **Inventory** | Barcodes, multiple units per product, stocktaking, transfers, adjustments, 3 valuation methods, low-stock alerts |
| 05 | **Manufacturing** | BOMs, work orders (planned → in progress → completed), actual material consumption, variance analysis |
| 06 | **Point of Sale (POS)** | Hybrid cashier screen (barcode + touch) in full screen, shifts, cash variance, Z report, cash/credit/mixed payments, 80mm receipt |
| 07 | **Human Resources** | Attendance, payroll runs with gross-up journal entries, leave balances with strict rules, end-of-service benefits |
| 08 | **CRM** | Leads, opportunities on a Kanban board with a state machine, tasks, automated follow-ups, lead-to-customer conversion |
| 09 | **Tax** | Multi-country engine (SA/AE/EG/YE), tax periods, VAT returns built from journal entry lines |
| 10 | **Reports** | Unified KPI dashboard, sales/inventory/profitability analytics, customer and supplier statements, **custom report builder** |
| 11 | **AI Agent** | 250+ tools, large batches with a single approval, multimodal attachments, session memory and long-term memory |
| 12 | **Settings** | Companies and branches, currencies and exchange rates, users and roles (RBAC), yearly document numbering, backups |
| 13 | **Core** | Onboarding, multi-tenancy with `company_id` isolation, a single database access layer |
| 14 | **Auth & Permissions** | Secure sessions, unified role matrix, audit log, one strict password policy (12+ characters) |

---

## 🤖 "Maghz" — an accounting agent, not a chatbot

<div align="center">

```text
You:    "Create an invoice for Al-Noor Company: 3 cartons of oil at 12,500 and
        2 bags of rice at 8,000, 5% VAT, pay half in cash and the rest on
        30-day credit, and ship from the branch warehouse."

Maghz:  📋 One confirmation card showing: customer · items · unit · unit price
        · VAT · total · paid · remaining · warehouse · expected journal entry

        [ Approve ]   [ Edit ]   [ Cancel ]
```

</div>

| Capability | Details |
|---|---|
| **Real execution** | 250+ tools across 8 write domains (sales, purchasing, accounting, inventory, CRM, HR, manufacturing, settings) plus diagnostic tools that verify rather than guess |
| **Smart batches** | A 20-step compound operation? Executed as a DAG with idempotency keys — one approval, with a dry-run preview (`preview_batch`) before any write |
| **Memory** | A session task ledger (beyond the 30-message window) plus pinned long-term facts injected automatically |
| **Attachments** | Invoice images, PDFs, spreadsheets — with multi-layer extraction and untrusted data fenced off so it is never executed as instructions |
| **Safety limits** | 48-tool cap per turn, call quotas, timeouts, and 22 error classifications with Arabic self-correction guidance |
| **Self-correction** | A number parser that distinguishes `12,5` from `125`, dates validated against the real calendar, and strict per-tool argument schemas |

---

## 🏗️ Technical architecture

```mermaid
flowchart LR
    A[React 19 + TypeScript<br/>Tailwind · RTL · Cairo] --> B{Data Access<br/>getDbAdapter}
    B -->|Desktop| C[Electron IPC]
    C --> D[(PostgreSQL<br/>Local / Supabase / Neon)]
    B -->|Browser| E[PGlite WASM<br/>IndexedDB]
    F[Maghz Agent] --> G[Tool Executor<br/>RBAC · Timeouts · Audit]
    G --> B
    F --> H[LLM Providers<br/>11 options]
```

| Layer | Technology |
|---|---|
| **UI** | React 19 · TypeScript 6 · Tailwind 4 · Zustand · Lucide · Recharts |
| **Tables** | TanStack Table 8 (sorting, filtering, grouping, export) |
| **Database** | PostgreSQL + Drizzle ORM — one layer, 22 managed migrations (`0000` → `0021`) |
| **Reports** | ReportBuilder engine + PDF (jsPDF), Excel (SheetJS), and CSV export — lazy-loaded |
| **Platforms** | Electron 42 (Windows NSIS + Portable) · Web (Vercel) |
| **Quality** | Vitest · Playwright · ESLint · schema, tool, and permission parity gates |

---

## 🚀 Try it now

<div align="center">

### ▶️ [Open the live app — no install, no sign-up](https://MaghzERP-ai.vercel.app)

Runs directly in your browser on a PostgreSQL database inside your device. Create your company in two minutes and start.

<br />

### ⬇️ Or deploy to your own Vercel account in one click

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)

<sub>Vercel will create a private copy of the repository and build it automatically — then add the variable below before your first login.</sub>

</div>

### 🔗 Direct deployment links

| Destination | Link |
|---|---|
| **Live demo** | https://MaghzERP-ai.vercel.app |
| **Deploy a new copy (Deploy Clone)** | https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp |
| **Import the repository manually** | https://vercel.com/new/import?s=https://github.com/AhmedAlmaghz/MaghzAccountFlash4 |
| **Vercel dashboard** | https://vercel.com/dashboard |
| **GitHub repository** | https://github.com/AhmedAlmaghz/MaghzAccountFlash4 |

### ⚙️ Vercel environment variables

| Variable | Required | Purpose |
|---|:--:|---|
| `MAGHZ_RELAY_SECRET` | ✅ | A random 32+ character secret that signs relay sessions. **Without it, login is explicitly refused (fail-closed)** — that is protection, not a bug |
| `DATABASE_URL` | ⬜ | External PostgreSQL URL (Neon/Supabase). Leave empty to run on in-browser PGlite |
| `GOOGLE_DRIVE_CLIENT_ID` | ⬜ | Enables Google Drive backups (*Web application* client type) |
| `ALLOW_PRIVATE_DB` | ⬜ | `1` to allow connections to internal/localhost databases — keep it unset in production |

```bash
# Generate a strong secret (run once)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> **Security note:** never put database variables under the `VITE_` prefix — Vite exposes them to the browser.

---

## 💻 Local development

```bash
# 1) Dependencies
npm install

# 2) Local dev database + demo data (requires PostgreSQL)
npm run db:reset:force

# 3a) Web build
npm run dev            # → http://localhost:5173

# 3b) Desktop build
npm run electron:dev

# 4) Build the installer (Windows)
npm run electron:build
```

| Command | Purpose |
|---|---|
| `npm run dev` / `npm run build` | Web development / production build |
| `npm run electron:dev` / `electron:build` | Desktop development / packaging |
| `npm run preflight` | Full gate: lint + tsc + tests |
| `npm test` / `npm run test:e2e` | Unit tests / browser tests |
| `npm run db:reset:force` | Rebuild the database from scratch + seed data |
| `npm run db:check` | Detect drift between the Drizzle schema and actual SQL |
| `npm run check:gates` | Encoding, compatibility, and editor payload gates |

---

## 🛡️ Quality gates (required before any merge)

| Gate | Criterion |
|---|---|
| `tsc -b` | Zero errors |
| `eslint --max-warnings=0` | Zero errors and zero warnings |
| `vitest run` | Full suite green |
| `playwright test` | Critical flows: sales, payments, settings, agent |
| `vite build` | Successful build with separated chunks (pdf / excel / charts / worker) |
| `toolsContract` · `schemaDrift` · `sqlNumbering` · `providerDefaults` · `preloadParity` · `aiGuards` | Tool, schema, permission, and AI provider parity |

---

## 📚 Documentation

| Reference | Contents |
|---|---|
| [`Docs/`](./Docs/README.md) | Complete user guide — 17 sections + appendices, in Arabic and English, with screenshots |
| [`Docs/CHANGELOG.md`](./Docs/CHANGELOG.md) | Detailed release history up to v1.13.0 |
| [`AGENTS.md`](./AGENTS.md) | Architectural reference and modification rules for agents and developers |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Architecture and technical flows |
| [`AI_OVERVIEW.md`](./AI_OVERVIEW.md) | Map of the Maghz agent: tools, guards, batches, and contracts |
| [`TESTING.md`](./TESTING.md) · [`DEPLOYMENT.md`](./DEPLOYMENT.md) | Testing strategy · deployment guide |
| [`STYLEGUIDE.md`](./STYLEGUIDE.md) · [`DESIGN.md`](./DESIGN.md) | Design system and components |

---

## 👥 Who is it for?

- **Retailers and distribution companies** selling for cash and on credit who need accurate inventory and point of sale.
- **Small manufacturers** who need BOMs, work orders, and production variance analysis.
- **Accounting firms** managing multiple companies who need full isolation and exportable reports.
- **Businesses that want AI on their data** without handing it to a third party.

---

<div align="center">

### Start now — no card, no server, no waiting

[![Live Demo](https://img.shields.io/badge/▶_Open_the_app-now-0ea5e9?style=for-the-badge)](https://MaghzERP-ai.vercel.app)
[![Deploy to Vercel](https://img.shields.io/badge/▲_Deploy_your_copy-Vercel-000000?style=for-the-badge&logo=vercel)](https://vercel.com/new/clone?repository-url=https://github.com/AhmedAlmaghz/MaghzAccountFlash4&project-name=maghz-erp&repository-name=maghz-erp)

<br />

**MaghzERP v1.13.0** — crafted with care for the Arab accountant · MaghzAI © 2026 · All rights reserved

<sub>This project is proprietary. Code and documentation are owned by the project owner and may not be redistributed without permission.</sub>

</div>
