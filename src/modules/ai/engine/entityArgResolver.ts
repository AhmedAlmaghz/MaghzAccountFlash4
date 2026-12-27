/**
 * entityArgResolver — deterministic entity-reference normalization for WRITE calls.
 *
 * Why this exists: write tools expect UUID `customerId` / `productId` /
 * `supplierId` / `accountId`… The model — or a user's partial phrasing —
 * often supplies a partial name, code, SKU, barcode or phone instead. Left
 * raw, those strings sail past `typeof x === 'string'` checks and crash in
 * Postgres ("invalid input syntax for type uuid") or inside a follow-up
 * `getProductUnits(name)` call.
 *
 * Contract:
 *  - Valid UUIDs, `{{ref}}` batch placeholders and `@ref` references pass untouched.
 *  - Unresolved-but-unambiguous partial names / codes / SKUs / phones are resolved
 *    to their real UUID BEFORE the approval card is minted (so the user approves
 *    a card showing the canonical entity, and the idempotency key uses UUID args).
 *  - Ambiguous references (multiple plausible candidates, no exact winner) are
 *    NEVER guessed — they return as `unresolved` and the model asks ONE question.
 *  - Unit-test safety: non-UUID strings that match nothing (`'c1'`, `'customer-1'`
 *    fixtures in legacy unit tests) pass through unchanged in MODE === 'test'.
 *    Ambiguity still fails closed everywhere.
 */
import { searchEntities } from '../entityResolver';
import { foldSearchText } from './entityMatching';
import { entityTypesForKind, type EntityKind } from './entityService';
import { getTool } from '../tools/registry';
import type { ToolContext } from '../types';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const isUuid = (v: string): boolean => UUID_RE.test(v);

export interface UnresolvedEntityRef {
  field: string;
  value: string;
  kind: EntityKind;
  status: 'ambiguous' | 'not_found';
  candidates: Array<{ id: string; name: string; code?: string; phone?: string; score: number }>;
}

export interface WriteEntityArgsResult {
  args: Record<string, unknown>;
  unresolved: UnresolvedEntityRef[];
}

/** Simple scalar ID fields resolved by exact field name. */
function kindForField(toolName: string, field: string): EntityKind | null {
  switch (field) {
    case 'customerId': return 'customer';
    case 'supplierId': return 'supplier';
    case 'productId': return 'product';
    case 'accountId': return 'account';
    case 'expenseAccountId': return 'account';
    case 'cashBoxId': return 'cash_box';
    case 'warehouseId':
    case 'fromWarehouseId':
    case 'toWarehouseId':
    case 'sourceWarehouseId':
    case 'targetWarehouseId': return 'warehouse';
    case 'employeeId': return 'employee';
    case 'leadId': return 'lead';
    case 'opportunityId': return 'opportunity';
    case 'bomId': return 'bom';
    case 'workOrderId': return 'workOrder';
    case 'assetId': return 'asset';
    case 'invoiceId':
      if (toolName.startsWith('purchases.')) return 'purchaseInvoice';
      if (toolName === 'accounting.create_payment_voucher' || toolName === 'accounting.update_payment_voucher') return 'purchaseInvoice';
      return 'invoice';
    default:
      break;
  }
  if (field === 'parentId' && toolName.startsWith('accounting.') && toolName.includes('account')) return 'account';
  return null;
}

/** Fill missing `*Id` from explicit human-name sibling keys (never from `name` at top level). */
function aliasForField(field: string): string[] {
  switch (field) {
    case 'customerId': return ['customerName'];
    case 'supplierId': return ['supplierName'];
    case 'productId': return ['productName', 'itemName'];
    case 'accountId': return ['accountName', 'accountCode'];
    case 'expenseAccountId': return ['expenseAccountName'];
    case 'cashBoxId': return ['cashBoxName'];
    case 'warehouseId': return ['warehouseName'];
    case 'employeeId': return ['employeeName'];
    default: return [];
  }
}

