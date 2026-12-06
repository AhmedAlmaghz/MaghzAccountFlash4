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
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value.replace(/,/g, '')))) return null;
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

    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const ok = prop.enum.some((e) => e === value || String(e) === String(value));
      if (!ok) {
        const allowed = prop.enum.slice(0, 8).map((e) => String(e)).join('، ');
        issues.push(`الحقل "${field}" يجب أن يكون أحد: ${allowed}`);
        continue; // enum failure subsumes type noise for this field
      }
    }

    if (typeof prop.type === 'string') {
      const issue = typeIssue(field, prop.type, value);
      if (issue) issues.push(issue);
    }
  }

  return issues.slice(0, 6);
}
