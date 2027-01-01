import type { LlmTool, ToolDefinition } from '../types';

/**
 * toolDescriptionsEn — canonical ENGLISH tool & parameter descriptions for LLM wire schemas.
 *
 * `ToolDefinition.descriptionAr` stays untouched for Arabic cards, audit logs and
 * contract tests. `toLlmTools` calls `toLlmToolDefinition` here so the model
 * receives concise, non-contradictory English descriptions and English parameter
 * descriptions (no stale ghost-tool hints like `sales.get_quotations` that used
 * to lurk inside Arabic description text).
 */

export const EN_TOOL_DESCRIPTIONS: Record<string, string> = {
  // Core & app / navigation & discovery
  'core.get_company_info': 'Get current company profile: name, default currency and tax registration number.',
  'app.list_pages': 'List application pages accessible to the current user with their navigation keys. Use before app.navigate.',
  'app.navigate': 'Open an application page for the user by page key from app.list_pages (pass a page key returned by app.list_pages, not a tool name).',
  'app.find_tools': 'Search the full RBAC-permitted tool registry by capability (English keywords like "payroll", "stock adjustment", or native terms). Returns matching tool names and schemas — discovered tools are auto-advertised on the next cycle.',

  // Search & entity resolution
  'ai.resolve_entities': 'Resolve human entity names/fragments/codes to IDs across kinds (customer, supplier, product, account, cash_box, warehouse, employee, lead, opportunity, invoice, purchaseInvoice, quotation, receiptVoucher, paymentVoucher, workOrder, bom, task, activity, asset). Pass clean short {text, kind} pairs (up to 24). Returns same (use id), confirm (ambiguous candidates — ask one question for writes or pick strongest with stated assumption for reads), missing (try ONE shorter/transliterated fragment or code before concluding missing).',
  'jev.search_all': 'Unified fallback entity search mid-chain when resolution block and ai.resolve_entities did not cover a needed lookup. Not the default first step.',
  'search.customers': 'Search customers by full or partial name, code, or phone. Returns id, name, phone, balance. Pass a short fragment, not a sentence; empty query browses top customers.',
  'search.suppliers': 'Search suppliers by partial/full name, code or phone. Returns id, name, phone, balance.',
  'search.products': 'Search products by partial name (Arabic or English), code, SKU or barcode. Returns id, code, name, salePrice, costPrice, quantity, unit, default sale/purchase unit info and usage type.',
  'search.product_units': 'List a specific product\'s units (base/pack such as carton/dozen/piece) with unitId, factor, salePrice, purchasePrice and default flags. Call before passing a non-base unit to an invoice.',
  'search.accounts': 'Search chart of accounts by code or full/partial name. Returns id, code, name and type. Also returns low-confidence expense suggestions (suggestions) on miss — never use suggestions blindly without user confirmation.',
  'search.leads': 'Search CRM leads by name, email or phone. Returns id, name, phone, status.',
  'search.opportunities': 'Search CRM opportunities by name. Returns id, name, stage and value.',
  'search.employees': 'Search employees by name, employee number or email. Returns id, name and details.',
  'search.quotations': 'Search sales quotations by quotation number or customer name. Returns id, status, amount.',
  'search.warehouses': 'Search warehouses by name. Returns warehouse id and name.',
  'search.sales_invoices': 'Search sales invoices by invoice number or customer name. Returns id, number, status, amount.',
  'search.purchase_invoices': 'Search purchase invoices by invoice number or supplier name. Returns id, number, status, amount.',
  'search.purchase_orders': 'Search purchase orders by order number or supplier name. Returns id, status. Use before purchases.convert_order_to_invoice.',
  'search.boms': 'Search bills of materials (BOMs) by product name or version. Returns id and total cost.',
  'search.work_orders': 'Search production work orders by order number or product name. Returns id, status, quantity.',
  'search.receipt_vouchers': 'Search customer receipt vouchers by voucher number or customer name. Returns id, status, amount.',
  'search.payment_vouchers': 'Search payment vouchers by voucher number or supplier name. Returns id, status, amount.',
  'search.tasks': 'Fuzzy search CRM tasks by title or assignee. Returns id, status, priority.',
  'search.activities': 'Search CRM activities by subject/topic or type. Returns id, type, date.',
  'search.sales_returns': 'Search sales returns by return number or customer name. Returns id, status, amount.',
  'search.purchase_returns': 'Search purchase returns by return number or supplier name. Returns id, status, amount.',
  'search.journal_entries': 'Search journal entries by reference, description, or party name (matches customer/supplier/employee names tagged on JE lines), or exactly by partyId+partyType. Returns id and details. Use before creating a party JE to avoid duplicates.',
  'search.stock_movements': 'Search stock movements by product name or movement type. Returns movement id and quantity.',
  'search.attendance': 'Search employee attendance records by employee name, date or attendance status. Returns record id.',
  'search.leaves': 'Search leave requests by employee name, leave type, status or date. Returns request id and status.',
  'search.document_sequences': 'List document numbering sequences (invoices, vouchers, orders) with their IDs. Useful before linking sequence configuration.',
  'search.product_types': 'List/search product types (classification of product behavior/usage). Returns id and name — use before creating a product to link its type.',
  'search.units': 'List/search global units of measure. Returns id and name.',
  'search.cash_boxes': 'List/search cash boxes and petty cash funds (id, name, balance). Call with empty/short query before cash receipts/payments to get cashBoxId.',
  'search.cost_centers': 'Search cost centers by name/code. Returns id and name.',
  'search.payroll_runs': 'Search payroll runs by period/status. Returns run id, status, month and year.',
  'search.end_of_services': 'Search end-of-service (EOS) records by employee/status. Returns record id, status, employee name.',
  'search.stock_adjustments': 'Search stock adjustments by product/warehouse/status/number. Returns adjustment id, product, warehouse, difference, status.',
  'search.stock_transfers': 'Search warehouse stock transfers by number/status. Returns transfer id, source and target warehouses, status.',
  'search.categories': 'Search product categories. Returns category id and name.',
  'search.branches': 'Search company branches. Returns branch id and name.',
  'search.currencies': 'List company currencies with code and exchange rate. Use for multi-currency documents.',
  'search.departments': 'Search HR departments by department or manager name. Returns id and employee count.',
  'search.fixed_assets': 'Search fixed assets by name or code. Returns id, book value and status.',

  // Sales & CRM core reads
  'sales.get_sales_summary': 'Get sales summary for an optional date range (YYYY-MM-DD): invoice count, total sales, paid and outstanding amounts.',
  'sales.get_invoices': 'List sales invoices (number, customer, date, total, paid, status), optionally filtered by status/date.',
  'sales.get_ar_aging': 'Get accounts receivable aging buckets for customers (0-30, 31-60, 61-90, 90+ days overdue).',
  'sales.get_customer_statement': 'Get a customer account statement (invoices, receipts, payments/credits and running balance). mode="full" returns up to limit movements with aging summary.',
  'purchases.get_invoices': 'List purchase invoices (number, supplier, date, total, status), optionally filtered by status/date.',
  'purchases.get_ap_aging_total': 'Get total accounts payable owed to suppliers (unpaid purchase balances).',
  'inventory.get_products': 'List products with code, name, sale price, cost price and stock quantity; optional name/code search.',
  'crm.get_leads': 'List CRM leads (name, phone, status, rating, estimated value).',
  'crm.get_opportunities': 'List sales opportunities and pipeline value by stage.',
  'crm.get_tasks': 'List CRM follow-up tasks (title, priority, status, due date, overdue flag); filter by status/priority.',
  'crm.get_activities': 'List CRM contact activities (calls, meetings, visits); filter by type.',
  'hr.get_employees': 'List employees (employee number, name, department, job title, basic salary, status).',
  'read.employee_payroll_history': 'Get payroll run history for an employee (basic pay, allowances, deductions, net salary), or recent payroll history.',
  'read.attendance_summary': 'Get attendance summary for a period/month: present, absent, late, on-leave counts and attendance rate.',
  'read.end_of_service': 'Get end-of-service benefit details (last salary, years of service, benefit amount, reason, status).',

  // Sales writes
  'sales.create_customer': 'Create a new customer with optional phone/email/address/tax number, creditLimit and openingBalance (opening balance auto-posts an accounting entry).',
  'sales.create_invoice': 'Create a DRAFT sales invoice for a customer with line items (productId or product name via resolver, quantity, optional unitPrice, optional unitId XOR unitName). Server computes totals and VAT from company settings. Payment defaults to credit unless user said cash (then paymentType="cash" + cashBoxId). Never posts unless user explicitly asked.',
  'sales.create_and_post_invoice': 'Create AND immediately post a sales invoice in one atomic flow. Use ONLY when the user explicitly asked to create and post (post gate enforced).',
  'sales.post_invoice': 'Post an existing draft sales invoice (requires explicit user posting request). Posts AR or cash, revenue, VAT, COGS and stock movement; immutable afterwards.',
  'sales.create_quotation': 'Create a sales quotation for a customer with line items (prices from user or catalog defaults). Non-posting commercial offer.',
  'sales.create_sales_return': 'Create a sales return (credit for returned goods) against a sale/customer. Draft by default; posting requires explicit user request.',
  'sales.post_return': 'Post a draft sales return (updates customer balance and returns stock to inventory). Requires explicit user posting request.',
  'sales.update_customer': 'Update existing customer profile fields (name, phone, email, address, taxNumber, creditLimit, isActive). Never overwrite computed ledger balance directly.',
  'sales.update_invoice': 'Update mutable header fields of a sales invoice (notes, status, discount or paid amount per schema). Cannot change invoice lines or customer; posted invoices are not line-editable.',
  'sales.delete_invoice': 'Soft-delete a DRAFT sales invoice (requires reason where applicable). API rejects deleting posted invoices — reverse them instead.',
  'sales.update_quotation': 'Update a quotation\'s notes, status or expiry/validity date.',
  'sales.delete_quotation': 'Delete a quotation by ID. Use search.quotations or resolution to obtain the ID.',
  'sales.update_return': 'Update notes/status fields on an existing sales return document.',
  'sales.delete_return': 'Soft-delete a DRAFT sales return (API rejects deleting posted returns). Requires reason where applicable.',
  'sales.convert_quotation_to_invoice': 'Convert an accepted/open quotation (draft/sent/accepted) into a DRAFT sales invoice; quotation becomes converted on success.',

  // Purchases writes
  'purchases.create_supplier': 'Create a new supplier with optional contact/address details and optional openingBalance (auto-posted via opening-balance account).',
  'purchases.create_invoice': 'Create a DRAFT purchase invoice from a supplier with line items (productId/name, quantity, optional unitPrice/unitId). Server computes totals and input VAT per settings. Draft by default unless explicit posting requested.',
  'purchases.create_and_post_invoice': 'Create AND immediately post a purchase invoice in one flow. Use ONLY when the user explicitly asked to create and post.',
  'purchases.post_invoice': 'Post a draft purchase invoice (creates accounting entry, AP and stock/receipt effects). Requires explicit user posting request.',
  'purchases.create_purchase_order': 'Create a draft purchase order for a supplier with items, quantities and optional prices.',
  'purchases.convert_order_to_invoice': 'Convert an open purchase order (draft/sent/partially_received/received) into a DRAFT purchase invoice; order status updates to invoiced.',
  'purchases.create_purchase_return': 'Create a purchase return to a supplier. Draft by default; posting requires explicit user request.',
  'purchases.post_return': 'Post a draft purchase return (updates supplier balance and stock). Requires explicit user posting request.',
  'purchases.update_supplier': 'Update existing supplier contact/tax/status fields.',
  'purchases.update_invoice': 'Update notes or status on an existing purchase invoice (does not edit paid amounts or discount — use a payment voucher to pay).',
  'purchases.delete_invoice': 'Soft-delete a DRAFT purchase invoice. Posted or paid invoices cannot be deleted.',
  'purchases.update_order': 'Update notes or status on an existing purchase order (orderId from resolution or search.purchase_orders).',
  'purchases.delete_order': 'Soft-delete a draft purchase order.',
  'purchases.update_return': 'Update notes/status fields on a purchase return (returnId via resolution or search.purchase_returns).',
  'purchases.delete_return': 'Soft-delete a draft purchase return.',
  'purchases.delete_supplier': 'Delete a supplier by ID. API returns FK error if supplier has linked documents — suggest deactivating instead.',

  // Accounting writes & diagnostics
  'accounting.create_receipt_voucher': 'Create a customer receipt voucher (draft by default). Optionally allocate to open customer invoices within outstanding balance. Set status="posted" ONLY when user explicitly asked to post.',
  'accounting.create_payment_voucher': 'Create a payment voucher to a supplier (supplierId), an employee (employeeId + expenseAccountId for the advance/expense account), or a direct expense (expenseAccountId without supplier). Draft by default; status="posted" only on explicit user request.',
  'accounting.create_expense_voucher': 'Create a draft general expense payment voucher (no supplier needed). Expense account and cash box auto-match from description/notes then company default, disclosed via via/resolvedVia fields.',
  'accounting.create_journal_entry': 'Create a balanced journal entry with debit and credit legs (entries[].accountId or accountName/accountCode + debit/credit; optional per-leg partyType customer|supplier|employee with partyId). Leaf accounts only; SUM(debit) must equal SUM(credit). Creates an UNPOSTED DRAFT by default — it posts in the same call only when status="posted" AND the user explicitly asked to post; otherwise draft, posted later via accounting.post_journal_entry. Tag the party on the party control leg itself (trade debtors 11201 for a customer, trade creditors 21101 for a supplier), never on the expense/revenue leg: e.g. a customer discount is Dr discount-allowed (no party) / Cr trade debtors (party=customer) — only the control leg moves the party statement.',
  'accounting.create_journal_flow': 'Create a journal entry and post it immediately in one flow (legs via entries, optional per-leg partyType/partyId). Use ONLY on explicit user request to post.',
  'accounting.create_account': 'Create a new chart-of-accounts entry (code, name, type, optional parentId). Verify code uniqueness via search.accounts first.',
  'accounting.update_account': 'Update fields of an existing chart account (only passed non-empty fields change).',
  'accounting.delete_account': 'Delete a chart account. Fails if the account has journal movements or non-zero balance.',
  'accounting.post_journal_entry': 'Post a draft journal entry to the ledger. Requires explicit user posting request.',
  'accounting.delete_journal_entry': 'Delete a journal entry (draft; posted entries are protected and must be reversed via accounting.reverse_document).',
  'accounting.update_journal_entry': 'Update a DRAFT journal entry only (notes/date partial edit, or replace all legs with a balanced set). Posted entries must be reversed.',
  'accounting.update_receipt_voucher': 'Edit fields of a receipt voucher (notes, amount, linked invoice, amountApplied, status draft/cancelled per schema).',
  'accounting.delete_receipt_voucher': 'Delete a draft receipt voucher. API rejects vouchers that have amounts allocated (amount_applied > 0).',
  'accounting.update_payment_voucher': 'Edit fields of a payment voucher (notes, amount, linked invoice, amountApplied, status draft/cancelled per schema).',
  'accounting.delete_payment_voucher': 'Delete a draft payment voucher. API rejects vouchers with allocated amounts (amount_applied > 0).',
  'accounting.post_receipt_voucher': 'Post a draft receipt voucher (creates ledger entry and settles customer balance). Requires explicit user posting request.',
  'accounting.post_payment_voucher': 'Post a draft payment voucher (creates ledger entry and settles supplier/expense). Requires explicit user posting request.',
  'accounting.reverse_document': 'Reverse a POSTED document with a mandatory reason: manual JE via mirror entry, invoice via posted return of remaining amount, voucher via reversed JE legs and status flip.',
  'accounting.close_fiscal_year': 'Year-end closing. ALWAYS preview first with previewOnly=true (shows revenue/expense/net). With previewOnly=false posts CLS closing entry to retained earnings and locks the fiscal year — irreversible, explicit user consent required.',
  'accounting.revalue_fx': 'Revalue open foreign-currency invoice balances at current exchange rates and post the FX difference journal (reference FX-YYYYMMDD), skipping amounts already revalued. Posts ledger — explicit posting request needed.',
  'accounting.run_depreciation': 'Post monthly depreciation for all active fixed assets (Dr depreciation expense / Cr accumulated depreciation) on month-end date, skipping months already posted. Requires explicit user request.',
  'diagnose.posting_blockers': 'Inspect a specific sales/purchase document and identify concrete posting blockers (already posted, cancelled, missing cash box/insufficient funds, missing default accounts, period lock).',
  'diagnose.unbalanced_entries': 'Audit journal entry balance for a period: find unbalanced legs, posted entries with no lines, and reconcile totals — evidence-based diagnosis.',

  // Inventory, manufacturing, POS
  'inventory.create_product': 'Create a new product (name, salePrice, costPrice, unit/type/barcode/SKU options) with optional opening stock that auto-posts movement and journal.',
  'inventory.update_product': 'Update existing product card fields (name, prices, unit, barcode, SKU, type, active flag).',
  'inventory.delete_product': 'Delete a product. API rejects products referenced by invoices or stock movements.',
  'inventory.create_warehouse': 'Create a new warehouse (name, code, optional address).',
  'inventory.update_warehouse': 'Update warehouse name, address or active status.',
  'inventory.delete_warehouse': 'Delete a warehouse. API rejects warehouses linked to stock movements.',
  'inventory.create_stock_adjustment': 'Create a DRAFT stock adjustment correcting book vs physical quantity for a product/warehouse. Posts stock & journal ONLY if user explicitly asked to post.',
  'inventory.update_stock_adjustment': 'Update fields of a stock adjustment (counted/system quantity, reason, unit cost); difference recomputed automatically.',
  'inventory.delete_stock_adjustment': 'Soft-delete a draft stock adjustment (posted adjustments cannot be deleted).',
  'inventory.post_stock_adjustment': 'Post a stock adjustment (updates physical stock and posts variance journal). Requires explicit user posting request.',
  'inventory.create_stock_transfer': 'Create a stock transfer between two DIFFERENT warehouses with items and quantities (draft/workflow per schema).',
  'inventory.post_stock_transfer': 'Post/complete a warehouse stock transfer (decrements source and increments destination). Requires explicit user request.',
  'inventory.delete_stock_transfer': 'Delete a stock transfer (API rejects posted/completed transfers).',
  'inventory.transfer_stock': 'Transfer a specific product quantity directly from one warehouse to another (source decreases, destination increases). Use warehouseIds from resolution/search.',
  'inventory.create_category': 'Create a new product category by name, optionally under a parent category.',
  'inventory.update_category': 'Update a product category\'s name or parent category.',
  'inventory.delete_category': 'Delete a product category. API rejects categories assigned to products.',
  'inventory.create_product_unit': 'Add a UOM (carton/dozen/pack…) to a specific product with explicit conversion factor and optional unit-specific sale/purchase prices and barcode. Never guess factor.',
  'inventory.update_product_unit': 'Update an existing product unit row (factor, prices, barcode, base/default flags) by row unitId. Old documents keep frozen snapshots.',
  'inventory.delete_product_unit': 'Delete an additional product unit row. API protects the sole remaining unit row.',
  'manufacturing.check_bom_availability': 'Check raw material stock availability for a planned production quantity against a BOM: required vs available per material, shortage flags and max producible quantity.',
  'manufacturing.create_bom': 'Create a Bill of Materials for a finished product with component materials, quantities and costs (cost auto-calculated). outputQuantity is finished units produced per BOM batch.',
  'manufacturing.update_bom': 'Update BOM header fields (name, notes, active/status).',
  'manufacturing.delete_bom': 'Delete a BOM. API rejects BOMs referenced by work orders.',
  'manufacturing.create_work_order': 'Create a production work order to manufacture a product. quantity is the number of BOM batches (expected output = quantity × BOM outputQuantity per work-order rules).',
  'manufacturing.update_work_order': 'Update work-order quantity, notes or due date (change status ONLY via manufacturing.update_work_order_status).',
  'manufacturing.update_work_order_status': 'Change work-order status: in_progress issues raw materials from stock immediately (fails if insufficient stock); completed delivers finished goods to stock; cancelled per lifecycle. Requires real workOrderId.',
  'manufacturing.delete_work_order': 'Delete/soft-delete an unposted work order (API rejects completed/in-progress posted orders).',
  'pos.get_active_shift': 'Get the current user/cashier\'s open POS shift (shiftId, box, opening balance). Call before any POS checkout or opening a shift.',
  'pos.open_shift': 'Open a new POS shift for the current cashier with a cash box and opening float. Only one open shift per cashier.',
  'pos.close_shift': 'Close a POS shift after physical cash count — computes expected vs counted cash and posts variance journal automatically.',
  'pos.list_shifts': 'List POS shifts newest first with pagination.',
  'pos.get_shift_summary': 'Get shift totals (invoice count, gross total, cash, credit, expected cash) — basis of the Z-report. Pass shiftId or leave empty for active shift.',
  'pos.checkout_sale': 'Execute an atomic POS sale on an open shift: receipt invoice + payments + journal (cash/credit + perpetual COGS) + stock deduction. Pass real shiftId and real productIds.',

  // CRM writes
  'crm.create_lead': 'Create a new CRM lead with name and optional phone/email/company/source/estimated value/notes.',
  'crm.create_opportunity': 'Create a sales opportunity with name and value, optionally linked to a lead or existing customer.',
  'crm.create_task': 'Create a follow-up task with title, optional dueDate, priority and assignee/linked entity.',
  'crm.create_activity': 'Log a contact activity (call, email, meeting, visit); linked customer last-contacted date updates automatically.',
  'crm.update_lead_status': 'Update a lead\'s status (e.g. contacted/qualified/lost). For qualification with opportunity creation prefer crm.qualify_lead.',
  'crm.update_opportunity_stage': 'Advance an opportunity stage (forward-only: new→qualified→proposal→negotiation→won/lost). won/lost are terminal and locked.',
  'crm.update_activity': 'Update a logged activity (type, title, subject, description, date, duration) by activityId.',
  'crm.complete_task': 'Mark a CRM task as completed (status="completed") by taskId.',
  'crm.win_opportunity': 'Close an opportunity as won (stamps close_date and probability 100%). Does NOT create a sales invoice — ask user before invoicing.',
  'crm.update_lead': 'Edit lead fields: name, phone, email, estimated value, notes, rating, status, owner.',
  'crm.update_opportunity': 'Edit opportunity fields: name, value, stage (respecting forward-only rules), probability, notes, owner.',
  'crm.update_task': 'Edit task fields (title, dueDate, priority, status, assignedTo).',
  'crm.delete_task': 'Delete a CRM task by ID.',
  'crm.delete_lead': 'Delete a CRM lead (fails if it has linked opportunities/tasks/activities — suggest archiving or removing dependents).',
  'crm.delete_opportunity': 'Delete a CRM opportunity by ID.',
  'crm.delete_activity': 'Delete a CRM activity by ID.',
  'crm.create_customer': 'Create a new customer (same underlying API and rules as sales.create_customer). Prefer sales.create_customer for consistency.',
  'crm.update_customer': 'Update customer profile fields from CRM context (same rules as sales.update_customer).',
  'crm.delete_customer': 'Delete a customer (same API as sales delete customer — fails if linked documents exist).',
  'crm.convert_lead_to_customer': 'Convert a lead into a customer atomically: creates customer with sequence code, marks lead converted, and can create an initial opportunity.',
  'crm.qualify_lead': 'Qualify a lead in one coordinated sequence: sets status qualified, creates an opportunity from estimated value, and schedules a follow-up task (compensating rollback on failure).',

  // HR & payroll writes
  'hr.create_employee': 'Create a new employee with full name, basic salary and hire date. Search/resolve first only to confirm no duplicate — do NOT substitute an existing employee\'s ID.',
  'hr.update_employee': 'Update employee profile fields (name, phone, email, department via departmentId, job title, basic salary, active status).',
  'hr.delete_employee': 'Delete an employee. System rejects employees with payroll/leave/attendance history — deactivate them instead.',
  'hr.create_leave': 'Create an employee leave request (type, start/end dates); days counted automatically and overlapping approved leaves rejected.',
  'hr.update_leave': 'Update leave request status (approve/reject/cancel). Check hr.get_leave_balances before approving — API enforces available balance.',
  'hr.delete_leave': 'Delete a leave request (approved leaves cannot be deleted — cancel via hr.update_leave status="cancelled").',
  'hr.get_leave_balances': 'Get an employee\'s leave balances (annual/sick/emergency/unpaid): entitled, used and remaining for this year.',
  'hr.get_employee_details': 'Fetch a full employee profile card: name, employee number, hire date, basic salary, department, job title and active status.',
  'hr.preview_payroll': 'Preview payroll calculations for a month/year (basic, allowances, deductions, overtime from employee cards, components and attendance) without writing anything.',
  'hr.create_payroll_run': 'Create a DRAFT payroll run for a month/year — system computes basic pay, allowances, deductions and overtime from employee cards and payroll components.',
  'hr.generate_payroll_run': 'Preview employee payroll from cards/components/attendance and create the DRAFT payroll run with lines in one step.',
  'hr.process_payroll_flow': 'Full payroll cycle in one flow: preview → create run → post journal entry. Use ONLY when the user explicitly asked to run and post payroll (posting gate enforced).',
  'hr.post_payroll_run': 'Post a draft payroll run to posted status and auto-create the gross payroll accounting entry. Requires explicit user posting request.',
  'hr.delete_payroll_run': 'Delete a DRAFT payroll run (posted payroll runs are protected for financial audit).',
  'hr.save_attendance': 'Record employee attendance for one day (check-in/out times and status); late and overtime minutes derived from company policy — do not compute them yourself.',
  'hr.create_department': 'Create a new department by name with optional manager.',
  'hr.update_department': 'Update department name or manager.',
  'hr.delete_department': 'Delete a department — rejected if employees are still assigned (reassign them first).',
  'hr.preview_end_of_service': 'Preview employee end-of-service entitlement (years of service, last salary, total and breakdown) computed from employee card and company policy before creating.',
  'hr.create_end_of_service': 'Create an end-of-service record for an employee (end date and reason) — system computes service years and benefit automatically; do not send guessed amounts.',
  'hr.update_end_of_service_status': 'Change EOS record status: draft → approved (creates entitlement/provision journal entry) or cancelled. Payment is separate via hr.pay_end_of_service.',
  'hr.pay_end_of_service': 'Pay an APPROVED end-of-service benefit from a specified cash box and create the settlement journal. Must be approved via hr.update_end_of_service_status first.',
  'hr.delete_end_of_service': 'Delete a DRAFT end-of-service record only (use search.end_of_services or resolution for ID).',
  'hr.post_leave_provision': 'Post annual unused leave provision for a completed fiscal year (Dr salary expense / Cr leave provision 21504, booking difference only). Rejected for non-ended years; requires explicit posting request.',

  // Fixed assets & financial statements/reports
  'accounting.get_trial_balance': 'Get trial balance up to optional asOfDate: total debit, total credit, balance check and account balances.',
  'accounting.get_profit_loss': 'Get income statement / profit & loss (revenues, expenses, net profit) for an optional YYYY-MM-DD date range.',
  'accounting.balance_sheet': 'Get balance sheet (assets, liabilities and equity with category totals and balance check) as of a specific date.',
  'accounting.account_ledger': 'Get general ledger for a specific account with running balance per movement (date, description, debit, credit, running balance).',
  'accounting.journal_register': 'Get journal register (book of journal entries) for a date period with debit/credit account details.',
  'accounting.cash_flow': 'Get actual cash flow for a period from cash/bank account (111*) postings in posted journals — not from invoice totals.',
  'accounting.list_fixed_assets': 'List company fixed assets with cost, accumulated depreciation, book value and status.',
  'accounting.fixed_assets_summary': 'Get fixed-asset register totals (cost, accumulated depreciation, book value, fully depreciated count, warranties nearing expiry) with GL reconciliation.',
  'accounting.preview_depreciation': 'Read-only preview of what a monthly depreciation run would post (per-asset lines and month total) without posting anything. Run before posting depreciation.',
  'accounting.create_fixed_asset': 'Register a fixed asset and post its capitalization entry automatically (Dr fixed asset / Cr cash box, supplier or opening equity per funding source).',
  'accounting.dispose_fixed_asset': 'Dispose an active fixed asset with disposal journal (clear accumulated depreciation, proceeds, gain/loss) and terminal status. Requires explicit user request.',
  'sales.revenue_analysis': 'Detailed revenue analysis for a period: gross sales, paid, outstanding, top customers, monthly trend and currency breakdown.',
  'sales.vat_summary': 'VAT summary for a period computed from POSTED journal legs on output/input VAT accounts (net of returns — consistent with tax.vat_return).',
  'sales.top_customers': 'List top 10 customers by purchase revenue with invoice counts and last invoice date.',
  'purchases.purchase_analysis': 'Purchase analysis for a period: total purchases, invoice count, top suppliers and monthly breakdown.',
  'purchases.supplier_statement': 'Get a supplier statement with aging buckets (0-30, 31-60, 61-90, 90+ days).',
  'purchases.top_suppliers': 'List top suppliers ranked by total purchase invoice value.',
  'inventory.stock_valuation': 'Get stock valuation: total inventory value, product count, value by category and highest-value items.',
  'inventory.low_stock_alert': 'List products below their minimum stock level with status classification (critical, low, surplus).',
  'inventory.product_ledger': 'Get full movement ledger for a specific product: in/out movements and running stock balance.',
  'inventory.inventory_analysis': 'Comprehensive inventory analysis: stock value, product count, low-stock items, warehouse distribution and top products.',
  'manufacturing.production_cost': 'Production cost analysis: total costs, planned vs actual costs and work orders grouped by status.',
  'manufacturing.variance_analysis': 'Analyze variance between planned and actual quantities and costs on work orders.',
  'hr.payroll_report': 'Payroll report for a period: gross salaries, headcount and payroll run breakdowns.',
  'hr.leaves_report': 'Leave summary for a period: approved, pending and rejected leave requests.',
  'hr.employees_report': 'Workforce report: total/active employees by department with salary summary.',
  'crm.lead_conversion': 'Lead conversion analysis: conversion stages, conversion rate and breakdown by source.',
  'crm.opportunity_pipeline': 'Sales pipeline analysis: opportunities by stage, expected value and probability-weighted value.',
  'crm.sales_funnel': 'Full sales funnel from lead to customer to opportunity to won to invoice, with conversion rates.',
  'crm.follow_ups': 'Gather everything needing follow-up now: overdue tasks, tasks due today, opportunities past expected close date, stale leads.',
  'crm.rep_performance': 'Compute per-sales-rep performance: assigned leads, converted leads, open/won/lost opportunities, win rate, won value and activities.',
  'reports.dashboard': 'Get company dashboard KPIs: total revenue, expenses, profit, inventory indicators and customer/supplier/employee counts.',

  // Detailed & comparative reports
  'sales.invoices_detailed': 'Detailed sales invoice register with advanced filters (period, customer, product, cash/credit, user) plus totals (sum, paid, cash vs credit counts).',
  'sales.quotations_detailed': 'Quotation list filtered by period, customer and status, with potential deal totals.',
  'sales.returns_detailed': 'Sales returns filtered by period, customer and user.',
  'sales.sales_by_product': 'Sales breakdown by product/item: quantity, revenue, customer count and invoice count; filter by customer or product.',
  'sales.sales_by_user': 'Sales breakdown by user: invoice count, revenue, cash vs credit split.',
  'purchases.invoices_detailed': 'Detailed purchase invoice register with filters (period, supplier, product, cash/credit, user) and aggregates.',
  'purchases.orders_detailed': 'Purchase orders filtered by period, supplier, status and user.',
  'purchases.returns_detailed': 'Purchase returns filtered by period, supplier and user.',
  'purchases.purchases_by_product': 'Purchases breakdown by item: quantity, value, supplier count and invoice count.',
  'purchases.purchases_by_user': 'Purchases breakdown by user: invoice count, value and cash vs credit split.',
  'inventory.movements_detailed': 'Detailed stock movement log (in, out, transfer, adjustment) filtered by period, product, warehouse, type, user — with full-period aggregates.',
  'inventory.stock_status_detailed': 'Stock status breakdown (active/moving vs slow/idle items); filter by product type, warehouse and activity filter.',
  'inventory.stock_by_warehouse': 'Stock summarized by warehouse: item count, total quantity and stock value.',
  'inventory.movements_by_party': 'Stock movements linked to a customer or supplier, showing the party on each movement.',
  'sales.cash_vs_credit': 'Distribution of sales invoices across cash, credit and partial categories over the last 12 months.',
  'purchases.cash_vs_credit': 'Distribution of purchase invoices across cash, credit and partial categories over the last 12 months.',

  // Settings
  'settings.update_company': 'Update company profile fields: name, tax registration number, address, phone, email. Use active session company automatically.',
  'settings.update_branch': 'Update branch name, address, phone or active status by branch ID (from search.branches).',
  'settings.get_document_sequences': 'List document numbering sequences (invoices, orders, vouchers) with prefixes and current numbers.',
  'settings.update_document_sequence': 'Update a document sequence prefix, current number, increment step or active flag. Read current state first — changing numbering affects future documents.',
  'settings.create_product_type': 'Add a new product type (Arabic/English names and active status).',
  'settings.update_product_type': 'Update a product type\'s Arabic/English names or active status.',
  'settings.delete_product_type': 'Delete a product type (only if not referenced by products).',
  'settings.create_unit': 'Add a unit of measure to the global catalog (Arabic/English names, conversion factor, symbol, base flag).',
  'settings.update_unit': 'Update global unit name, symbol, conversion factor or active status.',
  'settings.delete_unit': 'Delete a global unit of measure (only if unused).',
  'settings.create_cash_box': 'Create a cash box (name, opening/current balance and active status).',
  'settings.update_cash_box': 'Update cash box name, current balance or active status (unsent fields unchanged).',
  'settings.delete_cash_box': 'Delete a cash box (only if unreferenced by movements/documents).',
  'settings.create_cost_center': 'Create a cost center (Arabic/English name, code, description, optional parent cost center).',
  'settings.update_cost_center': 'Update cost center name, code, description, parent or active status.',
  'settings.delete_cost_center': 'Delete a cost center.',
  'settings.create_payroll_component': 'Add a payroll component (allowance or deduction): name, kind (addition/deduction), calculation method and value.',
  'settings.update_payroll_component': 'Update payroll component name, kind, calculation method, value or active status.',
  'settings.deactivate_payroll_component': 'Deactivate a payroll component without deleting it (historical payroll runs stay intact; future runs exclude it).',
  'settings.get_payroll_components': 'List active payroll components (allowances/deductions) automatically applied by the payroll engine.',
  'settings.update_default_account': 'Link or unlink the default GL account for a specific business role (pass "none" to unlink). Read current defaults first.',
  'settings.apply_default_template': 'Apply a standard default-account mapping template (trading, manufacturing, services…). Changes default account links — use on explicit request.',
  'settings.get_tax_country': 'Get company tax jurisdiction: country code, VAT rate percentage (e.g. 15 means 15%) and timezone.',
  'settings.set_tax_country': 'Set company tax country profile (SA 15%, AE 5%, EG 14%, YE 0%) and timezone — changes the VAT rate source for future documents. Use only on explicit user request.',
  'settings.list_themes': 'List built-in and custom UI themes with the active theme highlighted. Read before update/activate/delete.',
  'settings.generate_theme': 'Generate a complete coordinated UI theme from a base color or preset (ocean/desert/forest/royal/sunset/rose), mode (light/dark) and font — saves and activates it on this device.',
  'settings.create_theme': 'Create a custom UI theme from a full palette (missing colors derived from primary). Device-local theme store.',
  'settings.update_theme': 'Update a custom theme (name, colors, mode, font). Built-in themes are protected — generate a variant instead.',
  'settings.activate_theme': 'Activate a built-in or custom theme immediately across the UI.',
  'settings.delete_theme': 'Delete a custom theme (built-ins protected); if active, system falls back to a matching built-in theme.',

  // Tax & JEV & memory & analytics & batches
  'tax.list_periods': 'List company tax periods newest first with status (open, closed, filed). Use to get real period IDs before closing/filing.',
  'tax.open_period': 'Open a new tax period so draft/return preparation has an open target period. Closed/filed periods cannot be posted into.',
  'tax.close_period': 'Close an open tax period — after closing, postings dated inside it are rejected. Close only after reviewing the VAT return.',
  'tax.file_period': 'Mark a CLOSED tax period as filed and post its VAT settlement entry (output vs input offset VATSET), leaving net balance payable/recoverable.',
  'tax.vat_return': 'Compute VAT return for a tax period from POSTED journal legs (source of truth): output VAT minus input VAT = net VAT payable (or credit).',
  'ai.remember_fact': 'Save a verified durable fact about the company (owner name, approved policy, permanent discount rule…) for future sessions. Never save passwords/API keys.',
  'ai.recall_facts': 'Recall saved durable facts about the company (with fact IDs) ranked by relevance. Use when user asks "what do you remember?" or before forgetting.',
  'ai.forget_fact': 'Delete a saved fact permanently by its ID from ai.recall_facts or unique partial text. Refuses ambiguous multi-match — ask user which one.',
  'ai.batch_status': 'Get real batch progress (done/failed/skipped/remaining plus first errors) or overall session task summary across batches.',
  'ai.clear_queue': 'Cancel ALL active batches (queued/running/paused) and close partial failed ones — destructive reset of pending queue. Use only on explicit user request to cancel/stop queue.',
  'ai.enqueue_batch': 'Queue multiple write operations into ONE batch under ONE user approval (use for >2 writes, max ≤40 items per call — use draft protocol for larger lists). Supports dependencies via after/refs. Requires expectedCount when user stated an item total.',
  'ai.preview_batch': 'Dry-run a proposed batch or staged draft without executing: validates args normalization, RBAC, duplicates and dependency graph, returning a numbered plan and ready/fix-first verdict.',
  'ai.plan_batch': 'Step 1 of long-list batch protocol: open an empty batch DRAFT on the server (use for >40 write items; never open an empty draft you do not intend to fill).',
  'ai.append_batch': 'Step 2 of long-list protocol: append ≤40 items at a time to an existing batch draft by batchId. Never creates a new batch. Items format: {"tool": "...", "args": {...}, "after": ...}.',
  'ai.commit_batch': 'Step 3 (final) of long-list protocol: commit a fully appended batch draft into ONE execution plan under ONE human confirmation card. Verify expectedCount/completeness first.',
  'ai.resume_batch': 'Resume a paused, interrupted or partially failed batch under its original approval — re-queues failed/remaining items and continues without duplicating completed ones.',
  'ai.classify_document': 'Classify an incoming document (attachment/image/extracted text) before booking: compare extracted issuer name, tax ID and phone against company profile to decide ours (sales/expense side) vs external, avoiding wrong-direction invoices.',
  'analytics.list_views': 'Discover available analytics database views (sales, purchases, accounting, inventory, HR…) with descriptions and domain scope. First step of ad-hoc analytics discovery.',
  'analytics.describe_view': 'Inspect columns of an analytics view (name, type, role: dimension/measure/date) before querying. Never invent column names — describe unfamiliar views first.',
  'analytics.query': 'Run a constrained analytics query on a view: select columns OR groupBy + measures (sum/avg/count/min/max), filters, fromDate/toDate and limit. Returns rows plus full-set totals.',
  'analytics.compare': 'Run the same analytics query over two equal-length periods (current period and previous window computed automatically) and return per-group merged rows with both values and % change.',
  'analytics.multi_query': 'Run up to 6 analytics queries in parallel in ONE call and return named sections — ideal for complex multi-part reports instead of many serial round trips.',
  'analytics.run_saved_query': 'Run an analytics query saved from the UI by id or name (owned by user or shared with company). Returns the same result shape as analytics.query.',
  'jev.score_lead': 'Score a CRM lead via JEV on need, budget, authority and timing with calibrated weights. Advisory ranking aid.',
  'jev.score_stock': 'Score a stock item via JEV on turnover, scarcity and demand to prioritize reorder decisions. Advisory aid.',
  'jev.rank_customers_churn': 'Rank customers by churn risk using transparent deterministic features from real invoice history (days since last sales invoice, invoice count, balance).',
};

