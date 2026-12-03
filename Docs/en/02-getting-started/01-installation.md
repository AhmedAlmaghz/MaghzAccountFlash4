---
title: "Installation and Running"
sidebarTitle: "Installation"
description: "How to run MaghzAccountPro on the desktop or in the browser, and the requirements for each platform."
slug: "en/02-getting-started/01-installation"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.17"
author: "Ahmed Almaghz"
---

# Installation and Running

<Info>
The application runs on the **desktop** (Electron) or in the **browser**. Both editions share the same source code,
interface, and database — only the place the engine runs differs.
</Info>

## Choose your platform

<Tabs>
  <Tab title="Desktop — Windows">
    Recommended for daily use. Works offline with an embedded database.

    <Steps>
      <Step title="Download the installer">
        From the releases page: `maghzERP-AI-Setup-0.36.15.exe` (installer) or
        `maghzERP-AI-Portable-0.36.15.exe` (runs without installing — suitable for a flash drive).
      </Step>
      <Step title="Run the installer">
        The `NSIS` installer lets you choose the installation folder and create a desktop shortcut and a Start menu entry.
      </Step>
      <Step title="Bypass the SmartScreen warning">
        <Note>
        Until a code-signing certificate is available, Windows may show a **SmartScreen** warning.
        Press **More info ← Run anyway**. The file is signed with the project's official fingerprint.
        </Note>
      </Step>
      <Step title="Run and follow the wizard">
        On first launch the [first-run wizard](/en/02-getting-started/02-first-run-wizard) appears
        — you do not need to install PostgreSQL manually; the system runs on an embedded database automatically.
      </Step>
    </Steps>
  </Tab>

  <Tab title="Desktop — local build">
    For developers or anyone who wants a private build.

    ```bash
    npm install
    npm run electron:dev      # run during development
    npm run electron:build    # build the installer
    ```

    <Warning>
    Building requires `Node.js 20+` and about **4 GB** of temporary space. The packaged edition runs
    without `.env.local` — any connection settings are entered inside the application, not in the file.
    </Warning>
  </Tab>

  <Tab title="Browser / mobile">
    For access from another machine or a distributed team.

    <Steps>
      <Step title="Open the link">
        `https://maghz-account.vercel.app` — works in modern browsers and on mobile.
      </Step>
      <Step title="Choose the database">
        <Warning>
        A browser **cannot** open a direct PostgreSQL connection (no TCP sockets). The options are:
        **PGlite** (local in the browser, your data stays on your machine) or **Neon** over HTTP.
        </Warning>
      </Step>
      <Step title="Finish setup">
        The same first-run wizard, in your language automatically.
      </Step>
    </Steps>
  </Tab>
</Tabs>

---

## Database sources

| Source | Where it runs | When to choose it |
|---|---|---|
| **PGlite** (embedded) | Desktop and browser | Solo work, no server, no setup. Data in `IndexedDB` |
| **PostgreSQL** (local) | Desktop only | A small team on one network, or central backups |
| **Neon / cloud** | Desktop and browser | A distributed team, access from multiple machines, automatic backups |

<Tip>
**Switching between sources is supported:** use Settings ← Database to export and import,
or a full backup. The schema is the same everywhere — no conversion and no loss of types.
</Tip>

---

## Requirements

| Item | Minimum |
|---|---|
| Operating system | Windows 10/11 (x64) · macOS 12+ · recent Linux |
| Memory | 4 GB (8 GB preferred with large reports) |
| Space | 500 MB for the application plus your data |
| Display | 1280×720 — 1600×900 or higher preferred |
| Browser | A recent Chrome / Edge / Safari (for WASM support in PGlite) |

---

## Verify the installation

<AccordionGroup>
  <Accordion title="How do I confirm the build is correct?">
    Open **Settings ← About** (`/settings/about`). There you see:
    - The current version number (must match `0.36.15`)
    - The update channel (stable / beta)
    - A **Check now** button for a newer release
    - The type of database connected
  </Accordion>
  <Accordion title="The application opens and closes immediately">
    On Windows, run it from the terminal to see the startup log:
    ```bash
    "%LOCALAPPDATA%\Programs\maghzERP-AI\maghzERP-AI.exe" --dev
    ```
    Common causes: a missing `Visual C++ Redistributable`, or a corrupt database file
    (delete the backup data folder and start again).
  </Accordion>
  <Accordion title="Is an internet connection required?">
    **No** on the desktop with PGlite or a local PostgreSQL. The internet is required only for:
    application updates, a cloud database (Neon), and the "Maghz" AI agent (which calls an LLM provider).
  </Accordion>
  <Accordion title="How do I move my data to another machine?">
    <Steps>
      <Step title="Take a backup">Settings ← Backup ← **Create a copy**.</Step>
      <Step title="Move the file">To the new machine by flash drive or network.</Step>
      <Step title="Restore">Settings ← Backup ← **Restore**, and choose the file.</Step>
    </Steps>
    Details in [Backup and database](/en/04-settings/08-backup-database).
  </Accordion>
</AccordionGroup>

---

## Where to go next

<CardGroup cols={2}>
  <Card title="First-run wizard" icon="wand-2" href="/en/02-getting-started/02-first-run-wizard">
    Four steps: welcome, database, company, seeding.
  </Card>
  <Card title="Sign in" icon="log-in" href="/en/02-getting-started/03-login">
    First user, password, and session persistence.
  </Card>
</CardGroup>
