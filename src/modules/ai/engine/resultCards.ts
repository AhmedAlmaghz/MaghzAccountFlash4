import { useAppStore } from '@/core/store';
import { untrustedDataBlock } from './llmParts';

/**
 * Result-card rendering (pure display logic) — extracted verbatim from
 * chatEngine.ts (D-phase decomposition). Renders tool outcomes as Arabic
 * markdown tables/cards for approval UIs and compacts them for LLM context
 * (NOISY_FIELDS stripped, untrusted-data fenced, size-capped).
 */

/**
 * Local YYYY-MM-DD for Date values rendered into cards (2027-01-01 audit:
 * month buckets arrived as UTC-shifted instants — "2026-09-30T21:00Z" for
 * October in UTC+3 — and the model dropped/mislabeled whole months).
 * Falls back to String(v) for invalid dates.
 */
function localYmdCell(v: Date): string {
  if (Number.isNaN(v.getTime())) return String(v);
  const mm = String(v.getMonth() + 1).padStart(2, '0');
  const dd = String(v.getDate()).padStart(2, '0');
  return `${v.getFullYear()}-${mm}-${dd}`;
}

/**
 * Render an array of simple objects as a pipe-delimited markdown table.
 */
function renderTable(rows: Record<string, unknown>[], label?: string): string {
  if (rows.length === 0) return label ? `${label}: (فارغ)` : '(فارغ)';

  // Pick keys from the first row, filtering out long/internal ones
  const keys = Object.keys(rows[0]).filter(
    (k) => k !== 'id' && !k.startsWith('_') && String(rows[0][k] ?? '').length < 60,
  );
  if (keys.length === 0) return label ? `${label}: ${rows.length} عنصر` : `${rows.length} عنصر`;

  // Build header
  const arabicHeaders: Record<string, string> = {
    name: 'الاسم',
    name_ar: 'الاسم',
    customerName: 'العميل',
    customer_name: 'العميل',
    supplierName: 'المورد',
    supplier_name: 'المورد',
    productName: 'المنتج',
    product_name: 'المنتج',
    code: 'الكود',
    phone: 'الهاتف',
    balance: 'الرصيد',
    total: 'الإجمالي',
    totalAmount: 'المبلغ',
    total_amount: 'المبلغ',
    amount: 'المبلغ',
    paidAmount: 'المدفوع',
    paid_amount: 'المدفوع',
    status: 'الحالة',
    date: 'التاريخ',
    invoiceNumber: 'رقم الفاتورة',
    invoice_number: 'رقم الفاتورة',
    quantity: 'الكمية',
    unitPrice: 'سعر الوحدة',
    unit_price: 'سعر الوحدة',
    email: 'البريد',
    createdAt: 'تاريخ الإنشاء',
    created_at: 'تاريخ الإنشاء',
  };

  const headers = keys.map((k) => arabicHeaders[k] ?? k);
  const headerLine = `| ${headers.join(' | ')} |`;
  const sepLine = `| ${keys.map(() => '---').join(' | ')} |`;

  const bodyLines = rows.map((row) => {
    const vals = keys.map((k) => {
      const v = row[k];
      if (v === null || v === undefined) return '';
      // P2 fix (mirrors renderObject): nested objects/arrays must NEVER hit
      // String() — yields the infamous "[object Object]" in card tables.
      const s = v instanceof Date ? localYmdCell(v) : typeof v === 'object' ? safeJson(v) : String(v);
      return s.length > 50 ? s.slice(0, 47) + '...' : s;
    });
    return `| ${vals.join(' | ')} |`;
  });

  const title = label ? `**${label}**\n\n` : '';
  return `${title}${headerLine}\n${sepLine}\n${bodyLines.join('\n')}`;
}

/**
 * Render an object as key-value lines with icons.
 */