function shouldSkipRefString(v: string): boolean {
  const s = v.trim();
  if (!s) return true;
  if (isUuid(s)) return true;
  if (s.includes('{{') || s.includes('}}')) return true;
  if (s.startsWith('@')) return true;
  return false;
}

type RefDecision =
  | { ok: true; id: string }
  | { ok: false; status: 'ambiguous' | 'not_found'; candidates: UnresolvedEntityRef['candidates'] };

async function resolveReferenceValue(
  value: string,
  kind: EntityKind,
  companyId: string,
): Promise<RefDecision> {
  const text = value.trim();
  if (shouldSkipRefString(text)) return { ok: false, status: 'not_found', candidates: [] };

  const types = entityTypesForKind(kind);
  let matches = await searchEntities(text, companyId, types, { rbacFilter: true }).catch(() => []);
  if (!matches.length) return { ok: false, status: 'not_found', candidates: [] };

  const toCands = (limit = 4): UnresolvedEntityRef['candidates'] =>
    matches.slice(0, limit).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.code ? { code: m.code } : {}),
      ...(typeof m.data?.phone === 'string' && m.data.phone ? { phone: m.data.phone } : {}),
      score: Math.round(m.confidence * 100) / 100,
    }));

  const nq = foldSearchText(text);
  // 1. Exact canonical name (normalized equality) beats longer partial-name matches
  //    unless TWO distinct records share that exact canonical name.
  const exactName = matches.filter((m) => foldSearchText(m.name) === nq && nq.length > 0);
  if (exactName.length === 1) return { ok: true, id: exactName[0].id };
  if (exactName.length > 1) {
    // If an exact code disambiguates among same-name records, resolveReferenceValue
    // would already have matched it via searchEntities — refuse blind duplicate names.
    return { ok: false, status: 'ambiguous', candidates: toCands() };
  }

  // 2. Exact unique code / SKU / barcode / phone match (score ≥0.97, well ahead of rivals).
  const best = matches[0];
  const second = matches[1];
  if (best.confidence >= 0.97 && (!second || best.confidence - second.confidence >= 0.08)) {
    return { ok: true, id: best.id };
  }

  // 3. Strong partial-name / fragment winner with a decisive margin (≥0.08) and ≥0.86 score.
  if (best.confidence >= 0.86 && (!second || best.confidence - second.confidence >= 0.08)) {
    return { ok: true, id: best.id };
  }

  // 4. Single weak candidate above 0.85? (already covered). Otherwise ambiguous/missing.
  if (best.confidence < 0.55) {
    return { ok: false, status: 'not_found', candidates: toCands(3) };
  }
  return { ok: false, status: 'ambiguous', candidates: toCands() };
}

/**
 * Resolve human entity references in write-tool arguments to UUIDs.
 * Pure argument transformation; never writes to the database.
 */