/** Field-level English parameter descriptions (used when existing description is Arabic or missing). */
const COMMON_PARAM_EN: Record<string, string> = {
  id: 'Record UUID (use resolved id, not a guess).',
  customerId: 'Customer ID (UUID). Partial name/code also accepted and resolved automatically when unambiguous.',
  customerName: 'Customer name (alternative to customerId; resolved to a unique match).',
  supplierId: 'Supplier ID (UUID). Partial name/code also accepted and resolved automatically when unambiguous.',
  supplierName: 'Supplier name (alternative to supplierId).',
  productId: 'Product ID (UUID). Partial name, code or SKU also accepted and resolved automatically when unambiguous.',
  productName: 'Product name/fragment (alternative to productId on lines).',
  accountId: 'Account ID (UUID). Account code or exact/partial account name also accepted.',
  accountName: 'Account name (alternative to accountId, resolved against chart of accounts).',
  accountCode: 'Account code (e.g. "52301").',
  expenseAccountId: 'Leaf expense account ID (resolved from description/default when omitted).',
  parentId: 'Parent record/account/category UUID (omit or null for root).',
  warehouseId: 'Warehouse ID (from resolution or search.warehouses).',
  fromWarehouseId: 'Source warehouse ID.',
  toWarehouseId: 'Destination warehouse ID (must differ from source).',
  sourceWarehouseId: 'Source warehouse ID.',
  targetWarehouseId: 'Destination warehouse ID.',
  cashBoxId: 'Cash box ID (from resolution or search.cash_boxes). Required for cash vouchers.',
  employeeId: 'Employee ID (from resolution or search.employees).',
  partyType: 'Party kind: customer, supplier or employee (with partyId).',
  partyId: 'Party UUID matching partyType (from search.customers/suppliers/employees).',
  departmentId: 'Department ID (from search.departments or ai.resolve_entities).',
  shiftId: 'Open POS shift ID from pos.get_active_shift (never invent).',
  invoiceId: 'Invoice UUID (or exact invoice number where supported by tool).',
  quotationId: 'Quotation UUID (from resolution or search.quotations).',
  orderId: 'Purchase order UUID (from resolution or search.purchase_orders).',
  returnId: 'Return document UUID (from search.sales_returns / search.purchase_returns).',
  voucherId: 'Voucher UUID (from search.receipt_vouchers / search.payment_vouchers).',
  transactionId: 'Journal entry / transaction UUID.',
  bomId: 'BOM UUID (from resolution or search.boms).',
  workOrderId: 'Work order UUID (from resolution or search.work_orders).',
  leadId: 'Lead UUID (from resolution or search.leads).',
  opportunityId: 'Opportunity UUID (from resolution or search.opportunities).',
  taskId: 'Task UUID (from resolution or search.tasks).',
  activityId: 'Activity UUID (from search.activities).',
  branchId: 'Branch UUID (from search.branches).',
  unitId: 'Product unit row UUID from search.product_units (do NOT pass together with unitName on the same line).',
  unitName: 'Unit name text such as "carton" or "piece" (alternative to unitId — never pass both).',
  costCenterId: 'Cost center UUID (from search.cost_centers).',
  currencyId: 'Currency UUID from search.currencies.',
  categoryId: 'Product category UUID from search.categories.',
  productTypeId: 'Product type UUID from search.product_types.',
  assetId: 'Fixed asset UUID (from search.fixed_assets or accounting.list_fixed_assets).',
  date: 'Document date in local YYYY-MM-DD (defaults to today when omitted).',
  fromDate: 'Start date inclusive, YYYY-MM-DD.',
  toDate: 'End date inclusive, YYYY-MM-DD.',
  asOfDate: 'Balance sheet / trial balance cutoff date, YYYY-MM-DD.',
  dueDate: 'Due date YYYY-MM-DD (optional for credit terms).',
  startDate: 'Start date YYYY-MM-DD (inclusive).',
  endDate: 'End date YYYY-MM-DD (inclusive).',
  hireDate: 'Employee hire date YYYY-MM-DD.',
  expiryDate: 'Expiry or validity date YYYY-MM-DD.',
  openingDate: 'Opening balance date YYYY-MM-DD (defaults to entry date/today).',
  openingBalance: 'Opening balance amount (posted automatically via opening-balance account).',
  quantity: 'Quantity expressed in the chosen unit (or product default unit when unitId/unitName omitted).',
  unitPrice: 'Unit price stated by the user ONLY — omit when user gave no price so server fills last party price / item card price.',
  salePrice: 'Default selling price for the unit/product card.',
  costPrice: 'Default cost/purchase price for the product card.',
  amount: 'Monetary amount of the payment, receipt or transaction (positive number).',
  amountApplied: 'Portion of the payment allocated to linked invoices (must not exceed outstanding balance).',
  discountPercent: 'Header discount percentage (0–100). Takes precedence over discountAmount if both passed.',
  discountAmount: 'Fixed header discount amount (alternative to discountPercent).',
  creditLimit: 'Customer credit limit amount (optional).',
  paymentType: 'Payment terms: "cash" (immediate — requires cashBoxId) or "credit" (on account AR/AP).',
  paymentMethod: 'Payment instrument/method (e.g. "cash", "bank", "check" per tool enum).',
  status: 'Status filter or target status (use only values declared in enum).',
  limit: 'Maximum number of rows/results to return.',
  page: 'Page number (1-based).',
  pageSize: 'Rows per page.',
  query: 'Short search text: entity name fragment, code, phone, or capability keyword.',
  notes: 'Free-text notes for the document.',
  description: 'Clear description / narration of the operation (helps auto-match accounts or boxes on expense vouchers).',
  reference: 'External paper reference number (optional).',
  name: 'Display name of the entity (use exact user-chosen name when creating new records).',
  nameAr: 'Arabic display name.',
  nameEn: 'English display name.',
  fullName: 'Full legal/personal name of the employee or person.',
  code: 'Code / identifier (chart code, warehouse code, branch code…).',
  sku: 'Stock keeping unit code.',
  barcode: 'Barcode string.',
  phone: 'Phone number.',
  email: 'Email address.',
  address: 'Street/address text.',
  taxNumber: 'Tax / VAT registration number.',
  year: 'Calendar/fiscal year (4-digit integer, e.g. 2026).',
  month: 'Month number 1–12.',
  previewOnly: 'true = safe read-only preview without posting; false = real irreversible posting (only after explicit user consent).',
  reason: 'Clear explanation reason for reversal/deletion (minimum length enforced by tool).',
  entities: 'Array of { text, kind } short entity fragments to resolve (max 24 per call).',
  text: 'Clean entity fragment/name/code to resolve (not a full command sentence).',
  kind: 'Entity kind (e.g. customer, supplier, product, account, warehouse, employee).',
  key: 'Page key from app.list_pages (for app.navigate) or record key.',
  pageKey: 'Page key from app.list_pages.',
  factor: 'Conversion factor: number of base units per 1 of this unit (e.g. 12 pieces per carton). Ask user if unknown — never guess.',
  lines: 'Invoice/order document lines. Include productId (or product name via productId field resolution), quantity, optional unitPrice, optional unitId XOR unitName.',
  entries: 'Journal legs with accountId (or accountName/accountCode) and debit/credit amounts; total debit must equal total credit.',
  items: 'Array of items (batch items {tool, args, after?} or product lines per tool schema). Keep each call ≤40 items.',
  tool: 'Exact registered tool name for this batch item (write tools only).',
  args: 'Arguments object for the batch item\'s tool.',
  batchId: 'Batch UUID returned by ai.enqueue_batch / ai.plan_batch or ai.batch_status.',
  expectedCount: 'Declared total number of items requested by the user (completeness check — do not understate).',
  after: 'Sequence/dependency link to an earlier batch item this item depends on (backwards-only).',
  title: 'Short descriptive batch title.',
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasArabic(s: unknown): boolean {
  return typeof s === 'string' && /[\u0600-\u06FF]/.test(s);
}

function humanizeField(field: string): string {
  return field
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim()
    .toLowerCase();
}

/** Produce English parameter schema descriptions (preserving types, enums, bounds). */
function localizeSchemaNode(node: unknown, fieldName: string, depth: number): Record<string, unknown> | null {
  if (!isRecord(node)) return isRecord(node) ? node : null;
  const out: Record<string, unknown> = { ...node };
  const existing = typeof node.description === 'string' ? node.description.trim() : '';
  const known = COMMON_PARAM_EN[fieldName];
  if (typeof node.descriptionEn === 'string') {
    out.description = node.descriptionEn;
  } else if (existing && !hasArabic(existing)) {
    out.description = existing;
  } else if (known) {
    out.description = known;
  } else if (fieldName && !hasArabic(fieldName)) {
    // Only attach fallback descriptions to named ASCII parameter fields —
    // never leak Arabic schema property keys into "Value for <key>" strings.
    const label = humanizeField(fieldName);
    const enumVals = Array.isArray(node.enum) ? node.enum.slice(0, 10).map((v) => String(v)).join(', ') : '';
    let hint = `Value for ${label}`;
    if (node.type === 'number' || node.type === 'integer') hint = `Numeric ${label}`;
    else if (node.type === 'boolean') hint = `Boolean flag: ${label}`;
    else if (node.type === 'array') hint = `Array of ${label} items`;
    else if (node.type === 'object') hint = `${label} object`;
    out.description = enumVals ? `${hint} (allowed: ${enumVals})` : hint;
  } else {
    delete out.description;
  }
  delete out.descriptionEn;

  if (depth < 4) {
    if (isRecord(out.properties)) {
      const nextProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(out.properties)) {
        nextProps[k] = localizeSchemaNode(v, k, depth + 1) ?? v;
      }
      out.properties = nextProps;
    }
    if (isRecord(out.items)) {
      out.items = localizeSchemaNode(out.items, fieldName, depth + 1) ?? out.items;
    }
  }
  return out;
}

