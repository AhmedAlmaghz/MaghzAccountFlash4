import { escapeHtml } from '@/core/utils/html';
import { formatDateValue, getCompanyDecimalPlaces } from '@/core/utils/locale';
import { printHtmlDocument } from '@/core/reports/pdf/reportPdfExporter';

export interface PrintLine {
  description: string;
  productCode?: string;
  productName?: string;
  barcode?: string;
  sku?: string;
  unit?: string;
  quantity?: number;
  unitPrice?: number;
  discount?: number;
  total: number;
}

export interface StatementLine {
  date: string;
  docNumber: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

export interface PrintDocumentData {
  type: 'sales-invoice' | 'purchase-invoice' | 'purchase-order' | 'purchase-return' | 'sales-return' | 'quotation' | 'receipt-voucher' | 'payment-voucher' | 'journal-entry' | 'ledger' | 'statement';
  docNumber: string;
  date: string;
  dueDate?: string;
  cashBoxName?: string;
  partyName: string;
  partyLabel: string;
  partyTaxNumber?: string;
  partyAddress?: string;
  lines: PrintLine[];
  statementLines?: StatementLine[];
  subtotal: number;
  discountAmount?: number;
  vatAmount: number;
  totalAmount: number;
  notes?: string;
  companyName?: string;
  companyTaxNumber?: string;
  companyVatNumber?: string;
  companyAddress?: string;
  companyPhone?: string;
  companyEmail?: string;
  companyLogoUrl?: string;
  vatRate?: number;
  /** Pre-translated status ribbon (e.g. مدفوعة / مرحّل / مسودة). */
  statusBadge?: string;
  statusTone?: 'success' | 'warning' | 'muted';
  /** Paper reference number entered alongside the printed document. */
  reference?: string;
  currency?: string;
  paymentType?: string;
  paymentMethod?: string;
  checkNumber?: string;
  checkDate?: string;
  createdBy?: string;
  approvedBy?: string;
}

export type PrintT = (key: string, params?: Record<string, string | number>) => string;

const typeTitleKeys: Record<string, string> = {
  'sales-invoice': 'print.docSalesInvoice',
  'purchase-invoice': 'print.docPurchaseInvoice',
  'purchase-order': 'print.docPurchaseOrder',
  'purchase-return': 'print.docPurchaseReturn',
  'sales-return': 'print.docSalesReturn',
  'quotation': 'print.docQuotation',
  'receipt-voucher': 'print.docReceiptVoucher',
  'payment-voucher': 'print.docPaymentVoucher',
  'journal-entry': 'print.docJournalEntry',
  'ledger': 'print.docLedger',
  'statement': 'print.docStatement',
};

const typeTitleFallbacks: Record<string, string> = {
  'sales-invoice': 'فاتورة ضريبية',
  'purchase-invoice': 'فاتورة مشتريات',
  'purchase-order': 'أمر شراء',
  'purchase-return': 'مردود مشتريات',
  'sales-return': 'مردود مبيعات',
  'quotation': 'عرض سعر',
  'receipt-voucher': 'سند قبض',
  'payment-voucher': 'سند صرف',
  'journal-entry': 'قيد يومية',
  'ledger': 'كشف حساب',
  'statement': 'كشف حساب',
};

const typeColors: Record<string, string> = {
  'sales-invoice': '#1e40af',
  'purchase-invoice': '#0f766e',
  'purchase-order': '#7c3aed',
  'purchase-return': '#be185d',
  'sales-return': '#be185d',
  'quotation': '#f59e0b',
  'receipt-voucher': '#047857',
  'payment-voucher': '#b45309',
  'journal-entry': '#6b7280',
  'ledger': '#6b7280',
  'statement': '#0f766e',
};

const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

function toArabicDigits(num: number): string {
  return num.toString().replace(/\d/g, d => ARABIC_DIGITS[parseInt(d)]);
}

function formatCurrency(amount: number, currency = 'YER'): string {
  const symbol = currency === 'YER' ? 'ر.ي' : currency;
  const dp = getCompanyDecimalPlaces();
  return `${new Intl.NumberFormat('ar-YE', { minimumFractionDigits: dp, maximumFractionDigits: dp }).format(amount)} ${symbol}`;
}

function escapeLineBreaks(value: string): string {
  return escapeHtml(value).replaceAll('\n', '<br />');
}

export function generateHtml(data: PrintDocumentData, t?: PrintT): string {
  // Document labels follow the UI language when the caller passes its t();
  // without it every label falls back to the Arabic original (unchanged output).
  // {default} removed: keys must exist in i18n (ar/en); fallback only when no t passed.
  const T = (key: string, fallback: string): string =>
    t ? t(key) : fallback;
  const color = typeColors[data.type];
  const title = T(typeTitleKeys[data.type] || 'print.docStatement', typeTitleFallbacks[data.type] || data.type);
  const isInvoice = data.type === 'sales-invoice' || data.type === 'purchase-invoice' || data.type === 'purchase-order' || data.type === 'purchase-return' || data.type === 'sales-return' || data.type === 'quotation';
  const isVoucher = data.type === 'receipt-voucher' || data.type === 'payment-voucher';
  const isStatement = data.type === 'statement';

  const linesHtml = isStatement && data.statementLines
    ? data.statementLines.map((sl, i) => `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;color:#6b7280">${toArabicDigits(i + 1)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px">${formatDateValue(sl.date)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px">${escapeHtml(sl.docNumber)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:12px">${escapeHtml(sl.description)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;direction:ltr;color:#059669">${sl.debit > 0 ? new Intl.NumberFormat('ar-YE').format(sl.debit) : '-'}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;direction:ltr;color:#dc2626">${sl.credit > 0 ? new Intl.NumberFormat('ar-YE').format(sl.credit) : '-'}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:13px;font-weight:700;direction:ltr">${new Intl.NumberFormat('ar-YE').format(sl.balance)}</td>
    </tr>
    `).join('')
    : data.lines.map((line, i) => {
    const meta = [line.productCode, line.barcode, line.sku, line.unit].filter(Boolean).join(' • ');
    const descBlock = meta
      ? `<div style="font-size:10px;color:#6b7280;margin-top:2px">${escapeLineBreaks(meta)}</div>`
      : '';
    return `
    <tr>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;color:#6b7280">${toArabicDigits(i + 1)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;font-size:13px">
        <div style="font-weight:600">${escapeLineBreaks(line.description)}</div>
        ${descBlock}
      </td>
      ${isInvoice ? `
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px">${line.unit || '-'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px">${line.quantity != null ? toArabicDigits(line.quantity) : '-'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;direction:ltr">${line.unitPrice != null ? new Intl.NumberFormat('ar-YE').format(line.unitPrice) : '-'}</td>
        ${line.discount != null && line.discount > 0 ? `<td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:12px;direction:ltr;color:#dc2626">${new Intl.NumberFormat('ar-YE').format(line.discount)}</td>` : ''}
      ` : ''}
      <td style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:center;font-size:13px;font-weight:700;direction:ltr">${new Intl.NumberFormat('ar-YE').format(line.total)}</td>
    </tr>
  `;
  }).join('');

  const colCount = isStatement ? 7 : isInvoice ? (data.lines.some(l => l.discount != null && l.discount > 0) ? 7 : 6) : 2;

  const closingBalance = isStatement && data.statementLines && data.statementLines.length > 0
    ? data.statementLines[data.statementLines.length - 1].balance
    : null;

  const totalsHtml = isInvoice ? `
    <div style="width:52%;margin-right:auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.06)">
      <div style="background:linear-gradient(135deg, ${color} 0%, ${color}dd 100%);color:white;padding:10px 14px;display:flex;justify-content:space-between;align-items:center">
        <span style="font-weight:700;font-size:13px;letter-spacing:0.5px">${T('print.invoiceSummary', 'ملخص الفاتورة')}</span>
        <span style="font-size:11px;opacity:0.9;background:rgba(255,255,255,0.15);padding:3px 8px;border-radius:20px">${data.lines.length} ${T('print.itemsUnit', 'صنف')}</span>
      </div>
      <div style="padding:12px 14px">
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px dashed #e5e7eb;font-size:13px">
          <span style="color:#6b7280;display:flex;align-items:center;gap:6px"><span style="width:8px;height:8px;background:#e5e7eb;border-radius:50%;display:inline-block"></span> ${T('print.subtotal', 'المجموع الفرعي')}</span>
          <span style="font-weight:600;direction:ltr">${formatCurrency(data.subtotal, data.currency)}</span>
        </div>
        ${data.discountAmount != null && data.discountAmount > 0 ? `
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px dashed #e5e7eb;font-size:13px;background:#fef3c7;margin:0 -14px;padding-left:14px;padding-right:14px">
          <span style="color:#92400e;display:flex;align-items:center;gap:6px">${T('print.discount', '٪ الخصم')} <span style="font-size:11px;background:#f59e0b;color:white;padding:1px 6px;border-radius:10px">${((data.discountAmount / (data.subtotal || 1)) * 100).toFixed(1)}%</span></span>
          <span style="font-weight:700;direction:ltr;color:#b45309">-${formatCurrency(data.discountAmount, data.currency)}</span>
        </div>
        ` : ''}
        <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px dashed #e5e7eb;font-size:13px">
          <span style="color:#6b7280;display:flex;align-items:center;gap:6px"><span style="width:8px;height:8px;background:#10b981;border-radius:50%;display:inline-block"></span> ${T('print.vat', 'ضريبة القيمة المضافة')} <span style="font-size:11px;background:#ecfdf5;color:#047857;padding:1px 6px;border-radius:10px">${data.vatRate ?? 15}%</span></span>
          <span style="font-weight:600;direction:ltr;color:#047857">${formatCurrency(data.vatAmount, data.currency)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;margin:8px -14px -12px;background:${color};color:white;border-radius:0 0 10px 10px">
          <span style="font-weight:800;font-size:14px;letter-spacing:0.3px">${T('print.grandTotal', 'الإجمالي النهائي')}</span>
          <span style="font-weight:800;font-size:16px;direction:ltr;letter-spacing:0.5px">${formatCurrency(data.totalAmount, data.currency)}</span>
        </div>
      </div>
    </div>
  ` : isVoucher ? '' : `
    <div style="margin-top:20px;background:linear-gradient(135deg, ${color} 0%, ${color}dd 100%);border-radius:10px;padding:16px;color:white;display:flex;justify-content:space-between;align-items:center;box-shadow:0 4px 6px rgba(0,0,0,0.1)">
      <span style="font-size:13px;font-weight:600;opacity:0.9">${T('print.totalAmount', 'المبلغ الإجمالي')}</span>
      <span style="font-size:18px;font-weight:800;direction:ltr;letter-spacing:0.5px">${formatCurrency(data.totalAmount, data.currency)}</span>
    </div>
  `;

  const paymentInfoHtml = !isStatement && (data.cashBoxName || data.paymentMethod) ? `
    <div style="margin-top:16px">
      <h4 style="font-size:12px;font-weight:700;color:#374151;margin-bottom:8px;padding-bottom:4px;border-bottom:2px solid ${color};display:inline-block">${T('print.paymentInfo', 'معلومات الدفع')}</h4>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:12px;color:#4b5563;margin-top:8px">
        ${data.paymentType ? `<div><span style="color:#6b7280">${T('print.paymentType', 'نوع الدفع:')}</span> ${escapeHtml(data.paymentType)}</div>` : ''}
        ${data.paymentMethod ? `<div><span style="color:#6b7280">${T('print.paymentMethod', 'طريقة الدفع:')}</span> ${escapeHtml(data.paymentMethod)}</div>` : ''}
        ${data.cashBoxName ? `<div><span style="color:#6b7280">${T('print.cashBox', 'الخزنة:')}</span> ${escapeHtml(data.cashBoxName)}</div>` : ''}
        ${data.checkNumber ? `<div><span style="color:#6b7280">${T('print.checkNumber', 'رقم الشيك:')}</span> ${escapeHtml(data.checkNumber)}</div>` : ''}
        ${data.checkDate ? `<div><span style="color:#6b7280">${T('print.checkDate', 'تاريخ الشيك:')}</span> ${escapeHtml(data.checkDate)}</div>` : ''}
      </div>
    </div>
  ` : '';

  return `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(title)} - ${escapeHtml(data.docNumber)}</title>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    @page { margin: 15mm; size: A4; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Cairo', 'Tahoma', sans-serif;
      background: #f3f4f6;
      padding: 20px;
      color: #1f2937;
      font-size: 13px;
      line-height: 1.6;
    }
    .page {
      max-width: 210mm;
      min-height: 297mm;
      margin: 0 auto;
      background: white;
      box-shadow: 0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.08);
      position: relative;
      border-radius: 4px;
      overflow: hidden;
    }
    .page-accent-bar {
      height: 6px;
      background: linear-gradient(90deg, ${color} 0%, ${color}88 55%, ${color} 100%);
      position: relative;
      z-index: 1;
    }
    .page-inner {
      padding: 26px 35px 20px;
    }
    .watermark {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%) rotate(-30deg);
      font-size: 120px;
      font-weight: 900;
      color: rgba(0,0,0,0.03);
      pointer-events: none;
      white-space: nowrap;
      z-index: 0;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      padding-bottom: 20px;
      border-bottom: 3px solid ${color};
      margin-bottom: 20px;
      position: relative;
      z-index: 1;
    }
    .company-section {
      flex: 1;
    }
    .logo-center {
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding-top: 2px;
    }
    .logo-center img {
      width: 84px;
      height: 84px;
      object-fit: contain;
      border: 1px solid #e5e7eb;
      border-radius: 16px;
      padding: 6px;
      background: #fff;
      box-shadow: 0 1px 4px rgba(0,0,0,0.08);
    }
    .logo-center .logo-fallback {
      width: 84px;
      height: 84px;
      border-radius: 16px;
      background: ${color};
      color: #fff;
      font-size: 30px;
      font-weight: 800;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .doc-side {
      min-width: 200px;
      max-width: 250px;
    }
    .doc-side-meta {
      margin-top: 10px;
      background: #f9fafb;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 12px;
    }
    .side-row {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      padding: 3px 0;
    }
    .side-row + .side-row {
      border-top: 1px dashed #e5e7eb;
    }
    .side-label {
      color: #9ca3af;
      font-size: 11px;
      font-weight: 700;
      white-space: nowrap;
    }
    .side-value {
      color: #1f2937;
      font-weight: 700;
      text-align: left;
    }
    .side-value.small {
      font-weight: 400;
      color: #6b7280;
      font-size: 11px;
    }
    .company-name {
      font-size: 24px;
      font-weight: 800;
      color: ${color};
      letter-spacing: -0.5px;
      line-height: 1.3;
    }
    .company-details {
      margin-top: 6px;
      font-size: 11px;
      color: #6b7280;
      line-height: 1.8;
    }
    .company-details span {
      display: block;
    }
    .doc-badge {
      text-align: center;
      min-width: 170px;
      border: 1.5px solid ${color};
      border-radius: 12px;
      padding: 12px 18px 10px;
      background: linear-gradient(180deg, ${color}14 0%, transparent 70%);
    }
    .doc-badge .badge {
      display: inline-block;
      background: ${color};
      color: white;
      padding: 7px 26px;
      font-weight: 800;
      font-size: 16px;
      letter-spacing: 0.5px;
      border-radius: 999px;
      box-shadow: 0 2px 6px rgba(0,0,0,0.18);
    }
    .doc-badge .number {
      margin-top: 8px;
      font-size: 15px;
      font-weight: 800;
      color: #1f2937;
      letter-spacing: 0.5px;
      direction: ltr;
    }
    .meta-section {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-bottom: 20px;
      position: relative;
      z-index: 1;
    }
    .meta-card {
      background: #f9fafb;
      border: 1px solid #e5e7eb;
      border-radius: 6px;
      padding: 12px 14px;
    }
    .meta-card.party {
      grid-column: 1;
    }
    .meta-card.dates {
      grid-column: 2;
    }
    .meta-label {
      font-size: 10px;
      font-weight: 700;
      color: #9ca3af;
      text-transform: uppercase;
      letter-spacing: 1px;
      margin-bottom: 2px;
    }
    .meta-value {
      font-size: 14px;
      font-weight: 600;
      color: #1f2937;
    }
    .meta-value.small {
      font-size: 12px;
      font-weight: 400;
      color: #6b7280;
    }
    .amount-words {
      background: #fffbeb;
      border: 1px solid #fde68a;
      border-radius: 6px;
      padding: 10px 14px;
      margin-bottom: 16px;
      font-size: 13px;
      color: #92400e;
      position: relative;
      z-index: 1;
    }
    .amount-words .label {
      font-weight: 700;
      font-size: 11px;
      color: #b45309;
    }
    .amount-words .text {
      font-weight: 600;
      font-size: 14px;
    }
    table.items {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      margin-bottom: 16px;
      position: relative;
      z-index: 1;
    }
    table.items thead th {
      background: linear-gradient(180deg, ${color} 0%, ${color}dd 100%);
      color: white;
      padding: 11px 12px;
      font-weight: 800;
      font-size: 12px;
      text-align: center;
      border: none;
      letter-spacing: 0.3px;
      white-space: nowrap;
    }
    table.items tbody td {
      padding: 10px 12px;
      font-variant-numeric: tabular-nums;
    }
    table.items thead th:first-child {
      border-radius: 0 6px 0 0;
    }
    table.items thead th:last-child {
      border-radius: 6px 0 0 0;
    }
    table.items tbody tr:nth-child(even) {
      background: #f9fafb;
    }
    table.items tbody tr:hover {
      background: #f3f4f6;
    }
    .notes-section {
      margin-top: 12px;
      font-size: 12px;
      color: #6b7280;
      background: #f9fafb;
      padding: 10px 14px;
      border-radius: 6px;
      border-right: 3px solid ${color};
      position: relative;
      z-index: 1;
    }
    .notes-section strong {
      color: #374151;
    }
    .signatures {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 20px;
      margin-top: 36px;
      padding-top: 20px;
      border-top: 1px solid #e5e7eb;
      position: relative;
      z-index: 1;
    }
    .sig-item {
      text-align: center;
    }
    .sig-line {
      border-top: 1.5px solid #9ca3af;
      margin-top: 44px;
      padding-top: 8px;
      font-size: 11px;
      font-weight: 700;
      color: #6b7280;
    }
    .footer {
      margin-top: 24px;
      padding-top: 12px;
      border-top: 1px solid #e5e7eb;
      font-size: 10px;
      color: #9ca3af;
      text-align: center;
      position: relative;
      z-index: 1;
    }
    .footer .divider {
      margin: 0 8px;
      color: #d1d5db;
    }
    .print-btn {
      text-align: center;
      margin-top: 24px;
      position: relative;
      z-index: 1;
    }
    .print-btn button {
      padding: 12px 40px;
      background: ${color};
      color: white;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      font-family: 'Cairo', sans-serif;
      font-size: 14px;
      font-weight: 700;
      transition: all 0.2s;
      box-shadow: 0 2px 4px rgba(0,0,0,0.15);
    }
    .print-btn button:hover {
      opacity: 0.9;
      transform: translateY(-1px);
      box-shadow: 0 4px 8px rgba(0,0,0,0.2);
    }
    .qr-section {
      position: absolute;
      bottom: 20px;
      left: 30px;
      width: 60px;
      height: 60px;
      border: 1px solid #e5e7eb;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 8px;
      color: #9ca3af;
    }
    /* force colors/backgrounds + A4; hide app chrome + non-printable; keep blocks intact */
    * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    @media print {
      body { background: white; padding: 0; }
      .page { box-shadow: none; max-width: 100%; border-radius: 0; }
      .page-accent-bar { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      table.items thead th { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      table.items tbody tr { break-inside: avoid; }
      /* hide app chrome / non-printable controls */
      .print-btn, .no-print, button, nav, aside, header.print-hide, [data-print-hide] { display: none !important; }
      .page-inner { padding: 12mm 15mm; }
      .no-break, .totals-section, .signatures, .meta-card { break-inside: avoid; }
      @page { size: A4; margin: 10mm; }
    }
    @media screen and (max-width: 768px) {
      body { padding: 8px; }
      .page-inner { padding: 16px; }
      .header { flex-direction: column; gap: 12px; }
      .logo-center { order: -1; }
      .doc-side { max-width: 100%; }
      .doc-badge { text-align: right; }
      .meta-section { grid-template-columns: 1fr; }
      .meta-card.party, .meta-card.dates { grid-column: 1; }
      .signatures { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="page">
    <div class="page-accent-bar"></div>
    <div class="watermark">${escapeHtml(data.companyName || '')}</div>
    <div class="page-inner">
      <div class="header">
        <div class="company-section">
          <div class="company-name">${escapeHtml(data.companyName || T('print.companyFallback', 'الشركة'))}</div>
          <div class="company-details">
            ${data.companyTaxNumber ? `<span>${T('print.taxNumber', 'الرقم الضريبي:')} ${escapeHtml(data.companyTaxNumber)}</span>` : ''}
            ${data.companyVatNumber ? `<span>${T('print.vatNumber', 'رقم ضريبة القيمة المضافة:')} ${escapeHtml(data.companyVatNumber)}</span>` : ''}
            ${data.companyAddress ? `<span>${escapeHtml(data.companyAddress)}</span>` : ''}
            ${data.companyPhone ? `<span>${T('print.phone', 'هاتف:')} ${escapeHtml(data.companyPhone)}</span>` : ''}
            ${data.companyEmail ? `<span>${T('print.email', 'بريد إلكتروني:')} ${escapeHtml(data.companyEmail)}</span>` : ''}
          </div>
        </div>
        <div class="logo-center">
          ${data.companyLogoUrl
            ? `<img src="${data.companyLogoUrl}" alt="logo" />`
            : `<div class="logo-fallback">${escapeHtml((data.companyName || '•').slice(0, 2))}</div>`}
        </div>
        <div class="doc-side">
          <div class="doc-badge">
            <div class="badge">${escapeHtml(title)}</div>
            <div class="number">${T('print.docNumberShort', 'رقم:')} ${escapeHtml(data.docNumber)}</div>
          </div>
          <div class="doc-side-meta">
            <div class="side-row"><span class="side-label">${escapeHtml(data.partyLabel)}</span><span class="side-value">${escapeHtml(data.partyName)}</span></div>
            ${data.partyTaxNumber ? `<div class="side-row"><span class="side-label">${T('print.partyTaxNumber', 'الرقم الضريبي')}</span><span class="side-value small">${escapeHtml(data.partyTaxNumber)}</span></div>` : ''}
            ${data.partyAddress ? `<div class="side-row"><span class="side-value small">${escapeHtml(data.partyAddress)}</span></div>` : ''}
            <div class="side-row"><span class="side-label">${T('print.date', 'التاريخ')}</span><span class="side-value">${formatDateValue(data.date)}</span></div>
            ${data.reference ? `<div class="side-row"><span class="side-label">${T('common.reference', 'المرجع')}</span><span class="side-value small">${escapeHtml(data.reference)}</span></div>` : ''}
            ${data.dueDate ? `<div class="side-row"><span class="side-label">${T('print.dueDate', 'الاستحقاق')}</span><span class="side-value">${formatDateValue(data.dueDate)}</span></div>` : ''}
          </div>
        </div>
      </div>

      ${data.statusBadge ? `
      <div style="margin:0 0 14px;padding:9px 14px;border-radius:10px;font-size:13px;font-weight:800;text-align:center;letter-spacing:0.3px;${data.statusTone === 'success' ? 'background:#ecfdf5;color:#047857;border:1px solid #a7f3d0' : data.statusTone === 'warning' ? 'background:#fffbeb;color:#b45309;border:1px solid #fde68a' : 'background:#f8fafc;color:#475569;border:1px solid #e2e8f0'}">${escapeHtml(data.statusBadge)}</div>
      ` : ''}

      <table class="items">
        <thead>
          <tr>
            ${isStatement ? `
            <th style="width:30px">#</th>
            <th style="width:90px">${T('print.date', 'التاريخ')}</th>
            <th style="width:100px">${T('print.docNumber', 'رقم المستند')}</th>
            <th style="text-align:right;min-width:200px">${T('print.description', 'البيان')}</th>
            <th style="width:100px">${T('print.debit', 'مدين')}</th>
            <th style="width:100px">${T('print.credit', 'دائن')}</th>
            <th style="width:110px">${T('print.balance', 'الرصيد')}</th>
            ` : `
            <th style="width:30px">#</th>
            <th style="text-align:right">${T('print.description', 'البيان')}</th>
            ${isInvoice ? `
            <th style="width:50px">${T('print.unit', 'الوحدة')}</th>
            <th style="width:60px">${T('print.quantity', 'الكمية')}</th>
            <th style="width:80px">${T('print.unitPrice', 'سعر الوحدة')}</th>
            ${data.lines.some(l => l.discount != null && l.discount > 0) ? `<th style="width:70px">${T('print.discountCol', 'الخصم')}</th>` : ''}
            ` : ''}
            <th style="width:90px">${T('print.total', 'الإجمالي')}</th>
            `}
          </tr>
        </thead>
        <tbody>
          ${linesHtml}
          ${data.lines.length === 0 ? `
          <tr>
            <td colspan="${colCount}" style="padding:20px;text-align:center;color:#9ca3af;font-size:13px">${T('print.noLines', 'لا توجد بنود')}</td>
          </tr>
          ` : ''}
        </tbody>
      </table>

      ${totalsHtml}

      ${paymentInfoHtml}

      ${!isStatement && data.notes ? `<div class="notes-section"><strong>${T('print.notes', 'ملاحظات:')}</strong><br>${escapeLineBreaks(data.notes)}</div>` : ''}

      ${isVoucher ? `
      <div style="margin:6px 0 4px;text-align:center;padding:22px 16px;border-radius:14px;background:linear-gradient(135deg, ${color} 0%, ${color}cc 100%);color:white;box-shadow:0 4px 10px rgba(0,0,0,0.15)">
        <div style="font-size:12px;font-weight:600;opacity:0.9;margin-bottom:6px">${T('print.voucherAmount', 'المبلغ')}</div>
        <div style="font-size:30px;font-weight:800;letter-spacing:0.5px;direction:ltr">${formatCurrency(data.totalAmount, data.currency)}</div>
      </div>
      <div class="notes-section" style="background:#f0fdf4;border-right-color:#16a34a">
        <strong>${T('print.voucherStatement', 'بيان السند:')}</strong><br>
        ${escapeHtml(data.notes || data.lines[0]?.description || '')}
      </div>
      ` : ''}

      ${isStatement && closingBalance !== null ? `
      <div class="amount-words" style="background:#f0fdf4;border-color:#86efac">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div>
            <div class="label">${T('print.closingBalance', 'الرصيد الختامي')}</div>
            <div class="text" style="color:#059669">${formatCurrency(closingBalance, data.currency)}</div>
          </div>
          <div style="text-align:left">
            <div class="label">${T('print.totalDebit', 'إجمالي المدين')}</div>
            <div class="text" style="color:#059669">${formatCurrency(data.subtotal, data.currency)}</div>
          </div>
          <div style="text-align:left">
            <div class="label">${T('print.totalCredit', 'إجمالي الدائن')}</div>
            <div class="text" style="color:#dc2626">${formatCurrency(data.vatAmount, data.currency)}</div>
          </div>
        </div>
      </div>
      ` : ''}

      <div class="signatures">
        <div class="sig-item">
          <div class="sig-line">${T('print.recipientSign', 'توقيع المستلم')}</div>
        </div>
        <div class="sig-item">
          <div class="sig-line">${T('print.financeManager', 'المدير المالي')}</div>
        </div>
        <div class="sig-item">
          <div class="sig-line">${T('print.officialStamp', 'الختم الرسمي')}</div>
        </div>
      </div>

      <div class="footer">
        ${T('print.footerGenerated', 'تم إنشاء هذا المستند إلكترونياً بواسطة نظام MaghzAccount')}
        <span class="divider">|</span>
        ${T('print.footerDoc', 'مستند رقم')} ${escapeHtml(data.docNumber)}
        ${data.createdBy ? `<span class="divider">|</span> ${T('print.footerCreatedBy', 'أنشئ بواسطة')} ${escapeHtml(data.createdBy)}` : ''}
        ${data.approvedBy ? `<span class="divider">|</span> ${T('print.footerApprovedBy', 'اعتمد بواسطة')} ${escapeHtml(data.approvedBy)}` : ''}
      </div>
    </div>
  </div>

  <div class="print-btn">
      <button onclick="window.print()">
        ${T('print.printButton', '🖨️ طباعة / حفظ PDF')}
      </button>
  </div>
</body>
</html>
  `;
}

export function printDocument(data: PrintDocumentData, autoPrint = false, t?: PrintT): void {
  // Universal: Electron → printToPDF → blob download (no popups);
  // Web/mobile → native print dialog (no popups). The old window.open path
  // broke on Electron (blocked) and mobile (opens new tab).
  const html = generateHtml(data, t);
  printHtmlDocument(html, `${data.docNumber || 'document'}.pdf`);
  void autoPrint; // auto-print now: Electron exports, web prints the dialog
}