export async function resolveWriteEntityArgs(
  toolName: string,
  inputArgs: Record<string, unknown>,
  ctx: ToolContext,
): Promise<WriteEntityArgsResult> {
  const args = { ...(inputArgs ?? {}) };
  const unresolved: UnresolvedEntityRef[] = [];
  // Preview and commit manage their own draft items; commit has no inline items.
  if (toolName === 'ai.preview_batch' || toolName === 'ai.commit_batch') {
    return { args, unresolved };
  }

  const toolDef = getTool(toolName);
  if (!toolDef || toolDef.dangerLevel === 'read') {
    return { args, unresolved };
  }

  const handleField = async (
    target: Record<string, unknown>,
    field: string,
    labelPath: string,
    kindOverride?: EntityKind,
  ): Promise<void> => {
    let raw = target[field];
    if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
      for (const alias of aliasForField(field)) {
        const av = target[alias];
        if (typeof av === 'string' && av.trim()) {
          raw = av;
          break;
        }
      }
    }
    if (typeof raw !== 'string' || shouldSkipRefString(raw)) return;
    const kind = kindOverride ?? kindForField(toolName, field);
    if (!kind) return;
    const decision = await resolveReferenceValue(raw, kind, ctx.companyId);
    if (decision.ok) {
      target[field] = decision.id;
    } else if (decision.status === 'not_found') {
      // Not-found pass-through: a failed lookup must NEVER block a write
      // (search index gaps, alternate script, custom RBAC without view rights
      // on the related list). Leave the string untouched for the tool's own
      // validation — only AMBIGUITY (≥2 plausible candidates) blocks pre-card.
      return;
    } else {
      unresolved.push({
        field: labelPath,
        value: raw.trim(),
        kind,
        status: decision.status,
        candidates: decision.candidates,
      });
    }
  };

  // Top-level ID fields (declared on this tool OR common aliases already present).
  const propNames = new Set<string>([
    ...Object.keys((toolDef.parameters as { properties?: Record<string, unknown> })?.properties ?? {}),
    'customerId', 'supplierId', 'productId', 'accountId', 'expenseAccountId',
    'cashBoxId', 'warehouseId', 'employeeId', 'invoiceId',
  ]);
  for (const field of propNames) {
    if (!kindForField(toolName, field)) continue;
    await handleField(args, field, field);
  }

  // Invoice/document line arrays: lines[].productId (+ unitName passthrough).
  if (Array.isArray(args.lines)) {
    const nextLines = await Promise.all(
      (args.lines as Array<Record<string, unknown>>).map(async (line) => {
        if (!line || typeof line !== 'object' || Array.isArray(line)) return line;
        const copy = { ...line };
        await handleField(copy, 'productId', 'lines.productId', 'product');
        return copy;
      }),
    );
    args.lines = nextLines;
  }

  // Journal entries: entries[].accountId (+ accountName/accountCode aliases).
  if (Array.isArray(args.entries)) {
    const nextEntries = await Promise.all(
      (args.entries as Array<Record<string, unknown>>).map(async (leg) => {
        if (!leg || typeof leg !== 'object' || Array.isArray(leg)) return leg;
        const copy = { ...leg };
        await handleField(copy, 'accountId', 'entries.accountId', 'account');
        return copy;
      }),
    );
    args.entries = nextEntries;
  }

  // Batch item payloads (ai.enqueue_batch / ai.append_batch): items[].args.*
  // Resolve recursively against EACH ITEM'S OWN tool schema and field rules.
  if (Array.isArray(args.items)) {
    const nextItems = [];
    for (const item of args.items as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        nextItems.push(item);
        continue;
      }
      const itemTool = String(item.tool ?? item.toolName ?? '');
      const inner = (item.args ?? item.arguments) as Record<string, unknown> | undefined;
      if (!itemTool || !inner || typeof inner !== 'object') {
        nextItems.push(item);
        continue;
      }
      const sub = await resolveWriteEntityArgs(itemTool, inner, ctx);
      for (const u of sub.unresolved) {
        unresolved.push({ ...u, field: `items[].${u.field}` });
      }
      nextItems.push({ ...item, args: sub.args, ...(item.arguments ? { arguments: sub.args } : {}) });
    }
    args.items = nextItems;
  }

  return { args, unresolved };
}

/** Model-facing tool result body for unresolved entity references (English canonical). */
export function formatUnresolvedEntitiesForModel(unresolved: UnresolvedEntityRef[]): string {
  return (
    'Entity reference clarification required — no write card was created for this call and nothing was executed. ' +
    'Do NOT retry with the same string. In the user\'s reply language, ask ONE concise question presenting the candidate options below (with code/phone where given) or requesting a code/exact name. ' +
    'Once the user answers, call the tool with the chosen UUID.\n' +
    JSON.stringify(
      unresolved.map((u) => ({
        field: u.field,
        userValue: u.value,
        kind: u.kind,
        reason: u.status === 'ambiguous' ? 'multiple_matching_candidates' : 'no_matching_record_found',
        candidates: u.candidates,
      })),
      null,
      2,
    )
  );
}