/** Fallback English description builder for custom/unlisted tools. */
function fallbackToolDescription(tool: ToolDefinition): string {
  if (tool.descriptionEn && !hasArabic(tool.descriptionEn)) return tool.descriptionEn;
  const nameDesc = tool.descriptionAr || tool.descriptionEn || '';
  if (nameDesc && !hasArabic(nameDesc)) return nameDesc;
  // Generate concise readable English from dotted tool name (verb_object → action summary).
  const [ns, verbPart] = tool.name.includes('.') ? tool.name.split(/\.(.+)/) : ['tool', tool.name];
  const words = verbPart.replace(/_/g, ' ');
  const nsLabel = ns.replace(/_/g, ' ');
  const kindTag = tool.dangerLevel === 'read' ? 'Read-only' : tool.dangerLevel === 'post' ? 'Posting write (confirmation required)' : 'Write (confirmation card required)';
  return `${kindTag} in ${nsLabel}: ${words}. Pass arguments matching the declared JSON schema.`;
}

/** Convert a ToolDefinition into its canonical English OpenAI-compatible wire format. */
export function toLlmToolDefinition(tool: ToolDefinition): LlmTool {
  const params = isRecord(tool.parameters) ? { ...tool.parameters } : { type: 'object', properties: {} };
  const localized = localizeSchemaNode(params, '', 0) ?? params;
  if (localized && typeof localized === 'object' && (localized as { type?: unknown }).type === 'object') {
    // Closed top-level schema (steers models away from typo keys; executor stays lenient on aliases).
    (localized as Record<string, unknown>).additionalProperties = false;
  }
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: (tool.descriptionEn && !hasArabic(tool.descriptionEn)) ? tool.descriptionEn : (EN_TOOL_DESCRIPTIONS[tool.name] ?? fallbackToolDescription(tool)),
      parameters: localized as Record<string, unknown>,
    },
  };
}