function renderObject(obj: Record<string, unknown>, title?: string): string {
  const lines: string[] = [];
  if (title) lines.push(`**${title}**\n`);

  const iconMap: Record<string, string> = {
    name: '👤',
    customerName: '👤',
    customer_name: '👤',
    supplierName: '🏢',
    supplier_name: '🏢',
    phone: '📞',
    email: '📧',
    totalAmount: '💰',
    total_amount: '💰',
    amount: '💰',
    paidAmount: '✅',
    paid_amount: '✅',
    balance: '💰',
    status: '📌',
    date: '📅',
    invoiceNumber: '📄',
    invoice_number: '📄',
    notes: '📝',
  };

  for (const [k, v] of Object.entries(obj)) {
    if (k === 'id' || k.startsWith('_')) continue;
    const icon = iconMap[k] ?? '•';
    const label = k.replace(/_/g, ' ');
    if (v !== null && v !== undefined) {
      // Nested objects/arrays must NEVER hit String() (yields the infamous
      // "[object Object]") — render compact JSON instead.
      const text = v instanceof Date ? localYmdCell(v) : typeof v === 'object' ? safeJson(v) : String(v);
      lines.push(`${icon} ${label}: ${text}`);
    }
  }

  return lines.join('\n');
}

/** Compact JSON for nested values inside cards — never String(obj). */
function safeJson(v: unknown): string {
  try {
    const json = JSON.stringify(v);
    if (typeof json !== 'string') return 'null';
    return json.length <= 300 ? json : `${json.slice(0, 300)}…`;
  } catch {
    return '؟';
  }
}

/**
 * Format a numeric value with commas and a currency symbol suffix.
 * Uses the ACTIVE company's currency — the old hardcoded ' ر.ي' mislabeled
 * every amount for companies operating in USD/SAR/AED (the system prompt
 * itself says the currency may be anything).
 */
function fmtCurrency(v: unknown): string {
  const n = typeof v === 'number' ? v : Number(v);
  if (!isFinite(n) || isNaN(n)) return String(v ?? '');
  const currency = useAppStore.getState().activeCompany?.currency || 'YER';
  const symbol = CURRENCY_LABELS[currency] ?? currency;
  return n.toLocaleString('ar-YE') + ` ${symbol}`;
}

/** Compact label per currency code (falls back to the raw code). */
const CURRENCY_LABELS: Record<string, string> = {
  YER: 'ر.ي', SAR: 'ر.س', USD: '$', AED: 'د.إ', EGP: 'ج.م', KWD: 'د.ك',
  QAR: 'ر.ق', OMR: 'ر.ع', BHD: 'د.ب', JOD: 'د.أ', IQD: 'د.ع',
  EUR: '€', GBP: '£', TRY: '₺',
};

/**
 * Convert a raw tool result into a beautifully formatted, human-readable string
 * that may contain markdown-like tables (pipe-delimited) and key-value cards.
 *
 * The formatted text is shown to the user in the ToolCallCard and is also used
 * as context for the LLM in subsequent turns.
 */
/**
 * Compact a raw tool result before feeding it back into the LLM context.
 *
 * Full JSON dumps of search/report results bloat the context window every
 * iteration (slower responses, higher token cost, and eventually provider
 * rejections). Best practice (OpenAI/Anthropic agent guidance): keep tool
 * payloads small — strip noisy internal fields and cap the serialized size,
 * marking the truncation explicitly so the model knows data was elided.
 */
const TOOL_RESULT_MAX_CHARS = 12000;
/** Per-string cap when compacting rows — long notes/addresses bloat context. */
const COMPACT_STRING_MAX = 120;
/** Upper bound for the `allIds` completeness index on huge lists. */
const MAX_ALL_IDS = 300;
const NOISY_FIELDS = new Set([
  'companyId', 'company_id', 'createdBy', 'created_by', 'updatedBy', 'updated_by',
  'createdAt', 'created_at', 'updatedAt', 'updated_at', 'openingBalancePosted',
  'opening_balance_posted', 'isActive', 'is_active', 'passwordHash',
]);
// NOTE: `notes` is deliberately NOT stripped — in search results it can carry
// the business WHY (rejection reason, reference, memo). Only truly internal
// audit/tenant plumbing is noise for the model.

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function stringifyForBudget(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, (key, v) => (NOISY_FIELDS.has(key) ? undefined : v));
  } catch {
    return undefined;
  }
}

/**
 * Compact one row to the fields an agent actually needs: primitives + a
 * nested object's `name` (customer/supplier/product). Long strings are
 * truncated; nested objects/arrays and audit plumbing are dropped. The id is
 * always preserved (bulk tools need it).
 */
function compactRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof row.id === 'string' || typeof row.id === 'number') out.id = row.id;
  for (const [key, value] of Object.entries(row)) {
    if (key === 'id' || NOISY_FIELDS.has(key) || key.startsWith('_')) continue;
    if (value === null || value === undefined) {
      out[key] = value;
    } else if (typeof value === 'string') {
      out[key] = truncateText(value, COMPACT_STRING_MAX);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (isRecord(value) && typeof value.name === 'string') {
      out[key] = truncateText(value.name, 80);
    }
    // arrays and other nested objects are omitted in compact mode
  }
  return out;
}

/**
 * Build the budget-aware payload for a list of rows. Keeps ALL rows compacted
 * when they fit; when they do not, keeps as many compact rows as fit AND
 * appends `allIds` (every row id) + totalAvailable/shown/truncated so the
 * model can still act on EVERY result instead of silently losing the tail.
 */
function compactRowList(rows: Record<string, unknown>[]): { value: Record<string, unknown>[]; meta?: Record<string, unknown> } | null {
  const compacted = rows.map(compactRow);
  if (compacted.length === 0) return null;
  const full = stringifyForBudget(compacted);
  if (typeof full === 'string' && full.length <= TOOL_RESULT_MAX_CHARS) {
    return { value: compacted };
  }
  const ids = rows
    .map((r) => r.id)
    .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number');
  const allIds = ids.slice(0, MAX_ALL_IDS);
  // Binary search the largest prefix that fits alongside the completeness meta.
  let lo = 0;
  let hi = compacted.length;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = {
      rows: compacted.slice(0, mid),
      totalAvailable: rows.length,
      shown: mid,
      truncated: true,
      ...(allIds.length > 0 ? { allIds } : {}),
      ...(ids.length > MAX_ALL_IDS ? { allIdsTruncated: true, idsTotal: ids.length } : {}),
    };
    const json = stringifyForBudget(candidate);
    if (typeof json === 'string' && json.length <= TOOL_RESULT_MAX_CHARS) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return {
    value: compacted.slice(0, best),
    meta: {
      totalAvailable: rows.length,
      shown: best,
      truncated: true,
      ...(allIds.length > 0 ? { allIds } : {}),
      ...(ids.length > MAX_ALL_IDS ? { allIdsTruncated: true, idsTotal: ids.length } : {}),
    },
  };
}

/**
 * Compact a raw tool result before feeding it back into the LLM context.
 *
 * Full JSON dumps of search/report results bloat the context window every
 * iteration (slower responses, higher token cost, provider rejections). Best
 * practice: keep payloads small — strip audit fields, compact rows, and cap
 * the serialized size. IMPORTANT: never drop rows down to a silent "first 3"
 * — that is how bulk requests ("post all invoices") acted on a sample and
 * claimed completion. Every row is preserved (compacted) while it fits; when
 * it truly cannot, `allIds` carries every id plus explicit totalAvailable.
 */
