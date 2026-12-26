---
title: "The \"Maghz\" AI Agent"
sidebarTitle: "The \"Maghz\" AI Agent"
description: "An integrated assistant that runs system operations through explicit tools: it reads from the database, and writes only after you approve a confirmation card."
slug: "en/15-ai-assistant/index"
group: "\"Maghz\" AI Assistant"
language: "en"
created: 2026-09-12
version: "1.16.0"
author: "Ahmed Almaghz"
---

# The "Maghz" AI Agent

![The chat window with the "Maghz" AI agent](../assets/ai/ai-chat.png)

<Info>
"Maghz" is not a chatbot that learned accounting from the internet — it is a chat interface over **the
system's own tools**. When you ask "what is customer Al-Amal's balance?", it does not guess: it calls a
search tool, which reads from your database, and then formulates the answer. When it asks to write, the
operation stops at a confirmation card until you click Approve. That separation between reading and
writing is what makes it safe to use on your books.
</Info>

- **Access:** Sidebar ← AI agent (`/ai`)
- **Permissions:** `ai.use` to use it, `ai.settings` for the settings page
- **Setup:** `/settings/ai` — configured by the super admin or the admin

---

## The request cycle: from your question to a documented number

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant E as Maghz engine
    participant R as Tool router
    participant D as Database
    U->>E: "What is the balance of Al-Amal Company?"
    E->>R: Request tool search.customers
    R->>R: Check tool permission (RBAC)
    R->>D: Tolerant name query
    D-->>R: Customer record + balance
    R-->>E: Tool result
    E-->>U: Text reply + success badge + suggestions
    Note over U,E: Writing stops here until approval
    U->>E: "Create an invoice for 150,000"
    E-->>U: Amber confirmation card (approve / reject)
    U->>E: Approve
    E->>D: sales.create_invoice, then post
    D-->>E: Invoice number INV-...
    E-->>U: Confirmation + document number + link
```

<Note>
The agent knows no balance except from a tool. If it did not call a read tool, there is no number in
its reply. That is what "never invents numbers" means in practice: every figure in its conversation
has a corresponding database query behind it.
</Note>

---

## The three entry points

| Entry point | How to open it | When to use it |
|---|---|---|
| **Full chat page** | Sidebar ← AI agent (`/ai`) | Long sessions, browsing previous sessions, exporting the conversation |
| **Floating chat** | The round button at the bottom of the screen, or **Ctrl+Shift+K** | A quick question while working without leaving the page (full screen on mobile) |
| **Quick suggestions** | Chips above the input field (sales / invoice / inventory / report) | A fast start without typing |

- **Ctrl+K** is reserved for the Command Palette, the floating chat uses **Ctrl+Shift+K**, and
  **Escape** closes it.
- The floating button appears for anyone with `ai.use`, even before the assistant is configured, so it
  can show the setup card the first time.
- On the `/ai` page the floating button hides automatically — there is no need for two layers of chat.

---

## Chat features

| Feature | Description |
|---|---|
| Sessions drawer | Every conversation is saved under an automatic name; search, rename, delete, or switch — sessions live in the database and survive closing the app |
| Regenerate | A button on the last reply to produce it again |
| Markdown rendering | Headings, lists, and **tables** rendered in the correct direction |
| Suggestion chips | After every reply: a direct jump to a page, or a prompt for the next step ("post the last invoice") |
| Voice input | The microphone button dictates according to browser support; the button cycles: microphone ⇄ send ⇄ stop |
| Processing indicator | "Thinking" with a stop button (■) to cut generation short |
| Conversation export | From `/ai`: download the current session as JSON or Markdown |

---

## Attachments

From the paperclip next to the input field: **a file from your device** or **a photo from the camera**.

| Type | Limit | Processing |
|---|---|---|
| Images (JPG/PNG/WebP/GIF) | 5 MB | Downscaled to a 1600 px maximum side at JPEG quality, with EXIF/GPS data stripped before the file leaves your device |
| PDF | 10 MB, first 5 pages | Text is extracted locally and sent as text |
| Spreadsheets (XLSX/XLS/CSV) | 10 MB | The table text is extracted locally with a summary preview |
| Audio (MP3/WAV/M4A/OGG) | 10 MB | Sent as-is for processing |

<Warning>
Binary file data is not stored in the database with the conversation — only a text description of the
file remains. EXIF scanning happens on your device before sending, so the location data in your photos
never leaves your machine.
</Warning>

- **Duplicate files are blocked**: a SHA-256 fingerprint prevents sending the same file twice in one message.
- **A per-message cap on attachment text**: very large files are summarized to protect the context window.

---

## Capabilities: tools, not text

| Category | Examples | Approximate count |
|---|---|---|
| Entity search | `search.customers`, `search.products`, `search.sales_invoices` — typo-tolerant search | ~35 |
| Reading and reporting | KPIs, account ledgers, party statements, receivables aging, sales, inventory, and CRM analytics | ~70 |
| Writes (require confirmation) | Create, edit, delete, and post: `accounting.create_entry`, `sales.create_invoice`, plus purchases, inventory, and settings | ~125 |
| Human resources | Attendance, leave requests, **a payroll run in three stages: preview → generate → post** | ~23 |
| Composite handlers | Create and post an invoice in one step, a full payroll cycle, convert a lead into an opportunity | 7 |
| Navigation | `app.list_pages`, `app.navigate` | 2 |
| Diagnostics | Why won't this invoice post? Where are the unbalanced entries? | 2 |
| Batch queues | Prepare, resume, batch status | 3 |

<Note>
Not every tool is sent on every turn. The tool router selects only what is needed (capped at **48 tools**
per turn) based on the topic of your request, which keeps responses faster and more accurate than
flooding the model with hundreds of tools.
</Note>

---

## The security model

```mermaid
flowchart LR
    A["User request"] --> B{"Tool or text?"}
    B -->|Read| C["Permission check"]
    B -->|Write| D["Amber confirmation card"]
    D -->|Reject| E["Nothing executed"]
    D -->|Approve| C
    C -->|Allowed| F["Execute against the database"]
    C -->|Denied| G["Tool never exposed"]
    F --> H["Success badge + audit log"]
    F --> I["Hallucination guard verifies"]
