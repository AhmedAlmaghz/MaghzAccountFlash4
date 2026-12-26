---
title: "Backup, Database, and Reset Setup"
sidebarTitle: "Backup and Database"
description: "Protecting your data: back up and restore in a unified format, choose the data source between PGlite and PostgreSQL, and rerun the initial setup wizard."
slug: "en/04-settings/08-backup-database"
group: "Settings"
language: "en"
created: 2026-09-12
version: "1.17.0"
author: "Ahmed Almaghz"
---

# Backup, Database, and Reset Setup

![Backup screen](../assets/settings/backup.png)

<Info>
Three pages protect your data and manage the storage layer: **backup** exports all your company data to a single file
and restores it, **database** decides where that data lives (locally or on a server), and **reset setup** reruns the
initialization wizard from scratch. You do not need them daily — you need them on the day you wish you had set them up.
</Info>

| Page | Route | Purpose | Permission |
|---|---|---|---|
| **Backup** | `/settings/backup` | Create and restore a full backup (local · OPFS · Google Drive) | `settings.create` to create, `settings.edit` to restore |
| **Database** | `/settings/database` | Choose the data source and manage PostgreSQL connections | `settings.edit` to save |
| **Reset setup** | `/settings/reset` | Rerun the initialization wizard | `settings.delete`, administrators only |

<Warning>
**Restoring replaces the current company data entirely** — no merging and no undo after confirmation. Take a fresh
backup before every restore, even if you are restoring a copy you consider sound.
</Warning>

---

## 1. Backup

### The screen and status cards

| Card | Content |
|---|---|
| Last backup | The date and time of the last backup, or "No backups created yet" |
| Total backups | The number of backups recorded in the log |
| Automatic backup | "Enabled" or "Stopped" according to the switch |

### Creating a backup

<Steps>
  <Step title="Choose the destination">
    **Local:** download the file to your device, or save it to internal storage (OPFS) if downloads are not supported. **Google Drive:** upload the backup to the `MaghzAccount Backups` folder after linking the account.
  </Step>
  <Step title="Enable encryption (optional)">
    Enter a password and its confirmation. An encrypted backup can only be restored with that same password, and both fields must match.
  </Step>
  <Step title="Click 'Create backup'">
    The system reads the company tables and builds a file with a unified name carrying the company name and date, then shows a success message with the table count (and the warning count if any).
  </Step>
</Steps>

### What the backup file contains

The file has a `.mab` extension and a unified envelope structure that only the system's own tool can read:

| Element | Content |
|---|---|
| **Magic** | `MAGHZBACKUP` with a `formatVersion` — the system rejects any file that does not carry it |
| **Manifest** | App name, company ID and name, creation date, encryption and compression state, and the table list with each table's row count and the total |
| **Tables** | Every company table: accounts, entries, invoices, inventory, employees, settings... split by company (`company_id`) |
| **Compression** | gzip when available — recorded in the manifest |
| **Encryption** | `AES-GCM-256` with a key derived by `PBKDF2-SHA256` when a password is enabled |
| **Verification** | A `SHA-256` digest checked on restore before any write |
| **Secrets** | Secret columns (`password_hash` in `users`) are removed from an unencrypted backup |

<Note>
The `users` table is copied for reference but is **never restored**: a restore keeps the target database's users as they
are. Restoring old passwords would resurrect deleted accounts and undo later role changes.
</Note>

### Restoring

<Steps>
  <Step title="Choose the source">
    "From file" to pick a file from your device, "From automatic backups" (OPFS), or from the Drive list.
  </Step>
  <Step title="Review the verification summary">
    The system shows the company name, backup date, table and row counts, encryption state, and the verification digest on success.
  </Step>
  <Step title="Enter the password if encrypted">
    Without the correct password the content is not decrypted and the restore does not start.
  </Step>
  <Step title="Confirm the restore">
    An explicit dialog: "The current company data will be replaced". After confirmation the data is replaced and the app reloads.
  </Step>
</Steps>

<Warning>
A backup created for another company shows an **explicit warning card**, and the restore button stays disabled until you
check "Continue despite the different company ID". When you continue, the rows are converted to your current company
while **keeping your company file** (name, currency, settings) — the company record from the backup is not imported.
</Warning>

### Scheduled backups

Automatic backup is no longer a single 24-hour switch — it is a schedule you choose:

| Setting | Options |
|---|---|
| **Frequency** | Daily at a set time · weekly on a day and time · every N hours |
| **Destination** | This device and/or Google Drive — both can run at the same time |
| **Retention** | The oldest backup is deleted automatically once the limit is exceeded |
| **Encryption** | Optional, with an app key generated once and shown to you only at creation |

<Info>
**How it actually runs:** the schedule executes inside the app while it is open. If the app was closed at the due time,
the backup is made up automatically on the next launch. The next backup is shown on the page with its time, and any
failure in the last attempt is logged and surfaced without interrupting your work.
</Info>

<Warning>
**Keep the encryption key somewhere safe and separate.** An encrypted backup cannot be opened without its key, and the
key is shown only once at creation. Losing it means losing the backup.
</Warning>

