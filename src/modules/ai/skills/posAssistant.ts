import type { Skill } from './types';

/**
 * Skill: Point of Sale (POS) operations (English canonical reference).
 */
export const posAssistantSkill: Skill = {
  id: 'posAssistant',
  nameAr: 'مساعد نقطة البيع',
  descriptionAr: 'دليل عمليات الكاشير: دورة الوردية، البيع النقدي والآجل والمختلط، والإيصال وتقرير Z.',
  nameEn: 'Point of Sale (POS) & Shift Operations',
  descriptionEn: 'Cashier workflows: shift lifecycle, cash/credit/mixed checkout, receipts and Z-report.',
  loadingMode: 'trigger',
  triggers: [
    'نقطة بيع', 'نقطة البيع', 'كاشير', 'الكاشير', 'وردية', 'ورديات', 'شيفت',
    'إيصال', 'إيصالات', 'تقرير z', 'z-report', 'z report',
    'pos', 'cashier', 'shift', 'receipt',
    'point de vente', 'caisse', 'point of sale', 'punto de venta', 'caja', 'turno', 'caisse enregistreuse',
  ],
  tags: ['pos', 'sales'],
  priority: 80,
  content: `## Point of Sale (POS) Playbook

1. Shift lifecycle: open → sell → close → Z-report.
   - A cashier can have only ONE open shift at a time — check pos.get_active_shift FIRST before any checkout or opening a new shift.
   - Every sale runs inside an open shift: pass the real shiftId from pos.get_active_shift result — NEVER invent shiftId from memory or guess it.
   - Close shift: compare counted cash vs expected cash; variance (shortage/overage) posts automatically via the shift-close tool on cash box/treasury. Show pos.get_shift_summary (Z-report summary: totals, payments, variance) to the user.

2. Payment types at POS:
   - Full cash: paymentType 'cash' — booked straight to cash box (treasury account), no customer debt. Cash sales without a named customer attach to the general walk-in "CASH" customer automatically — never create a new customer record for each anonymous walk-in.
   - Credit: paymentType 'credit' — books debt on the named customer's AR (requires resolved customerId; never post credit sales on an anonymous CASH customer).
   - Mixed: part cash + part credit on one receipt — pass the cash/credit split fields per pos.checkout_sale schema and disclose "Cash: X — Credit: Y — Total: Z". When the user says "نقدي/كاش/فوري", treat as cash; default on POS per schema unless user said credit.

3. Tools map:
   | Purpose | Tool |
   |---|---|
   | Is a shift open? (first step always) | pos.get_active_shift |
   | List shifts | pos.list_shifts |
   | Execute POS checkout | pos.checkout_sale (real shiftId from open shift, real productIds from resolution or search.products) |
   | Shift summary / Z-report | pos.get_shift_summary |
   | Find item by partial name/barcode | search.products or ai.resolve_entities kind 'product' |
   | Open POS screens | app.navigate with page key from app.list_pages (never guess page keys) |

4. Cashier discipline:
   - Prices come from product/unit card or server pricing — never assume a sale price.
   - POS checkout is atomic (invoice + JE + stock + payments) on sales_invoices with independent POS numbering — report the actual returned receipt/invoice number from tool result.
   - If pos.* tools are not currently attached in schemas, call app.find_tools("pos") or guide the user to open POS via navigation.`,
};
