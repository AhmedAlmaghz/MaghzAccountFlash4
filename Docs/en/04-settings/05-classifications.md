---
title: "Classifications — Types, Categories, Units, and Cash Boxes"
sidebarTitle: "Classifications"
description: "Product types and categories, units of measure, cash boxes, and cost centers — the organizational layer inventory, cash, and reports are built on."
slug: "en/04-settings/05-classifications"
group: "Settings"
language: "en"
created: 2026-09-12
version: "0.36.20"
author: "Ahmed Almaghz"
---

# Classifications — Types, Categories, Units, and Cash Boxes

![Product types screen](../assets/settings/product-types.png)

<Info>
Five settings pages that issue no document themselves, yet every document depends on them: the **product type** decides
where an item appears, **categories** decide how reports filter it, **units** decide how its quantity is measured,
the **cash box** decides which GL account cash lands in, and the **cost center** decides who bears the expense.
Set all five before entering the first product and the first invoice.
</Info>

- **Location:** Sidebar ← Settings ← (Product Types · Product Categories · Units of Measure · Cash Boxes · Cost Centers)
- **Routes:** `/settings/product-types` · `/settings/product-categories` · `/settings/units` · `/settings/cash-boxes` · `/settings/cost-centers`
- **Permissions:** `settings.view` to view, `settings.create` to add, `settings.edit` to edit, `settings.delete` to delete
- **Isolation:** every record is tied to a `company_id`, and each company has its own independent classifications
- **Audit:** every add, edit, and delete is written to the audit log with the user and time

<Note>
Buttons you lack the permission for are **hidden**, not shown disabled. If the "New" button is absent you are missing
`settings.create`, not looking at a broken system.
</Note>

---

## The difference between type and category

This is the most repeated mistake during initial setup: type and category are treated as the same thing, then inventory
and manufacturing rules break.

| Tool | Nature | Example |
|---|---|---|
| **Product type** | **One** primary classification per product — determines its behavior across modules | "Finished goods" appears in sales, purchases, and inventory, versus "Raw material" which appears in manufacturing |
| **Product categories** | **Multiple** tags per product, arranged in a hierarchy | "Orange juice" carries: Food ← Beverages, and also "Ramadan offers" |

**The rule:** the type determines **behavior** (stock tracking, bill of materials, where it appears). The category
determines **grouping** (filtering, reports, offers). Do not turn categories into types to split inventory.

```mermaid
erDiagram
    PRODUCT_TYPE ||--o{ PRODUCT : "determines behavior once"
    PRODUCT_CATEGORY ||--o{ PRODUCT_CATEGORY : "parent category"
    PRODUCT }o--o{ PRODUCT_CATEGORY : "multiple tags"

    PRODUCT_TYPE {
        string nameAr
        bool appearsInSales
        bool hasStockTracking
        bool hasBOM
    }
    PRODUCT_CATEGORY {
        string name
        uuid parentId
    }
```

---

## 1. Product types

- **Access:** Settings ← Product Types (`/settings/product-types`)
- **Purpose:** manage the types that determine where each product appears and which rules apply to it.
- **Permission:** `settings.create` / `settings.edit` / `settings.delete`

### Fields

| Field | Description | Required/Optional |
|---|---|---|
| Arabic name | The type name | Required |
| English name | The type name in English | Optional |
| Code | A short code shown in a monospaced font | Optional |
| Appears in sales / purchases / inventory / manufacturing | Four independent switches controlling whether products of this type appear in each module | Optional |
| Stock tracking | Whether products of this type are subject to quantity tracking (`hasStockTracking`) | Optional |
| Has a bill of materials (BOM) | Whether a BOM may be defined for products of this type (`hasBOM`) | Optional |
| Active | The type's status (`isActive`) — inactive types do not appear when entering a product | Default: active |

Adding and editing happen in a modal, and deletion in an explicit confirmation box.

<Warning>
"Stock tracking" and "has BOM" are not decoration: turning off the first removes products of the type from inventory
balances and from the cost of goods sold calculation, and turning off the second prevents creating a BOM for any product
of the type. Set them **before** creating products, because changing them later does not rewrite past transactions.
</Warning>

---