### Automatic backup (OPFS)

Alongside the schedule, internal storage (OPFS) remains available as a silent on-device destination, keeping the latest
**7** automatic backups before deleting the oldest. Internal backups appear in a list with **restore / download / delete** buttons.

<Warning>
OPFS lives on the same device. An internal backup dies with device failure or clearing browser data — do not treat it as
an off-device backup.
</Warning>

### Google Drive

<Steps>
  <Step title="Enter the Client ID">
    From Google Cloud Console ← APIs & Services ← Credentials ← OAuth client. On desktop choose the
    **Desktop app** type; for the web build choose **Web application**. An administrator configures it once
    (`GOOGLE_DRIVE_CLIENT_ID` or an advanced field) — after that users do nothing but sign in.
  </Step>
  <Step title="Link the account in one click">
    Click "Sign in with Google". On desktop the official flow (PKCE + Loopback) runs in the system browser, and the
    tokens are stored in the encrypted OS vault and renewed silently — so scheduled backups run without you. On the web
    the linked email is displayed and renewal is silent too.
  </Step>
  <Step title="Manage your backups">
    Your Drive backups appear in a list with restore / download / delete buttons. The only scope requested is
    `drive.file`: the app sees only its own files, and uploads are resumable for large files.
  </Step>
</Steps>

### Backup log

A list of previous backups with name, date, size, type (manual/automatic), destinations (local · OPFS · Drive), and an
"encrypted" badge, with a delete button for each record after confirmation.

---

## 2. Database

![Database management screen](../assets/settings/database.png)

- **Purpose:** choose the data source the system runs on
- **Permission:** `settings.edit` to save; connection management is locked after setup until you sign in with an administrator account

### Mode options

| Option | Description | Available to |
|---|---|---|
| **Local PGlite** | PostgreSQL running inside the app with no server installation (WASM), storing its data in the browser/device | Everyone — the default with no setup |
| **PostgreSQL server** | A connection to a central PostgreSQL server — for sharing data across more than one device and user | Varies by platform and provider (next table) |

### The four data paths

The essential difference is not in the server but in **how the app reaches it**. Four paths are supported:

| Path | How it works | Platform | Suits | Limits |
|---|---|---|---|---|
| **PGlite (WASM/IndexedDB)** | A PostgreSQL engine compiled to WebAssembly inside the app, writing to local storage | Web and desktop | One device, no setup, instant start | No sharing between devices; data is local to the device |
| **Direct PostgreSQL (Electron IPC)** | The desktop process opens a direct TCP connection via `pg` and runs queries in the main process | Desktop only | Any provider: local, Supabase, Neon, Google Cloud, private server | Does not work in the browser (no TCP sockets) |
| **Neon over HTTP** | `@neondatabase/serverless` sends queries over HTTPS with no socket | Web and desktop | Web deployment on Neon | Restricted to the compatible Neon provider |
| **Relay channel (`/api/db`)** | The app's own server forwards queries to PostgreSQL on the browser's behalf | Web only | The remaining providers on the web when the channel is running | Needs a server hosting `/api/db`; local/internal databases may be refused |

<Note>
The browser does not open TCP connections — that is a platform limit, not an app one. So a PostgreSQL server on the web
appears disabled with the label "Desktop only" **unless a Relay channel is available**, and when it runs the other
providers work through it. Neon alone works on the web without a channel because it uses HTTPS.
</Note>

### Connection management

- **Add connection:** a name + a single `DATABASE_URL`, or "advanced entry" for host, port, database name, user, password, and TLS key.
- **Auto-detection:** the system identifies the provider from the host name (Neon · Supabase · Local).
- **Activation:** one connection is active at a time; "Activate" moves the app to it and reloads.
- **Security:** on desktop the URL is stored encrypted with an OS key in the main process vault; on the web it is in
  device storage — anyone with access to the device can read it.

### Defaults for a local connection

| Field | Default |
|---|---|
| Host | `localhost` |
| Port | `5432` |
| Database name | `MaghzAccountFlash35` |
| User name | `maghz` |
| Password | empty |

### PGlite engine: main thread or background worker

In PGlite mode you can choose where the engine runs: the **main thread** (the current mode — heavy queries may briefly
freeze the interface) or a **background worker** that moves the engine off the UI thread so reports and batches do not
freeze. The worker's first start is slow (WASM compilation) and subsequent starts are faster.

### Buttons

| Button | Function |
|---|---|
| **Test** | Tries the connection to the source or to the new connection and shows success (with the database name) or an error with its message |
| **Save connection** | Saves the new connection in the vault without activating it |
| **Save settings** | Saves the source mode and then reloads the app automatically to activate it |
| **Return to local database** | Leaves the remote connection and returns to PGlite |

<Info>
On desktop a "PostgreSQL server detected" banner appears when an actual server is available — proof that the PostgreSQL
card will really connect, not a decorative banner.
</Info>

---

## 3. Reset setup

