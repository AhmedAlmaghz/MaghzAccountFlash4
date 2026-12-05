---
title: "CRM — From Lead to Won Opportunity"
sidebarTitle: "CRM"
description: "A strictly staged sales funnel: leads convert into opportunities, tasks and activities attach to records, and conversion, funnel, and weighted pipeline reports close the loop."
slug: "en/13-crm/index"
group: "CRM"
language: "en"
created: 2026-09-12
version: "0.36.21"
author: "Ahmed Almaghz"
---

# CRM — From Lead to Won Opportunity

![CRM hub](../assets/crm/hub.png)

<Info>
CRM manages the sales cycle **before** the invoice. A lead is qualified, then converted into a real
customer in one click that creates the record in the same customer manager Sales uses — no second copy of
the data. Between each step, tasks plan what should happen and activities record what actually did.
</Info>

- **Routes:** `/crm/leads` · `/crm/opportunities` · `/crm/tasks` · `/crm/activities`
- **Permissions:** `crm.view`, `.create`, `.edit`, `.delete`, `.own`
- **Reports:** from the Reports Hub under `reports.view` and `reports.export`

---

## The journey map

The full path from first contact to a closed deal, and where the data branches:

```mermaid
flowchart LR
    A["Lead · new"] --> B["Contacted · an activity stamps last contact"]
    B --> C["Qualified · need + ability"]
    C -->|"Convert to customer"| D["Customer CUS- · plus an optional first opportunity"]
    C --> E["Lost · final"]
    D --> F["Opportunity: new"]
    F --> G["Qualified"]
    G --> H["Proposal"]
    H --> I["Negotiation"]
    I --> J["Won · 100%"]
    I --> K["Lost · 0%"]
```

The decisive two-way arrow is **conversion**: an atomic operation that creates the customer and updates the
lead's status at the same instant. There is no path that yields a customer without a conversion, or a
conversion without a customer.

---

## Roles

| Role | Access |
|---|---|
| `super_admin` / `admin` | Everything |
| `manager` | All screens and reports |
| `sales_rep` | Their own leads and opportunities, under `crm.own` |
| `viewer` | View only |

<Note>
`sales_rep` sees their own records, not the team's, thanks to `crm.own`. This makes the rep performance
report readable by the manager only, and protects how customers are distributed between reps.
</Note>

---

## Leads

![Leads list](../assets/crm/leads.png)

| Field | Description | Required |
|---|---|---|
| Name | The person's or company's name | Yes |
| Phone / email / company | Contact details carried over to the customer on conversion | No |
| Source | An ad, a referral, an exhibition… | No |
| Status | `New → Contacted → Qualified → Converted / Lost` | Yes |
| Rating | **Hot / warm / cold** | Yes |
| Estimated value | The expected deal size, which supports prioritisation | No |
| Owner | The employee who owns the relationship | No |
| Notes | Free description | No |
| **Last contact** | **Stamped automatically** when any linked activity is recorded — never edited by hand | Automatic |

### Lead lifecycle

| Status | Meaning | Allowed transitions |
|---|---|---|
| **New** | Not contacted yet | → Contacted / qualified / lost |
| **Contacted** | A first reply or interaction | → Qualified / lost |
| **Qualified** | Serious about buying: need + ability | → Converted / lost |
| **Converted** | Became a real customer — final, and leaves the active work lists | None |
| **Lost** | The relationship was lost — final | None |

### Convert to customer — an atomic operation

<Steps>
  <Step title="Click Convert to customer">
    From the qualified lead's record.
  </Step>
  <Step title="Complete the optional fields">
    Tax number, credit limit, and address — entered in the conversion dialog.
  </Step>
  <Step title="Read the success message">
    It shows the new customer code (`CUS-`) and a link to the opportunity if one was created.
  </Step>
</Steps>

What actually happens in one operation:

1. **A real customer** is created in the customer manager, in the same tables Sales uses: an automatic code from the `CUS-` sequence, with contact details filled in from the lead.
2. The lead's status is updated to **"Converted"**.
3. **An optional first opportunity** named "Opportunity [lead name]" is created and linked to the new customer — enable it if the deal is genuinely under negotiation.

<Warning>
The operation is atomic: a customer cannot be created without the status changing, and the status cannot
change without a customer. If you see "The lead is already converted", that was a repeated click — not a
duplicate creation.
</Warning>

---

![Lead conversion — how many leads became opportunities, by source and rep](../assets/reports/lead-conversion.png)

## Opportunities

![Opportunities list and stages](../assets/crm/opportunities.png)

| Field | Description | Required |
|---|---|---|
| Name | The deal title | Yes |
| Value | The expected value | Yes |
| Stage | The stage machine below | Yes |
| Probability % | Set to 100% on "won" and 0% on "lost" | No |
| Close date / customer / owner / notes | The deal's context | No |

### The strict stage machine

```mermaid
stateDiagram-v2
    state "New" as new
    state "Qualified" as qualified
    state "Proposal" as proposal
    state "Negotiation" as negotiation
    state "Won" as won
    state "Lost" as lost
    new --> qualified
    new --> won
    new --> lost
    qualified --> proposal
    proposal --> negotiation
    negotiation --> won
    negotiation --> lost
    won --> [*]
    lost --> [*]
```

| Rule | Detail |
|---|---|
| **Forward only** | Between open stages only a move to a **later** stage is accepted — no going back |
| **Won and lost are final** | They lock the record; any change attempt is rejected with "Cannot change the stage of a locked opportunity" |
| Reaching **won** | Probability becomes 100% and the close date is stamped automatically |
| Reaching **lost** | Probability becomes 0% and the close date is stamped |
| Moving to the same stage | Accepted, with no effect |