## 2. Product categories

![Product categories screen](../assets/settings/product-categories.png)

- **Access:** Settings ← Product Categories (`/settings/product-categories`)
- **Purpose:** a tag tree linked to products in a **many-to-many** relationship: a product carries several categories, and a category groups several products.
- **Permission:** `settings.*`

### Screen and actions

| Action | Description |
|---|---|
| **New category** | A modal with the category name + the **parent category** (`parentId`, optional) — choosing a parent makes it a child under that parent |
| **Edit** | Change the name or move the category to another parent |
| **Delete** | An explicit confirmation box; deletion is **blocking**: as long as the category is linked to products, deletion fails |
| **Expand/collapse** | An arrow beside each node with children, plus a "number of subcategories" counter |

### How categories link to products

The link is not made here, but from the products page in the inventory module: when creating or editing a product you
choose several categories from the tree. Categories then work as filters in the product list and in inventory and sales
reports.

**Tree example:**

```mermaid
flowchart TB
    A["Food"] --> B["Beverages"]
    A --> C["Canned goods"]
    B --> D["Juices"]
    E["Building materials"] --> F["Sanitary ware"]
```

Two to three levels of depth are enough for any practical filtering. A deeper tree slows selection during product entry
and adds no precision to reports.

---

## 3. Units of measure

![Units of measure screen](../assets/settings/units.png)

- **Access:** Settings ← Units of Measure (`/settings/units`)
- **Purpose:** define purchase and sales units (piece, carton, kilo) with the conversion factor between them.

| Field | Description | Required/Optional |
|---|---|---|
| Arabic name | The unit name | Required |
| English name | The unit name in English | Optional |
| Code | A short code | Optional |
| Conversion factor | How many base units this unit equals | Default 1 |
| Base unit (`baseUnitId`) | The unit this factor is expressed in — leave it empty for the base unit itself | Optional |

**Example:** a "carton" unit with a conversion factor of 12 and a base of "piece" means the carton = 12 pieces. Inventory
is always stored and valued in the base unit, and the stock figure in reports does not change when the sales unit changes.

<Tip>
Create the base unit first with a factor of 1 and no base, then link the other units to it. If you create "carton" before
"piece" you will have to go back and edit it to choose the base.
</Tip>

---

## 4. Cash boxes

![Cash boxes screen](../assets/settings/cash-boxes.png)

- **Access:** Settings ← Cash Boxes (`/settings/cash-boxes`)
- **Purpose:** define the **cash drawer** tied to a GL account. Every cash movement passes through a cash box: POS sales, cash invoices, receipt and payment vouchers, payroll disbursement, and end-of-service settlements.

```mermaid
flowchart LR
    A["Cash invoice / POS shift"] --> B["Cash box"]
    B --> C["GL account linked to the box"]
    C --> D["Trial balance"]
    B --> E["Shift difference: shortage or overage"]
    E --> C
```

![Detailed cash boxes — movement and balance for every cash box](../assets/reports/cash-boxes-detailed.png)

### Fields

| Field | Description | Required/Optional |
|---|---|---|
| Name | The box name (for example: "Head office cash box") | Required |
| Code | A short code shown in a monospaced font | Optional |
| Opening balance | The cash balance when the box starts being used (`currentBalance`) | Default 0 |
| Accounting account | The GL account linked to the box — usually "Cash on hand" | Optional — strongly recommended |
| Branch | The branch the box is located in | Optional |
| Responsible | The user responsible for the box (`responsibleUserId`) | Optional |
| Active | Appears in cash box pickers | Default: active |

The table shows the current balance of each box next to its name. Deletion requires explicit confirmation, and fails if
the box has transactions.

<Warning>
A box with no GL account works in POS but produces no balanced accounting entry — cash moves and the books do not know
where. Bind the account **before** the first shift.
</Warning>

---

## 5. Cost centers

![Cost centers screen](../assets/settings/cost-centers.png)

- **Access:** Settings ← Cost Centers (`/settings/cost-centers`)
- **Purpose:** distribute expenses and revenues across responsibility centers (departments, projects, branches) to measure each center's profitability.

