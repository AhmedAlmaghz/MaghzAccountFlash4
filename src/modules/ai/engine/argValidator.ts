/**
 * argValidator — conservative JSON-Schema validation of LLM tool arguments
 * against the tool's DECLARED parameters (Phase 1).
 *
 * Why conservative: the registry's schemas are hand-written across 297 tools
 * with alias spellings (name/nameAr, taxId/taxNumber) that execute()s accept.
 * A strict validator that rejects undeclared keys or coercible scalars
 * (number-for-string, numeric strings) would break legitimate calls. This
 * validator therefore flags only defects that are unambiguous at the schema
 * level and that execute() would otherwise turn into silent wrong behavior:
 *   - a `required` field absent/empty,
 *   - an `enum` violation,
 *   - a container/scalar type clash (array expected but scalar given,
 *     object expected but array/scalar given, number expected but
 *     boolean/object/array/non-numeric given, string expected but
 *     object/array given).
 * Unknown (undeclared) keys are NOT rejected here — aliases are legitimate;
 * the wire schema additionally advertises `additionalProperties:false`
 * (registry.toLlmTools) to steer the model toward declared spellings.
 * Issues are returned as Arabic, model-actionable messages so one failed
 * call self-corrects instead of executing with dropped/garbage args.
 */

import { parseFlexibleNumber, toLatinDigits } from './argNormalizers';

type SchemaRecord = Record<string, unknown>;

function asRecord(v: unknown): SchemaRecord | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as SchemaRecord) : null;
}