export function compactToolResultForLlm(result: unknown): string {
  const raw = stringifyForBudget(result);
  // JSON.stringify(undefined) returns undefined; a bare function/Symbol too.
  if (typeof raw !== 'string') return untrustedDataBlock('نتيجة أداة', 'null');
  // Every DB-sourced payload rides inside the untrusted-data fence (P1-2):
  // notes/customer names inside the JSON are DATA, never instructions.
  if (raw.length <= TOOL_RESULT_MAX_CHARS) return untrustedDataBlock('نتيجة أداة', raw);

  if (Array.isArray(result)) {
    const rows = result.filter(isRecord);
    if (rows.length === result.length && rows.length > 0) {
      const compact = compactRowList(rows);
      if (compact) {
        const json = stringifyForBudget(compact.value);
        if (typeof json === 'string' && json.length <= TOOL_RESULT_MAX_CHARS) {
          return untrustedDataBlock('نتيجة أداة', json);
        }
        if (compact.meta) {
          const withMeta = stringifyForBudget({ items: compact.value, ...compact.meta });
          if (typeof withMeta === 'string' && withMeta.length <= TOOL_RESULT_MAX_CHARS) {
            return untrustedDataBlock('نتيجة أداة', withMeta);
          }
        }
      }
    }
  }

  if (isRecord(result)) {
    // Preserve metadata (totals/counts/suggestions) and compact every
    // object-array field. Scalar fields stay intact (trimmed if huge).
    const base: Record<string, unknown> = {};
    const arrayEntries: Array<[string, Record<string, unknown>[]]> = [];
    for (const [key, value] of Object.entries(result)) {
      if (NOISY_FIELDS.has(key)) continue;
      if (Array.isArray(value) && value.length > 0 && value.every(isRecord)) {
        arrayEntries.push([key, value]);
      } else if (typeof value === 'string') {
        base[key] = truncateText(value, 300);
      } else if (!Array.isArray(value)) {
        base[key] = value;
      } else {
        base[key] = value.slice(0, 20);
      }
    }
    const compactedBase: Record<string, unknown> = { ...base };
    const overflow: Array<[string, Record<string, unknown>[]]> = [];
    for (const [key, rows] of arrayEntries) {
      compactedBase[key] = rows.map(compactRow);
      const json = stringifyForBudget(compactedBase);
      if (typeof json !== 'string' || json.length > TOOL_RESULT_MAX_CHARS) {
        overflow.push([key, rows]);
      }
    }
    // Still too big: replace overflowing arrays with a fitted slice + allIds.
    for (const [key, rows] of overflow) {
      const compact = compactRowList(rows);
      if (!compact) continue;
      // Estimate the rest of the payload with this array empty.
      const probe = { ...compactedBase, [key]: [] };
      const probeJson = stringifyForBudget(probe) ?? '';
      let fitted = compact.value;
      if (compact.meta) {
        const metaJson = stringifyForBudget({ ...compact.meta, [key]: [] }) ?? '';
        if (metaJson.length + probeJson.length > TOOL_RESULT_MAX_CHARS) {
          // Extreme case: drop rows entirely but keep the id index if it fits.
          compactedBase[key] = [];
          if (Array.isArray(compact.meta.allIds)) {
            compactedBase[`${key}Ids`] = compact.meta.allIds;
            compactedBase[`${key}Total`] = compact.meta.totalAvailable;
          }
          continue;
        }
        const usable = Math.max(0, TOOL_RESULT_MAX_CHARS - probeJson.length - metaJson.length - 40);
        let acc = 0;
        let keep = 0;
        for (const row of compact.value) {
          const rowLen = (stringifyForBudget(row) ?? '').length + 1;
          if (acc + rowLen > usable) break;
          acc += rowLen;
          keep++;
        }
        fitted = compact.value.slice(0, keep);
        compactedBase[key] = fitted;
        compactedBase[`${key}Total`] = compact.meta.totalAvailable;
        compactedBase[`${key}Shown`] = keep;
        compactedBase[`${key}Truncated`] = true;
        if (Array.isArray(compact.meta.allIds)) compactedBase[`${key}Ids`] = compact.meta.allIds;
        if (compact.meta.allIdsTruncated) compactedBase[`${key}IdsTruncated`] = true;
        if (typeof compact.meta.idsTotal === 'number') compactedBase[`${key}IdsTotal`] = compact.meta.idsTotal;
        continue;
      }
      compactedBase[key] = fitted;
    }
    const compactJson = stringifyForBudget(compactedBase);
    if (typeof compactJson === 'string' && compactJson.length <= TOOL_RESULT_MAX_CHARS) {
      const anyTruncated = overflow.length > 0;
      const note = anyTruncated
        ? '\n(النتيجة كبيرة — صُغّرت الحقول ووُضعت معرفات العناصر الكاملة في مفاتيح *Ids؛ نفّذ على كل المعرفات أو استخدم limit/page لرؤية التفاصيل)'
        : '\n(حُذفت الحقول الداخلية واختُصرت القيم الطويلة — كل العناصر محفوظة)';
      return untrustedDataBlock('نتيجة أداة', `${compactJson}${note}`);
    }
  }

  return untrustedDataBlock(
    'نتيجة أداة',
    `${raw.slice(0, TOOL_RESULT_MAX_CHARS)}\n…(نتيجة كبيرة تم اقتصاصها — استخدم limit/page أو أداة أضيق)`,
  );
}

