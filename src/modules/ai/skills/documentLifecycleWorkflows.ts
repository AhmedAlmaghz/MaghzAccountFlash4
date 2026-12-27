import type { Skill } from './types';

/**
 * Skill: Document & Payment Lifecycle Workflows (English canonical reference).
 * Fills the workflow gap across sales/purchases/accounting documents:
 * quote/order → draft → post → settlement/allocations → return/reversal/close.
 */
export const documentLifecycleWorkflowsSkill: Skill = {
  id: 'document-lifecycle-workflows',
  nameAr: 'سير عمل المستندات والتحصيل',
  descriptionAr: 'دورة حياة الفواتير والعروض وأوامر الشراء والسندات: الإنشاء والترحيل والتحصيل والتسوية والمرتجعات والعكس.',
  nameEn: 'Document & Payment Lifecycle Workflows',
  descriptionEn: 'End-to-end lifecycles for invoices, quotes, POs, vouchers, settlements, returns, reversals and cancellation rules.',
  loadingMode: 'trigger',
  triggers: [
    'ترحيل', 'رحّل', 'مردود', 'مرتجع', 'عكس', 'إلغاء', 'الغاء', 'حذف', 'تعديل فاتورة', 'تحصيل', 'سداد',
    'أمر شراء', 'عرض سعر', 'تحويل عرض', 'قبض مبلغ', 'دفع مبلغ',
    'post invoice', 'post journal', 'post voucher', 'sales return', 'purchase return', 'refund',
    'reverse document', 'reversal', 'void', 'cancel invoice', 'convert quotation', 'convert order',
    'partial payment', 'allocate payment', 'pay bill', 'receipt voucher', 'payment voucher',
    'retour', 'avoir', 'remboursement', 'annuler', 'contrepasser', 'comptabiliser', 'devis', 'commande fournisseur',
    'devolución', 'reembolso', 'anular', 'reversión', 'contabilizar', 'presupuesto', 'pedido de compra',
  ],
  tags: ['accounting', 'sales', 'purchases', 'workflow'],
  priority: 78,
  appliesWithTools: (tools) => tools.some((t) => /^(sales|purchases|accounting)\./.test(t.name)),
  content: `## Document & Settlement Workflows

1. Direction & side first (never post a sale to the purchase ledger or vice versa):
   - Sales side tools: sales.* (customerId) | Purchases side tools: purchases.* (supplierId).
   - Bare "فاتورة / invoice / facture / factura": resolved party kind decides — customer match → sales; supplier match → purchases; genuinely undecided → ONE concise question.
   - General non-supplier expense → accounting.create_expense_voucher (or payment voucher expense path), not supplier tools with dummy supplier.

2. Lifecycle state transitions & tool mapping:
   - Quotation: sales.create_quotation (draft offer, no AR/revenue) → when user asks to convert/invoice it, resolve quotation ID via resolution or sales quotation search and use the quotation→invoice conversion tool if attached (discover via app.find_tools "convert quotation" if not visible).
   - Purchase order: purchases.create_purchase_order → convert via purchases.convert_order_to_invoice (real orderId).
   - Create & post in one step: ONLY when user explicitly asked to create AND post now (e.g. "أنشئ ورحّل", "create and post") — then postRequested gate opens and create_and_post wizards or create(status='posted') are allowed; otherwise create draft (never auto-post).
   - Posting an existing draft: post_* tools (sales.post_invoice, purchases.post_invoice, accounting.post_receipt_voucher, accounting.post_payment_voucher, journal posting tools) — require explicit user posting request for that command (postRequested hard gate; resolution of document number via resolveInvoiceId for invoices or search.* for voucher IDs). Partial number or party phrase for an invoice ("post invoice 104") → resolve via search or pass number only when tool supports number resolution; exact invoice number is safest.

3. Settlements, allocations & balances:
   - Receipt from customer → accounting.create_receipt_voucher (customerId + amount); link specific open invoices via invoiceId/allocations supported by schema ONLY after verifying invoice belongs to that customer and amount ≤ outstanding.
   - Payment to supplier → accounting.create_payment_voucher (supplierId + amount) or general expense voucher for non-supplier expenses. Unallocated part sits as payment on account (do not force amountApplied=full amount on a tiny invoice when user paid a larger lump sum on account).
   - Multi-currency vouchers: respect document currency vs payment currency/rate fields per schema — realized FX handled by posting engine when linked properly.

4. Returns, reversals, cancellation & deletion — never mix them up:
   - Return of goods/services against a sale/purchase: sales.create_sales_return / purchases.create_purchase_return (real invoice/customer/supplier and lines or remaining returnable amounts; posting gated on explicit request).
   - Undoing a POSTED financial effect: reversal tool accounting.reverse_document (type + id + reason ≥3 chars) — never soft-delete a posted voucher/invoice to make its JE vanish.
   - Cancelled / soft-deleted documents: supported via delete/cancel tools with mandatory reason where required — confirm target ID and impact; drafts can be edited via update_* tools while posted documents cannot be edited in place (reverse & recreate or proper return).
   - Never create a return or reversal for an invoice that is already fully returned/cancelled — tool will reject; report honestly rather than retrying with tweaked numbers.`,
};