```

1. **A confirmation card for every write**: a plain-language summary ("create an invoice for Al-Amal
   Company totalling 150,000 YER — two lines"), then approve or reject. No write before you click Approve.
2. **Status badges on every tool**: pending / running / success / error / rejected.
3. **Permission filtering**: tools are checked against RBAC — a user without `accounting.create` is
   never shown journal-entry creation tools, and they cannot be executed from that user's chat.
4. **Keys never reach the browser**: the provider key is managed in the desktop (Electron) process and
   is shown masked on the settings page.
5. **Hallucination guard**: if the assistant claims to have performed an operation without calling a
   tool, its reply is discarded and it is asked to correct itself.
6. **Audit log**: every successful write is recorded with the user's name and the truthful operation type.
7. **Usage limits**: a weekly and hourly cap on provider calls (default **120 calls per hour**), plus
   per-minute limits on read and write tools.

<Warning>
The hallucination guard is a shield, not an absolute guarantee. Before relying on a result, check the
**tool badge**: "success" with a document number means the write reached the database; a text reply
alone means nothing.
</Warning>

---

## Batch queues

When a request goes beyond two write operations (for example "record 50 invoices from this table"), the
operations are grouped into a batch:

- **One approval card** summarizing every item (from 20 to hundreds; large batches are accepted in
  groups of 500).
- **Order dependencies are preserved**: the second item may need the first item's output (the invoice ID
  to create its payment) through `{{ref}}` references.
- **A progress card** after approval: completed / failed / skipped, with pause, resume, cancel, and retry
  of failures.
- **State in the database**: if the app closes, the batch resumes where it stopped.

### Dry-run preview (`ai.preview_batch`)

Any batch over **10 operations**, or with complex dependencies, is checked first with a dry run that
creates nothing. The system shows a numbered plan (normalization, pre-flight checks, permissions,
session duplication, dependency soundness), and the batch is created with `ai.enqueue_batch` only after
a "ready" verdict.

<Note>
This is the difference between "50 invoices" as one request and "50 confirmation cards". A batch is not
a shortcut for reading only — it is one approval for a chained set of operations, with the ability to
stop it midway.
</Note>

---

## Session memory

The context window is limited (30 messages), so the original request is dropped in long sessions. To
compensate, "Maghz" keeps a structured task ledger **outside the window**, injected every turn:

- **Your requests in full** up to 4,500 characters — you are never asked to resend a list you already sent.
- **What was actually executed**: finished batches and created entities — an entity created in the same
  session is not created again, and the guard discloses any duplication.
- **A task table**: every item with its status (done / failed / skipped), so "where did the batch get to?"
  is answered from the table, not from a guess.

---

## Language understanding

- **Standard Arabic and dialects**: it understands common Yemeni and Gulf business phrasing.
- **Typo-tolerant search**: "Al-Amal Company", "Al Amal", and "Al-Aml" all reach the same record.
- **Arabic-Indic numerals**: `٠١٢٣٤٥٦٧٨٩` are understood like 0123.
- **Currency words**: "two thousand five hundred", "2500", or "2.5 thousand".
- **Free-form dates**: "yesterday", "last Friday", "start of the month", "15/8".
- **Entity resolution**: "Al-Amal Company" is matched to the customer record before any operation, and
  the assistant asks you when the name is ambiguous across several results.

---

## Setup

![AI settings](../assets/ai/ai-settings.png)

| Field | Description |
|---|---|
| Provider | One of **11 built-in providers** (table below) — fills the URL and default model automatically |
| API URL | Filled automatically per provider, and stays fully editable |
| Model | The model name at the provider — **any name your provider accepts** |
| API key | Primary and backup; entered once and stored in the desktop process — never exposed in the browser and always shown masked |
| Enable / disable | Activates the assistant for the company |

### Built-in providers

| Provider | Default model | Where to get the key |
|---|---|---|
| **Gemini** (default) | `gemini-3.5-flash-lite` | `aistudio.google.com/app/apikey` |
| **OpenAI** | `gpt-4o-mini` | `platform.openai.com/api-keys` |
| **Claude (Anthropic)** | `claude-sonnet-4-5` | `console.anthropic.com/settings/keys` |
| **DeepSeek** | `deepseek-chat` | `platform.deepseek.com/api_keys` |
| **Mistral** | `mistral-medium-latest` | `console.mistral.ai/api-keys` |
| **xAI (Grok)** | `grok-4` | `console.x.ai` |
| **Together** | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | `api.together.ai/settings/api-keys` |
| **OpenRouter** | `google/gemini-3.8-flash` | `openrouter.ai/settings/keys` |
| **Groq** | `llama-3.3-70b-versatile` | `console.groq.com/keys` |
| **Ollama** (local) | `llama3.1` | `ollama.com/download` |
| **Custom** | — | Any OpenAI-compatible server |

<Note>
**Full freedom over model and URL:** there is no allow-list of models, no name pattern, and no host blocklist — type any model name your provider accepts, and the only judge is a real "Test connection". Switching providers never touches the model name you typed, and fetching the live model list offers suggestions without replacing your choice.
</Note>

<Tip>
Next to the key field a direct link to the provider's key-creation page is shown, inferred automatically from the current API URL — even when you type a custom one.
</Tip>

<Steps>
  <Step title="Open the settings page">
    `/settings/ai` — requires `ai.settings` (super admin and admin).
  </Step>
  <Step title="Choose the provider">
    Pick the provider, then paste an API key from your account with them.
  </Step>
  <Step title="Save, then test">
    Click Save, then Test connection to confirm before relying on the assistant.
  </Step>
  <Step title="Enable the assistant">
    Toggle Enable so it appears for everyone holding `ai.use`.
  </Step>
</Steps>

<Warning>
In browser mode without the desktop app, the key is saved encrypted locally with a clear security
warning. Prefer desktop mode — there the key stays entirely outside the browser.
</Warning>

---

## Practical command examples

| Command | What it does |
|---|---|
| "Show this month's sales" | An instant KPI summary from the read tools |
| "What is customer Al-Amal Company's balance?" | Tolerant name search, then the ledger balance |
| "Create an invoice for Al-Nour Establishment with two products: 10 cartons of tea and 5 packs of honey" | A confirmation card before saving |
| "Post the last sales invoice" | Posts after your approval |
| "Prepare the August payroll run and post it after my approval" | A full cycle: preview → generate → post |
| "Record attendance for all employees today" | A bulk write with a single card |
| "Convert lead Ahmed Saleh into an opportunity at the negotiation stage" | A composite handler |
| "Why can't invoice PINV-00012 be posted?" | Diagnosis of the blocking reasons |
| "Show unbalanced entries this month" | Accounting diagnostics |
| "What is the inventory value in the main warehouse?" | A valuation report |
| "Receivables aging for all customers" | A detailed aging report |
| "Create a purchase order from Al-Alamia with three items and post it" | A composite batch |

---

## Common errors

| Situation | Cause | Fix |
|---|---|---|
| A setup card instead of the chat | The key or provider is not configured | Finish setup at `/settings/ai` |
| The floating button does not appear | You lack `ai.use`, or there is no active company | Request the permission or sign in again |
| "Request rejected" on a tool card | You clicked Reject, or the system blocked execution | Re-issue the request and approve, or review the permissions |
| The assistant stops executing | The call limit was exceeded or the provider connection dropped | Wait, retry, and check the connection |
| An attachment is rejected | It exceeded a limit (image 5 MB / PDF 10 MB and 5 pages / spreadsheet 10 MB / audio 10 MB) | Shrink or split the file |
| A reply claims an action that did not happen | Rare — the hallucination guard discards and corrects it | Check for a "success" badge before relying on it |
| A tool is missing from the conversation | It was dropped from this turn's set of 48 | Rephrase with clearer words or name the module |

<AccordionGroup>
  <Accordion title="Can a rep see colleagues' invoices through Maghz?" icon="lock">
    No. Tools are filtered by the same permissions: a user with `sales.own` instead of `sales.view`
    has their read tools filtered to their own documents only. The assistant does not open a back door
    to data.
  </Accordion>

  <Accordion title="Why does it sometimes ask for a preview before executing?" icon="list-check">
    Because the batch exceeds 10 operations or carries complex dependencies. The preview is a dry run
    that surfaces duplication and missing permissions before any document is created — cheaper than
    undoing fifty invoices.
  </Accordion>

  <Accordion title="Are conversations stored in the database?" icon="database">
    Yes. Sessions are saved and resumed, and every successful write is recorded in the audit log.
    Binary files are not stored — only their text description remains.
  </Accordion>

  <Accordion title="Does it work offline?" icon="arrows-rotate">
    Reading and writing depend on your local database, but generation needs an external provider —
    unless you use a local Ollama, in which case the model runs on your machine with no connection.
  </Accordion>
</AccordionGroup>

---

## Tips

- **Read the whole confirmation card** before approving — it is your last line of defence against a
  number in the wrong place.
- **Request batches in one go** rather than as scattered requests: one approval and clearer tracking.
- **Use the suggestion chips**: they often carry the logical next step.
- **Verify against reality**: "show me invoice INV-…" beats trusting the text of a reply.
- **Rephrase using module words** (invoice, entry, payroll run) when a tool is missing — the tool router
  works on semantic keywords.

---

<CardGroup cols={2}>
  <Card title="Report builder" icon="table-columns" href="/en/14-reports/02-reports-hub">
    What a ready tool does not cover can be built from a table, some columns, and a filter.
  </Card>
  <Card title="Reports hub" icon="chart-line" href="/en/14-reports/index">
    The thirty reports Maghz reads its numbers from when you ask.
  </Card>
  <Card title="Audit log" icon="clock-rotate-left" href="/en/05-users-roles/index">
    Every write the assistant performed under your name is recorded here with its operation type.
  </Card>
  <Card title="Permissions matrix" icon="shield" href="/en/99-appendix/02-permissions-matrix">
    Which tool is exposed to which role — and why a tool is missing from your chat.
  </Card>
</CardGroup>