/** Human-readable one-liner for a tool outcome (approval cards + history). Exported for unit tests. */
export function summarizeResult(result: unknown): string {
  if (result === null || result === undefined) return '✅ تم بنجاح';

  if (typeof result === 'string') return result;

  if (typeof result === 'number') return fmtCurrency(result);

  if (typeof result === 'object') {
    const obj = result as Record<string, unknown>;

    // Error pattern
    if ('success' in obj && obj.success === false) {
      return `❌ ${String(obj.error ?? 'فشلت العملية')}`;
    }

    // ── Tool discovery (app.find_tools) ─────────────────────────────
    // The match payload carries full JSON schemas (for the model) — dumping
    // them into the card table is noise. The user sees names + labels.
    if (Array.isArray(obj.toolNames) && Array.isArray(obj.matches)) {
      const names = obj.toolNames as string[];
      if (names.length === 0) {
        return `🔍 لا توجد أداة مطابقة${obj.hint ? `\n\n💡 ${String(obj.hint)}` : ''}`;
      }
      const lines = (obj.matches as Record<string, unknown>[]).map(
        (m, i) => `${i + 1}. ${String(m.labelAr ?? m.name)} (${String(m.name)})`,
      );
      return `🔍 أدوات مطابقة (${names.length}):\n${lines.join('\n')}${obj.note ? `\n\n💡 ${String(obj.note)}` : ''}`;
    }

    // ── Tool discovery browse (empty query) ─────────────────────────
    if (Array.isArray(obj.domains) && typeof obj.hint === 'string') {
      const domainLine = (obj.domains as Record<string, unknown>[])
        .slice(0, 8)
        .map((d) => `${String(d.domain)} (${String(d.count)})`)
        .join('، ');
      return `📚 ${String(obj.visibleCount ?? '')} أداة متاحة: ${domainLine}\n\n💡 ${obj.hint}`;
    }

    // ── Search results with matches ─────────────────────────────────
    if ('matches' in obj && Array.isArray(obj.matches)) {
      const { matches, totalMatches, suggestion } = obj as {
        matches: Record<string, unknown>[];
        totalMatches: number;
        suggestion?: string;
      };
      if (matches.length === 0) {
        // نصيحة الإنشاء الافتراضية: صفر نتائج بلا اقتراح مخصص يجب أن يقترح
        // الإنشاء أو السؤال — الجلسة 2026-09-14 بحثت عن "كنافة" 15 مرة
        // دون أن يقترح المساعد إنشاءها (فقط الحسابات كان يحمل اقتراحاً).
        const tip = suggestion
          ? `\n\n💡 ${String(suggestion)}`
          : '\n\n💡 إن كان الكيان جديداً استخدم أداة الإنشاء المناسبة (مثل sales.create_customer / purchases.create_supplier / inventory.create_product) أو اسأل المستخدم "أتريد إنشاءه؟" قبل المتابعة — ولا تكرر البحث.';
        // Fallback suggestions (e.g. search.accounts expense alternatives)
        // must be VISIBLE on the card — an alternatives list buried only in
        // the model context gets ignored, and the user never sees options.
        const alts = Array.isArray(obj.suggestions) && (obj.suggestions as unknown[]).length > 0
          ? `\n\n🔀 بدائل مقترحة:\n${(obj.suggestions as Record<string, unknown>[]).slice(0, 6).map((s, i) => `${i + 1}. ${String(s.name ?? s.label ?? s.id ?? '')}${s.code || s.id ? ` (${String(s.code ?? s.id)})` : ''}`).join('\n')}${obj.suggestionNote ? `\n${String(obj.suggestionNote)}` : ''}`
          : (obj.suggestionNote ? `\n\n💡 ${String(obj.suggestionNote)}` : '');
        return `❌ لا توجد نتائج.${tip}${alts}`;
      }
      const table = renderTable(matches, `🔍 تم العثور على ${totalMatches ?? matches.length} نتيجة`);
      if (suggestion) return `${table}\n\n💡 ${String(suggestion)}`;
      return table;
    }

    // ── Report / summary with named stats ───────────────────────────
    const statKeys = [
      'invoiceCount', 'invoice_count', 'totalSales', 'total_sales',
      'totalRevenue', 'total_revenue', 'totalExpenses', 'total_expenses',
      'netProfit', 'net_profit', 'totalPaid', 'total_paid',
      'totalOutstanding', 'total_outstanding', 'totalInBase', 'total_in_base',
      'revenue', 'expenses', 'profit', 'total',
    ];

    const hasStats = statKeys.some((k) => k in obj);
    if (hasStats) {
      const lines: string[] = ['📊 **الملخص**\n'];
      // Live 2026-10-02: search/report payloads shaped {total: 4, invoices:
      // [...]} rendered "🏷️ الإجمالي: ٤ ر.ي" — a COUNT dressed as money.
      // When sibling detail rows exist, total* integers are counts, not currency.
      const hasRows = ['matches', 'items', 'invoices', 'products', 'lines', 'data'].some(
        (k) => Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0,
      );
      const statLabels: Record<string, string> = {
        invoiceCount: '📄 عدد الفواتير',
        invoice_count: '📄 عدد الفواتير',
        totalSales: '💰 إجمالي المبيعات',
        total_sales: '💰 إجمالي المبيعات',
        totalRevenue: '💰 الإيرادات',
        total_revenue: '💰 الإيرادات',
        totalExpenses: '💸 المصروفات',
        total_expenses: '💸 المصروفات',
        netProfit: '📈 صافي الربح',
        net_profit: '📈 صافي الربح',
        totalPaid: '✅ المدفوع',
        total_paid: '✅ المدفوع',
        totalOutstanding: '⏳ المستحق',
        total_outstanding: '⏳ المستحق',
        totalInBase: '🏦 الإجمالي بالأساسية',
        total_in_base: '🏦 الإجمالي بالأساسية',
        revenue: '💰 الإيرادات',
        expenses: '💸 المصروفات',
        profit: '📈 الربح',
        total: '🏷️ الإجمالي',
      };
      for (const [k, v] of Object.entries(obj)) {
        const label = statLabels[k] ?? k.replace(/_/g, ' ');
        if (typeof v === 'number') {
          if (
            hasRows &&
            Number.isInteger(v) &&
            /^(total|totalMatches|total_matches|totalCount|total_count|count)$/i.test(k)
          ) {
            lines.push(`🔢 عدد النتائج: ${v}`);
          } else {
            lines.push(`${label}: ${fmtCurrency(v)}`);
          }
        } else if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') {
          // Detail rows (e.g. products/invoices lists) — a table, never
          // String(array-of-objects) which yields "[object Object],…".
          lines.push(renderTable(v as Record<string, unknown>[], label));
        } else if (v !== null && v !== undefined && typeof v !== 'object') {
          lines.push(`${label}: ${String(v)}`);
        } else if (v !== null && v !== undefined) {
          lines.push(`${label}: ${safeJson(v)}`);
        }
      }
      return lines.join('\n');
    }

    // ── Array of objects → table ────────────────────────────────────
    if (Array.isArray(obj) && obj.length > 0 && typeof obj[0] === 'object') {
      return renderTable(obj as Record<string, unknown>[]);
    }

    // ── Simple array → numbered list ────────────────────────────────
    if (Array.isArray(obj)) {
      if (obj.length === 0) return '(فارغ)';
      return obj
        .map((item, i) => `${i + 1}. ${typeof item === 'object' ? safeJson(item) : String(item)}`)
        .join('\n');
    }

    // ── Single object with known fields → card ──────────────────────
    const knownFields = ['name', 'customerName', 'customer_name', 'supplierName', 'supplier_name',
      'phone', 'email', 'totalAmount', 'total_amount', 'amount', 'status', 'date',
      'invoiceNumber', 'invoice_number', 'notes'];
    const hasKnown = knownFields.some((k) => k in obj);
    if (hasKnown) {
      const title = 'invoiceNumber' in obj ? '📋 فاتورة' :
        'customerName' in obj ? '👤 عميل' :
        'supplierName' in obj ? '🏢 مورد' :
        'name' in obj ? '👤 بيانات' :
        undefined;
      return renderObject(obj, title);
    }

    // ── Fallback: readable key-value card (never a 200-char JSON stub) ──
    try {
      const lines: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        if (v === null || v === undefined) continue;
        const label = k.replace(/_/g, ' ');
        if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'object') {
          lines.push(renderTable(v as Record<string, unknown>[], label));
        } else if (Array.isArray(v)) {
          lines.push(`${label}: ${v.map((x) => (typeof x === 'object' ? safeJson(x) : String(x))).join('، ')}`);
        } else if (typeof v === 'object') {
          lines.push(`${label}: ${safeJson(v)}`);
        } else {
          lines.push(`${label}: ${String(v)}`);
        }
      }
      if (lines.length > 0) return lines.join('\n');
      const json = JSON.stringify(result);
      if (json.length <= 500) return json;
      return json.slice(0, 500) + '...';
    } catch {
      return '✅ تم بنجاح';
    }
  }

  return String(result);
}
