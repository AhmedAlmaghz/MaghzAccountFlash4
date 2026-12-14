import { getDbAdapter } from '@/core/database/adapters';
import type { DbAdapter } from '@/core/database/adapters/types';
import { getAnalyticsView } from './catalog';
import { AnalyticsQueryError, type AnalyticsQuerySpec } from './types';

/**
 * Saved analytics queries (table from migration 0020).
 * Visibility: owner sees/edits/deletes own rows; other company users may
 * list+run rows flagged is_shared. Every statement is company-scoped.
 */

export interface SavedQueryRow {
  id: string;
  companyId: string;
  ownerUserId: string;
  ownerName?: string;
  name: string;
  description: string | null;
  viewName: string;
  spec: AnalyticsQuerySpec;
  isShared: boolean;
  isFavorite: boolean;
  runCount: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type Adapter = Pick<DbAdapter, 'query'>;

async function resolve(adapter?: Adapter): Promise<Adapter> {
  return adapter ?? (await getDbAdapter());
}

function mapRow(r: Record<string, unknown>): SavedQueryRow {
  let spec: AnalyticsQuerySpec;
  try {
    spec = typeof r.spec === 'string' ? JSON.parse(r.spec) : (r.spec as AnalyticsQuerySpec);
  } catch {
    spec = { view: String(r.view_name ?? '') };
  }
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    ownerUserId: String(r.owner_user_id),
    ownerName: r.owner_name ? String(r.owner_name) : undefined,
    name: String(r.name),
    description: r.description ? String(r.description) : null,
    viewName: String(r.view_name),
    spec,
    isShared: Boolean(r.is_shared),
    isFavorite: Boolean(r.is_favorite),
    runCount: Number(r.run_count) || 0,
    lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

// No users JOIN: the desktop/relay tenant guard scopes per-table aliases, so
// owner display names are resolved in a separate single-table query below.
const SELECT_COLS = `q.id, q.company_id, q.owner_user_id, q.name, q.description,
  q.view_name, q.spec, q.is_shared, q.is_favorite, q.run_count, q.last_run_at, q.created_at, q.updated_at`;

export async function listSavedQueries(
  companyId: string,
  userId: string,
  adapter?: Adapter,
): Promise<SavedQueryRow[]> {
  const db = await resolve(adapter);
  const res = await db.query<Record<string, unknown>>(
    `SELECT ${SELECT_COLS} FROM saved_analytics_queries q
      WHERE q.company_id = $1::uuid AND (q.owner_user_id = $2::uuid OR q.is_shared = true)
      ORDER BY q.is_favorite DESC, q.updated_at DESC`,
    [companyId, userId],
  );
  if (!res.success) throw new AnalyticsQueryError('QUERY_FAILED', res.error || 'فشل تحميل الاستعلامات المحفوظة');
  const rows = (res.rows ?? []).map(mapRow);
  const otherOwners = [...new Set(rows.map((r) => r.ownerUserId).filter((id) => id !== userId))];
  if (otherOwners.length > 0) {
    const namesRes = await db.query<Record<string, unknown>>(
      `SELECT id, full_name FROM users WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`,
      [companyId, otherOwners],
    );
    if (namesRes.success) {
      const byId = new Map((namesRes.rows ?? []).map((r) => [String(r.id), String(r.full_name ?? '')]));
      for (const row of rows) row.ownerName = byId.get(row.ownerUserId);
    }
  }
  return rows;
}

export interface SaveQueryInput {
  name: string;
  description?: string | null;
  spec: AnalyticsQuerySpec;
  isShared?: boolean;
  isFavorite?: boolean;
}

function validateInput(input: SaveQueryInput): void {
  const name = input.name?.trim();
  if (!name) throw new AnalyticsQueryError('INVALID_NAME', 'اسم الاستعلام مطلوب');
  if (!input.spec || typeof input.spec !== 'object') throw new AnalyticsQueryError('INVALID_SPEC', 'مواصفة الاستعلام غير صالحة');
  const entry = getAnalyticsView(input.spec.view);
  if (!entry) throw new AnalyticsQueryError('UNKNOWN_VIEW', `منظر غير معروف: ${input.spec.view}`);
}

export async function createSavedQuery(
  companyId: string,
  userId: string,
  input: SaveQueryInput,
  adapter?: Adapter,
): Promise<SavedQueryRow> {
  validateInput(input);
  const db = await resolve(adapter);
  const res = await db.query<Record<string, unknown>>(
    `INSERT INTO saved_analytics_queries (company_id, owner_user_id, name, description, view_name, spec, is_shared, is_favorite)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
    [companyId, userId, input.name.trim(), input.description ?? null, input.spec.view,
     JSON.stringify(input.spec), Boolean(input.isShared), Boolean(input.isFavorite)],
  );
  if (!res.success) {
    const msg = res.error || '';
    if (/uq_saved_queries_owner_name|duplicate key/i.test(msg)) {
      throw new AnalyticsQueryError('DUPLICATE_NAME', 'يوجد استعلام محفوظ بنفس الاسم لهذا المستخدم');
    }
    throw new AnalyticsQueryError('QUERY_FAILED', msg || 'فشل حفظ الاستعلام');
  }
  const id = String(res.rows?.[0]?.id);
  const all = await listSavedQueries(companyId, userId, db);
  const created = all.find((r) => r.id === id);
  if (!created) throw new AnalyticsQueryError('QUERY_FAILED', 'تم الحفظ لكن تعذّر قراءة الصف');
  return created;
}

export async function deleteSavedQuery(
  companyId: string,
  userId: string,
  id: string,
  adapter?: Adapter,
): Promise<void> {
  const db = await resolve(adapter);
  const res = await db.query(
    `DELETE FROM saved_analytics_queries WHERE id = $1::uuid AND company_id = $2::uuid AND owner_user_id = $3::uuid`,
    [id, companyId, userId],
  );
  if (!res.success) throw new AnalyticsQueryError('QUERY_FAILED', res.error || 'فشل حذف الاستعلام');
}

/** Record a run (also the ownership/shared visibility check for execution). */
export async function touchSavedQuery(
  companyId: string,
  userId: string,
  id: string,
  adapter?: Adapter,
): Promise<SavedQueryRow> {
  const db = await resolve(adapter);
  const check = await db.query<Record<string, unknown>>(
    `SELECT ${SELECT_COLS} FROM saved_analytics_queries q
      WHERE q.id = $1::uuid AND q.company_id = $2::uuid AND (q.owner_user_id = $3::uuid OR q.is_shared = true)`,
    [id, companyId, userId],
  );
  if (!check.success) throw new AnalyticsQueryError('QUERY_FAILED', check.error || 'فشل جلب الاستعلام المحفوظ');
  const row = check.rows?.[0];
  if (!row) throw new AnalyticsQueryError('NOT_FOUND_OR_FORBIDDEN', 'الاستعلام المحفوظ غير موجود أو غير مشارك معك');
  const upd = await db.query(
    `UPDATE saved_analytics_queries SET run_count = run_count + 1, last_run_at = NOW(), updated_at = NOW()
      WHERE id = $1::uuid AND company_id = $2::uuid`,
    [id, companyId],
  );
  if (!upd.success) throw new AnalyticsQueryError('QUERY_FAILED', upd.error || 'فشل تسجيل التشغيل');
  return mapRow(row);
}
