/**
 * Plan limits — server-side enforcement (managed mode, Phase D).
 *
 * `ctx.limits` comes from the platform (e.g. `{ users: 10, companies: 2,
 * maxTokensPerRequest: 4096 }`). Showing the limits in the UI is not enough:
 * the browser can be bypassed, so the relay itself refuses an INSERT that
 * would take the tenant over `limits.users` / `limits.companies` /
 * `limits.branches`.
 *
 * Detection is deliberately narrow: only plain `INSERT INTO users` /
 * `INSERT INTO companies` statements are counted (schema-qualified or not).
 * The count runs inside the same transaction, after a SHARE ROW EXCLUSIVE
 * lock on the target table, so two concurrent inserts cannot both slip past
 * the limit. Limits are opt-in per key — a missing/non-numeric value means
 * "unlimited" (self-hosted never calls this module).
 */

const INSERT_TARGET_RE = /^\s*insert\s+into\s+(?:"?public"?\.)?"?(users|companies|branches)"?\b/i;
const LEADING_COMMENTS_RE = /^(?:\s*(?:\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)))+/;

/** The limit keys this module enforces, mapped to their table. */
const LIMIT_RESOURCES = [
  { key: 'users', table: 'users' },
  { key: 'companies', table: 'companies' },
  { key: 'branches', table: 'branches' },
];

function stripLeadingComments(sql) {
  return String(sql || '').replace(LEADING_COMMENTS_RE, '');
}

/** Keep only finite, non-negative limits; everything else = unlimited. */
export function normalizeLimits(limits) {
  const out = {};
  if (!limits || typeof limits !== 'object') return out;
  for (const { key } of LIMIT_RESOURCES) {
    const raw = limits[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.floor(n);
  }
  return out;
}

/** Count how many INSERTs per limited table are present in the statements. */
export function countLimitedInserts(statements) {
  const counts = {};
  for (const sql of statements || []) {
    const match = INSERT_TARGET_RE.exec(stripLeadingComments(sql));
    if (!match) continue;
    const table = match[1].toLowerCase();
    counts[table] = (counts[table] || 0) + 1;
  }
  return counts;
}

/**
 * Which tables need a row-count check before executing `statements`.
 * Returns [] when nothing limited is being inserted.
 */
export function planLimitChecks({ statements, limits } = {}) {
  const normalized = normalizeLimits(limits);
  const counts = countLimitedInserts(statements);
  const checks = [];
  for (const { key, table } of LIMIT_RESOURCES) {
    const limit = normalized[key];
    const inserts = counts[table] || 0;
    if (limit === undefined || inserts === 0) continue;
    checks.push({ key, table, inserts, limit });
  }
  return checks;
}

/** Relay error envelope for an over-limit INSERT (HTTP 403). */
export function planLimitError({ key, limit, current }) {
  return {
    status: 403,
    body: {
      success: false,
      code: 'plan-limit-reached',
      error: `plan limit reached: ${key} (${current}/${limit})`,
      limit: key,
      max: limit,
      current,
    },
  };
}

export { LIMIT_RESOURCES };