| Field | Description | Required/Optional |
|---|---|---|
| Arabic name | The center name | Required |
| English name | The name in English | Optional |
| Code | A short code | Optional |
| Type (`type`) | `department` · `project` · `branch` | Required |
| Parent center (`parentId`) | Makes the center a child under a higher center for report aggregation | Optional |
| Budget | The planned budget — shown next to actual expense for comparison | Default 0 |
| Active | Appears in center pickers | Default: active |

**Example:** create "Sales", "Maintenance", and "Expansion project" with their budgets, then distribute expenses across
them for a profitability report per center.

---

## Recommended setup order

<Steps>
  <Step title="Product types">
    Settings ← Product Types ← "New type" ← "Finished goods" with sales, purchases, and inventory enabled ← save.
  </Step>
  <Step title="Category tree">
    Settings ← Product Categories ← create "Food" with no parent, then "Beverages" with parent "Food", then "Juices" with parent "Beverages".
  </Step>
  <Step title="Units of measure">
    Add "Piece" with factor 1 and no base, then "Carton" with factor 12 and base "Piece".
  </Step>
  <Step title="Cash boxes">
    One box per actual drawer, with the accounting account, branch, and responsible user.
  </Step>
  <Step title="Cost centers">
    The departments and projects with their planned budgets.
  </Step>
  <Step title="Link at point of use">
    When entering a product you choose the type, categories, and units; when opening a shift you choose the cash box.
  </Step>
</Steps>

---

## Rules and common mistakes

<AccordionGroup>
  <Accordion title="Why can't I find my cash box on the POS screen?" icon="cash-register">
    Three causes, in order: the box is inactive, it is tied to a branch different from the shift's branch, or you do not
    have `settings.view` so the list is not loaded. Review the three fields, then reopen the screen.
  </Accordion>

  <Accordion title="Why does deleting a category or type fail?" icon="triangle-exclamation">
    The record is in use: products linked to the category or type, or transactions on the cash box. Move the usages
    first (change the products' type or categories), then delete. The system refuses deletion rather than leaving
    dangling records.
  </Accordion>

  <Accordion title="How do I get a cost center's profitability?" icon="chart-line">
    Enter the budget on the center's card, then distribute expenses to it when posting vouchers and invoices.
    The report compares budget against actual expense; a center with no budget shows no consumption ratio.
  </Accordion>

  <Accordion title="Are old transactions affected by editing a unit?" icon="arrows-rotate">
    No. Posted quantities are stored in their base unit at posting time; changing the conversion factor applies to new
    documents only.
  </Accordion>
</AccordionGroup>

| Message/Behavior | Cause | Fix |
|---|---|---|
| "Name is required" | You left the Arabic name empty | Enter the name and save |
| The category does not appear as a child | You did not choose a "parent category" when creating it | Edit it and choose the required parent |
| I cannot find a cash box on the POS screen | The box is inactive or tied to another branch | Activate it or link it to the correct branch |
| Deletion failed | The record is used by products or transactions | Move the usages first, or leave the record |
| The center's budget does not appear in the report | No budget value was entered | Edit the center and enter the budget |

---

## Tips

- **Do not over-branch:** a tree of 2-3 levels is enough for any filtering, and anything deeper slows entry.
- **Give every cash box a specific responsible user:** it clarifies accountability when reconciling shift differences in the Z report.
- **Review budget against expense monthly** for every center from the reports module, not at year end.
- **Use `Ctrl+K`** to jump quickly to any of the five pages instead of navigating the sidebar.

---

<CardGroup cols={2}>
  <Card title="Default Accounts" icon="sitemap" href="/en/04-settings/06-default-accounts">
    Which GL account cash, sales, and inventory go to — the next step after setting up cash boxes.
  </Card>
  <Card title="Products Guide" icon="box" href="/en/07-inventory/01-products">
    Linking the type, categories, and units to each item, and how they are read in inventory.
  </Card>
  <Card title="POS and Shifts" icon="cash-register" href="/en/10-pos/02-shifts">
    How a cash box is consumed in a shift and how its differences are reconciled.
  </Card>
  <Card title="VAT" icon="percent" href="/en/04-settings/03-vat">
    The default rate and the tax account used on posting.
  </Card>
</CardGroup>