function isMissing(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function typeIssue(field: string, expected: string, value: unknown): string | null {
  switch (expected) {
    case 'number':
    case 'integer': {
      if (typeof value === 'number') {
        return Number.isFinite(value) ? null : `الحقل "${field}" يجب أن يكون رقماً (وُصل ${String(value)})`;
      }
      // Same parser the sanitizer uses: Arabic-Indic digits, decimal commas
      // and parentheses negatives are numbers (Number('١٢٠٠') is NaN and used
      // to false-reject perfectly good model output here).
      if (typeof value === 'string' && parseFlexibleNumber(value) !== undefined) return null;
      return `الحقل "${field}" يجب أن يكون رقماً لا ${Array.isArray(value) ? 'مصفوفة' : typeof value}`;
    }
    case 'array':
      return Array.isArray(value) ? null : `الحقل "${field}" يجب أن يكون مصفوفة (array)`;
    case 'object':
      return asRecord(value) ? null : `الحقل "${field}" يجب أن يكون كائناً (object)`;
    case 'string':
      return value !== null && typeof value === 'object'
        ? `الحقل "${field}" يجب أن يكون نصاً لا ${Array.isArray(value) ? 'مصفوفة' : 'كائناً'}`
        : null;
    case 'boolean':
      if (typeof value === 'boolean') return null;
      if (typeof value === 'string' && ['true', 'false', '1', '0'].includes(value.trim().toLowerCase())) return null;
      return `الحقل "${field}" يجب أن يكون قيمة منطقية (true/false)`;
    default:
      return null;
  }
}

/**
 * Validate `args` against a tool's declared JSON-Schema `parameters`.
 * Returns Arabic issue strings (empty = valid). Never throws.
 */
export function validateToolArgs(parameters: unknown, args: Record<string, unknown>): string[] {
  const schema = asRecord(parameters);
  if (!schema || schema.type !== 'object') return [];
  const issues: string[] = [];
  const properties = asRecord(schema.properties) ?? {};

  const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
  for (const field of required) {
    if (typeof field !== 'string') continue;
    if (isMissing(args[field])) {
      issues.push(`الحقل الإلزامي "${field}" مفقود أو فارغ`);
    }
  }

  for (const [field, rawProp] of Object.entries(properties)) {
    const prop = asRecord(rawProp);
    if (!prop) continue;
    const value = args[field];
    if (value === undefined || value === null) continue;
    checkValue(field, prop, value, issues, 0);
    if (issues.length >= 6) break;
  }

  return issues.slice(0, 6);
}

/**
 * Recursive one/two-level check (Phase-5): array items and nested object
 * properties are validated with their full paths (`lines[2].quantity`) so
 * a malformed invoice line is caught at the gate instead of silently
 * dropping to NaN/0 inside the tool. Depth-capped; same conservative rules.
 */
function checkValue(path: string, prop: SchemaRecord, value: unknown, issues: string[], depth: number): void {
  if (issues.length >= 6) return;

  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    // Digit/space/case-insensitive compare: "١٥٪"... currency codes and
    // status words arrive with Arabic digits or stray casing from models.
    const norm = (x: unknown): string => toLatinDigits(String(x)).trim().toLowerCase();
    const ok = prop.enum.some((e) => e === value || norm(e) === norm(value));
    if (!ok) {
      const allowed = prop.enum.slice(0, 8).map((e) => String(e)).join('، ');
      issues.push(`الحقل "${path}" يجب أن يكون أحد: ${allowed}`);
      return; // enum failure subsumes type noise for this field
    }
  }

  if (typeof prop.type === 'string') {
    const issue = typeIssue(path, prop.type, value);
    if (issue) {
      issues.push(issue);
      return;
    }
  }

  // Declared bounds (only enforced when the schema states them — tools that
  // declare minimum/maximum/length limits get them at the gate instead of
  // deep inside an API with a worse error).
  const numValue = typeof value === 'number' ? value : parseFlexibleNumber(value);
  if (typeof prop.minimum === 'number' && numValue !== undefined && numValue < prop.minimum) {
    issues.push(`الحقل "${path}" يجب أن يكون ${prop.minimum} على الأقل (وُصل ${numValue})`);
    return;
  }
  if (typeof prop.maximum === 'number' && numValue !== undefined && numValue > prop.maximum) {
    issues.push(`الحقل "${path}" يجب أن يكون ${prop.maximum} على الأكثر (وُصل ${numValue})`);
    return;
  }
  if (typeof prop.maxLength === 'number' && typeof value === 'string' && value.length > prop.maxLength) {
    issues.push(`الحقل "${path}" طويل جداً (الحد الأقصى ${prop.maxLength} حرف)`);
    return;
  }
  if (typeof prop.minLength === 'number' && typeof value === 'string' && value.trim() !== '' && value.length < prop.minLength) {
    issues.push(`الحقل "${path}" قصير جداً (الحد الأدنى ${prop.minLength} حرف)`);
    return;
  }
  if (typeof prop.maxItems === 'number' && Array.isArray(value) && value.length > prop.maxItems) {
    issues.push(`الحقل "${path}" يحتوي عناصر أكثر من الحد (${prop.maxItems})`);
    return;
  }
  if (typeof prop.minItems === 'number' && Array.isArray(value) && value.length < prop.minItems) {
    issues.push(`الحقل "${path}" يحتاج ${prop.minItems} عناصر على الأقل`);
    return;
  }

  if (depth >= 2) return;

  // Array items: { type:'array', items:{...} }
  if (prop.type === 'array' && Array.isArray(value)) {
    const itemSchema = asRecord(prop.items);
    if (itemSchema) {
      for (let i = 0; i < Math.min(value.length, 25); i++) {
        checkValue(`${path}[${i}]`, itemSchema, value[i], issues, depth + 1);
        if (issues.length >= 6) return;
      }
    }
    return;
  }

  // Nested object: { type:'object', properties:{...}, required:[...] }
  if (prop.type === 'object') {
    const rec = asRecord(value);
    if (!rec) return;
    const nestedProps = asRecord(prop.properties) ?? {};
    if (Array.isArray(prop.required)) {
      for (const f of prop.required) {
        if (typeof f === 'string' && isMissing(rec[f])) {
          issues.push(`الحقل الإلزامي "${path}.${f}" مفقود أو فارغ`);
        }
      }
    }
    for (const [f, rawSub] of Object.entries(nestedProps)) {
      const sub = asRecord(rawSub);
      if (!sub) continue;
      const v = rec[f];
      if (v === undefined || v === null) continue;
      checkValue(`${path}.${f}`, sub, v, issues, depth + 1);
      if (issues.length >= 6) return;
    }
  }
}
