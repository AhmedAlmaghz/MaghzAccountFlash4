---
title: "First-Run Setup Wizard"
sidebarTitle: "First-Run Setup"
description: "Five steps from an empty database to a company ready to work — in your language, with clear seeding options."
slug: "en/02-getting-started/02-first-run-wizard"
group: "Start Here"
language: "en"
created: 2026-09-13
version: "0.36.19"
author: "Ahmed Almaghz"
---

# First-Run Setup Wizard

<Info>
The wizard appears **once** on first launch and follows your device language automatically (Arabic or English),
with a visible switch on the welcome screen. Everything you choose here can be changed later from Settings.
</Info>

![Welcome screen](../assets/getting-started/onboarding-01-welcome.png)

## The five steps

```mermaid
flowchart LR
    A["1 Welcome"] --> B["2 Database"]
    B --> C["3 Company details"]
    C --> D["4 Seed data"]
    D --> E["5 Finish"]
    style A fill:#d1fae5,stroke:#0b7a5e,color:#064e3b
    style E fill:#d1fae5,stroke:#0b7a5e,color:#064e3b
```

---

<Steps>
  <Step title="Welcome — choose your language">
    The welcome screen shows the language switch (Arabic is pre-selected from your device language),
    three quick facts about the system, and one primary button: **Start Setup**.

    <Note>
    At the bottom sits **"Clear All Data and Start Over"**. It is destructive and stays behind three
    locks: an admin username, that admin's password, and a checkbox confirming the wipe. Useful when
    rebuilding a test environment — never on a live database.
    </Note>
  </Step>

  <Step title="Database — choose your source">
    ![Database setup](../assets/getting-started/onboarding-02-database.png)

    Three cards, and the choice decides where your data lives:

    | Card | Where the data lives | When to choose it |
    |---|---|---|
    | **PGlite Local** (PostgreSQL WASM) | Inside this browser / on this device | No server to install. Works immediately |
    | **PostgreSQL Server** | A central server on your network or in the cloud | Several users share one database |
    | **Connect to an Existing Database** | A database that already has a company and users | You are migrating a live environment — no seeding |

    With **PostgreSQL Server** selected, expand the connection form and either paste a **full connection
    string** (`postgres://user:pass@host:5432/db`) — the host, port, database and user fields fill in
    automatically — or type them by hand. Press **Test Connection** before continuing.

    <Info>
    Cloud providers such as **Neon** work through the PostgreSQL Server card: paste their connection
    string. Use port **6543** for the pooled endpoint and **5432** for a direct connection, and keep
    `?sslmode=require`.
    </Info>

    <Warning>
    In the **browser** a direct TCP connection to an arbitrary host is not possible. The supported paths
    there are **PGlite** or a cloud provider reachable over HTTP such as Neon. The wizard names the
    problem instead of failing silently if you pick an unsupported provider.
    </Warning>
  </Step>

  <Step title="Company details">
    ![Company details](../assets/getting-started/onboarding-03-company.png)

    Enter the business name, tax number, address, and phone. This data appears in:
    - The header of every printed document (invoice, voucher, report)
    - Official financial reports
    - The tax return

    <Tip>
    **The tax number is required** if your business is registered for VAT. Leave it empty
    only if it is not registered (such as Yemen, at a zero rate).
    </Tip>
  </Step>

  <Step title="Seed data — the most important decision">
    ![Seed data](../assets/getting-started/onboarding-04-seed.png)

    Four options, and the difference between them is fundamental:

    | Option | What the system gets | When to choose it |
    |---|---|---|
    | **No data** | A completely empty company | You want to build everything yourself |
    | **Default data** ✓ | IFRS chart of accounts, VAT setup, a branch, a user, a currency | **The practical start** — ready to work immediately |
    | **Demo data** | All of the above plus customers, suppliers, products, invoices, employees, tasks | Evaluating the system or training on it |
    | **Existing database** | No seeding — signs in to an existing database | Migrating a live environment |

    <Warning>
    **Demo data is for evaluation and training only.** Delete it before production: do not post its invoices
    and do not build your real reports on it. The clean path is **No data** ← manual setup.
    </Warning>

    Here you also set the **administrator username and password**. If you leave the password empty,
    the system generates a strong random one **and shows it once** — save it immediately.
  </Step>

  <Step title="Finish">
    ![Finish](../assets/getting-started/onboarding-05-complete.png)

    A summary of what was created. Press **Go to the system** to open the sign-in screen
    with the administrator account you defined.
  </Step>
</Steps>

---

## Right after setup

<CardGroup cols={3}>
  <Card title="Sign in" icon="log-in" href="/en/02-getting-started/03-login">
    With the administrator account you created.
  </Card>
  <Card title="Review the settings" icon="settings" href="/en/04-settings/01-company">
    Company, currency, tax, default accounts.
  </Card>
  <Card title="Run a full cycle" icon="play" href="/en/02-getting-started/04-quick-start">
    Invoice → posting → entry → financial statement.
  </Card>
</CardGroup>

---

## Common problems

<AccordionGroup>
  <Accordion title="Database unavailable in the browser">
    The browser cannot connect to PostgreSQL over TCP. Choose **PGlite** or **Neon**,
    or use the desktop edition.
  </Accordion>
  <Accordion title="Connection test failed (code 28P01)">
    Wrong password. Check the user credentials on the PostgreSQL server.
  </Accordion>
  <Accordion title="Connection failed (ENOTFOUND / ETIMEDOUT)">
    The host or port is incorrect. For cloud providers, use port **6543** for the pooler
    and **5432** for a direct connection, and make sure `?sslmode=require` is present.
  </Accordion>
  <Accordion title="I closed the wizard before finishing">
    On the next launch the wizard opens at the step where you stopped, keeping your choices.
  </Accordion>
  <Accordion title="I want to restart the wizard from scratch">
    Settings ← **Reset** (`/settings/reset`). It deletes all data and brings the wizard back.
    Take a backup first.
  </Accordion>
</AccordionGroup>
