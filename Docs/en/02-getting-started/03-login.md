---
title: "Signing In"
sidebarTitle: "Sign In"
description: "First sign-in, session persistence, changing your password, and managing active sessions."
slug: "en/02-getting-started/03-login"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.21"
author: "Ahmed Almaghz"
---

# Signing In

![Sign-in screen](../assets/getting-started/login.png)

## First sign-in

Use the **username and password** you set in the [first-run wizard](/en/02-getting-started/02-first-run-wizard).

<Warning>
If you left the password empty in the wizard, the system generated a strong random one
**and showed it only once**. If you did not save it, ask your administrator to reset it from
**Settings ← Users**.
</Warning>

---

## Screen elements

| Element | Function |
|---|---|
| **Username** | Case-insensitive |
| **Password** | Masked, with a show/hide button |
| **Remember me** | Keeps the session after the application closes |
| **Sign in** | Verifies and loads your permissions and roles |
| **Language switch** | Top of the screen, Arabic ↔ English |

---

## What happens at sign-in

```mermaid
sequenceDiagram
    participant U as User
    participant A as Authentication
    participant D as Database
    U->>A: Username + password
    A->>D: Fetch user and fingerprint
    D-->>A: Hash and permissions
    A->>A: Verify PBKDF2 (100,000 rounds)
    A-->>U: Session + role + permissions
    U->>D: Load active company and settings
    D-->>U: Dashboard
```

<Note>
**The password is never stored or sent as plain text.** It is stored as `pbkdf2:100000:salt:hash`
using **SHA-256** with 100,000 rounds — the industry-standard approach.
</Note>

---

## After sign-in — what you see

1. **The sidebar** shows only the modules you have permission for.
2. **The active company** appears in the header — all your data is tied to it.
3. **The dashboard** opens by default with indicators from every module.

<Tip>
**Running more than one company?** Switch the active company from the header. Each module reloads its data
for the new company — numbers never mix.
</Tip>

---

## Session management

Sessions are managed at the system level: each session has a token, an expiry, and a last-activity time.

| Place | What it shows |
|---|---|
| **User menu ← My sessions** | The devices you signed in from |
| **Settings ← Users** | The session count per user, with the option to end all |

<Warning>
Ending a session signs that device out immediately. Use it when a device is lost or you suspect
unauthorized access.
</Warning>

---

## Changing your password

From **User menu ← Profile ← Change password**.

<Steps>
  <Step title="Enter the current one">To verify your identity.</Step>
  <Step title="Enter the new one">Twice — at least 8 characters.</Step>
  <Step title="Confirm">The operation is written to the audit log.</Step>
</Steps>

---

## Sign-in problems

| Message | Cause | Fix |
|---|---|---|
| "Incorrect username or password" | Wrong credentials or a disabled account | Check the credentials, or ask the administrator to enable the account |
| "Account disabled" | `is_active = false` | The administrator enables it from Settings ← Users |
| "Could not connect to the database" | Database unavailable | See [Installation](/en/02-getting-started/01-installation), or choose PGlite |
| Nothing appears after sign-in | No permissions on any module | See [Roles and permissions](/en/05-users-roles/index) |

---

<CardGroup cols={2}>
  <Card title="Your first complete cycle" icon="play" href="/en/02-getting-started/04-quick-start">
    From invoice to financial statement.
  </Card>
  <Card title="Users and roles" icon="users" href="/en/05-users-roles/index">
    Who sees what, and how to configure it.
  </Card>
</CardGroup>