- **Access:** Settings ← Reset Setup (`/settings/reset`)
- **Purpose:** rerun the initialization wizard from scratch — when handing a device to a new business or correcting a wrong connection setup
- **Allowed:** `admin` and `super_admin` only; any other role sees an "unauthorized" screen

<Steps>
  <Step title="Read the warning">
    A yellow card explains the effect: resetting does not delete database data, it reruns the wizard to change connection settings or reseed the default data.
  </Step>
  <Step title="Check the confirmation box">
    The button stays disabled until you check "I understand this will rerun the initialization wizard".
  </Step>
  <Step title="Click 'Reset setup now'">
    Requires `settings.delete`. A success screen appears, then the app reloads and the wizard starts again.
  </Step>
</Steps>

<Warning>
Resetting means the wizard will run from scratch on the next launch — and may reseed the default data. Take a backup
first if the database holds real data.
</Warning>

---

## A safe backup routine

```mermaid
flowchart LR
    A["Start of the work day"] --> B{"Yesterday's backup exists?"}
    B -->|"No"| C["Create an encrypted backup now"]
    B -->|"Yes"| D["Work"]
    C --> D
    D --> E["End of day: new backup"]
    E --> F["Weekly: test restore"]
    F --> G["Documented safe point"]
```

<Steps>
  <Step title="Enable encryption">
    A strong password stored somewhere safe **off** the device.
  </Step>
  <Step title="Take a daily backup">
    At the end of every work day at minimum, and to Drive or an external medium periodically.
  </Step>
  <Step title="Test the restore weekly">
    On a demo company, or at least verify the verification summary and the file digest.
  </Step>
  <Step title="Take a backup after every major setup">
    Currencies, default accounts, chart of accounts, version upgrade — all are "safe points" that deserve an immediate backup.
  </Step>
</Steps>

---

## Rules and common mistakes

<AccordionGroup>
  <Accordion title="I switched the source and found an empty database — did I lose my data?" icon="database">
    No. Switching the source (PGlite ↔ PostgreSQL) **does not move data automatically**; each source is an independent
    database. Return to the previous source and you will find your data, then move it via backup and restore.
  </Accordion>

  <Accordion title="Why are passwords not restored?" icon="shield">
    Because `users` is deliberately excluded from restore, and `password_hash` is removed from an unencrypted backup.
    A user restored with a NULL password cannot sign in until an administrator resets it.
  </Accordion>

  <Accordion title="I forgot the password of an encrypted backup" icon="lock">
    There is no recovery. Encryption is `AES-GCM-256` with a key derived from your password alone — without the password
    the file is blind data. Keep the password off the device.
  </Accordion>

  <Accordion title="Why is the PostgreSQL server greyed out in the web build?" icon="triangle-exclamation">
    Because the browser does not open TCP sockets. This is a security design decision, not a fault: use the desktop app
    for a direct server, Neon for the web, or run a Relay channel.
  </Accordion>
</AccordionGroup>

| Message/Behavior | Cause | Fix |
|---|---|---|
| "Enter the encryption password first" | You enabled encryption with no password | Enter the password and its confirmation |
| "Password confirmation does not match" | The two fields differ | Re-enter the password and its confirmation |
| "Could not resolve host name" | The URL is misspelled or the project is paused in the provider console | Correct the URL and confirm the project is active; for Supabase try the Pooler URL (6543) |
| "Timed out with no response" | A sleeping database waking up, or a firewall blocking the port | Wait a minute and retry, or check the port |
| "Authentication failed" | Wrong user name or password in `DATABASE_URL` | Correct the credentials |
| "The browser does not open TCP connections" | A non-Neon provider on the web with no Relay channel | Use desktop or Neon, or run the channel |
| "The saved connection is unreadable" | The URL could not be decrypted in the system vault | Re-save the connection from the bottom |
| The "Reset setup now" button is disabled | The confirmation box is unchecked or the role is not administrative | Check the box, and confirm the role is `admin` or `super_admin` |
| A Drive backup does not upload | No Client ID entered, or the account is not linked | Enter and save the Client ID, then click "Connect" |

---

## Tips

- **Take a backup before any major operation:** importing data, resetting setup, or upgrading a version.
- **Keep copies off the device** (Drive or an external medium) — internal OPFS backups die with device failure.
- **Do not share your Drive Client ID** with anyone; it is the access key to your backup space.
- **Test the connection before saving** when changing the source — cheaper than discovering the error after a reload.
- **Change the source only when certain:** a setup mistake can leave you on an empty database that looks like data loss.

---

<CardGroup cols={2}>
  <Card title="First-Run Wizard" icon="play" href="/en/02-getting-started/02-first-run-wizard">
    Exactly what the reset button reruns, step by step.
  </Card>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Take a backup after setting them — they are what hurts most to lose.
  </Card>
  <Card title="Company Information" icon="building" href="/en/04-settings/01-company">
    The name, currency, and settings kept when restoring across companies.
  </Card>
  <Card title="Settings Index" icon="gear" href="/en/04-settings/index">
    A complete view of every settings page and its correct order.
  </Card>
</CardGroup>