### The weighted pipeline

Value × probability = the **weighted value** of each opportunity. Summed across open opportunities it gives
a realistic picture of the pipeline: a 1,000,000 YER opportunity at 40% weighs 400,000, not a million. Use
the weighted figure for any forecast, and the raw figure only to describe deal sizes.

---

## Tasks

![Tasks list](../assets/crm/tasks.png)

A task = what **should** happen.

| Field | Description |
|---|---|
| Title / description | What needs to be done |
| Due date | Overdue items appear in a warning colour |
| Priority | Low / medium / high |
| Status | **Pending → Completed / Cancelled** |
| Link | A lead, an opportunity, or a customer |
| Owner | Who executes it |

---

## Activities

![Activities and calls log](../assets/crm/activities.png)

An activity = what **actually happened** — the exact opposite of a task.

| Field | Description |
|---|---|
| Type | Call / meeting / email / visit / note |
| Subject | A title for what happened |
| Date + duration | When, and how long in minutes |
| Link | A lead, an opportunity, or a customer |
| Owner | Who did it |

<Note>
Recording an activity linked to a lead **stamps its "last contact" automatically** in the same operation.
That is the only source for the stale follow-ups report — an activity with no link leaves a customer
looking neglected despite your call.
</Note>

---

## CRM reports

From the **Reports Hub**:

| Report | The question it answers |
|---|---|
| **Sales funnel** | How many leads and opportunities sit at each stage — and where deals leak |
| **Rep performance** | Sales and opportunities per owner |
| **Lead conversion** | The converted share of the total, and from which source |
| **Pipeline** | Raw and weighted values by stage |
| **Stale follow-ups** | Leads whose "last contact" is long past — an instant call list |

---

![Opportunity pipeline — open opportunities by stage and expected value](../assets/reports/opportunity-pipeline.png)

## A full example

<Steps>
  <Step title="Enter a lead">
    "Al-Noor Trading Est.", a phone number, source "Sana'a exhibition", rating **hot**, estimated value 2,500,000 YER, owner Ahmed.
  </Step>
  <Step title="Record an activity">
    A call → status moves to **contacted** and "last contact" is stamped automatically.
  </Step>
  <Step title="Qualify it">
    After a qualifying meeting: status **qualified**.
  </Step>
  <Step title="Convert it">
    Enter the tax number and a 500,000 credit limit → customer `CUS-0042`, opportunity "Opportunity Al-Noor", and the lead becomes **converted**.
  </Step>
  <Step title="Move the opportunity">
    Qualified → **proposal** at 2,400,000 → **negotiation** → **won** → probability 100% and the close date stamped.
  </Step>
  <Step title="Create the follow-up task">
    "Follow up on the first payment delivery" with a due date and high priority.
  </Step>
  <Step title="Review the impact">
    In the Reports Hub: the funnel, the pipeline, and Ahmed's performance.
  </Step>
</Steps>

---

## Fixed rules

- **An opportunity never moves backwards.** The machine forces a real decision (won or lost) instead of "reopening" a dead deal, which keeps funnel statistics honest.
- **Converted is final.** A converted lead does not return to the active leads list — continue through the customer and its opportunities.
- **Last contact is never written by hand.** Recording a linked activity is the only way to update it.
- **The triple link is required.** Tasks and activities attach to a lead, an opportunity, or a customer; without a link the stale follow-ups report does not work.

---

## Common errors and fixes

| Message as shown | Cause | Fix |
|---|---|---|
| "Cannot change the stage of a locked opportunity" | The opportunity is won or lost | Create a new opportunity for the next piece of work |
| "Illegal transition from stage … to …" | Moving backwards, or an illogical skip | Move forward only between open stages |
| The lead does not appear in the list | Its status is "converted" or "lost" | Check the status filter |
| "Last contact" is old despite the calls | Activities were recorded without linking the lead | Link the activity when recording it |
| "The lead is already converted" | A double conversion from a repeated click | Check the customer code in the first success message |

<AccordionGroup>
  <Accordion title="Why can't I delete a lost opportunity?" icon="triangle-exclamation">
    Because it is data. A lost opportunity feeds the funnel and conversion reports and the analysis of why
    deals are lost. Mark it "lost" and leave it — deleting erases information you need to improve the funnel.
  </Accordion>
  <Accordion title="What is the difference between a task and an activity?" icon="list-check">
    A task is a promise about what will happen (a call on Thursday), and an activity is a record of what
    did happen (a 20-minute call). Use the first for planning and the second for documentation — the
    difference between them is the quality of your follow-up.
  </Accordion>
  <Accordion title="Does conversion create a duplicate customer?" icon="users">
    No. Conversion reads the lead and creates one customer with a new `CUS-` code. A manual search in the
    customer manager before converting prevents duplication if you suspect the customer already exists.
  </Accordion>
</AccordionGroup>

---

<Tip>
Rate leads honestly. Loose "hot" ratings make the funnel a false forecasting tool. Make it a daily rule:
every hot lead has an activity within the last 7 days — the stale follow-ups report exposes the violators
automatically.
</Tip>

---

<CardGroup cols={2}>
  <Card title="Customers" icon="users" href="/en/08-sales/01-customers">
    The record a converted lead becomes part of after conversion.
  </Card>
  <Card title="Sales invoice" icon="receipt" href="/en/08-sales/02-invoices">
    The next step after a won deal — turning it into actual revenue.
  </Card>
  <Card title="Reports Hub" icon="chart-line" href="/en/14-reports/02-reports-hub">
    Where the funnel, conversion, and weighted pipeline reports are read.
  </Card>
</CardGroup>
