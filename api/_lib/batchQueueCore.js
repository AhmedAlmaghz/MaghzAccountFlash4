/**
 * batchQueueCore — THE single source of truth for the AI job queue
 * (Phase-23 queue restructure).
 *
 * Before this module the queue SQL existed TWICE — electron/aiHandler.js
 * (desktop, real PostgreSQL) and src/modules/ai/api/browserBridge.ts
 * (web, PGlite) — copy-pasted with "keep in sync" comments, and the copies
 * had silently drifted in ways users could see:
 *   - desktop rejected batches over 500 items ("enqueue in chunks") while
 *     web accepted them — the same request split on one platform and not
 *     the other, despite a product directive abolishing splitting;
 *   - the web claim gate honored {{ref}} dependencies (fragile args-text
 *     LIKE matching) while the desktop claim ignored them entirely;
 *   - web batch-create was not transactional (a mid-create failure left an
 *     orphan header whose items never existed) while desktop was;
 *   - attempt caps, truncation and counter rules were re-typed per copy.
 *
 * Now every statement lives HERE, in plain JS with zero imports, so both
 * runtimes execute the exact same code:
 *   - Electron main (electron/aiHandler.js) via a pg Pool executor;
 *   - Browser bridge (browserBridge.ts) via the DbAdapter executor
 *     (PGlite / Neon / relay — same query(sql, params) shape).
 * The .d.ts sibling carries the types; Node ignores it. Location note:
 * this file lives in api/_lib because package.json build.files ships these
 * explicit files into the Electron asar (the providerPolicy/dbCore
 * precedent — packagingGate.test.js pins the invariant).
 *
 * Executor contract (injected by the transport):
 *   exec.query(sql, params) -> Promise<rows[]>   (throws on DB error)
 *   exec.transaction?(fn)   -> Promise<T>        (optional; fn receives a
 *                                                  tx-bound query with the
 *                                                  same signature)
 * Without a transaction the core relies on single-statement atomicity and,
 * for multi-statement creates/appends, compensating cleanup (delete the
 * header we just made) plus retry-on-seq-conflict — see appendBatchItems.
 *
 * Identity: transports authenticate the session and pass companyId/userId;
 * every statement below is still scoped by them (defense in depth — a
 * guessed batchId can never cross tenant or user boundaries).
 *
 * Queue semantics owned here (the queue contract):
 *   - ONE batch per request, NO size cap at any layer. Inserts chunk at
 *     INSERT_CHUNK_ROWS purely to respect PostgreSQL's 65535-parameter
 *     statement limit — invisible scheduling, not splitting.
 *   - statuses: draft (staged, unapproved) → pending → running →
 *     done/partial | paused | cancelled.
 *   - claim eligibility = queued + attempts left + batch runnable + EVERY
 *     materialized dependency done (ai_job_item_deps — after_seq edges and
 *     {{ref}}/@ref producers alike; migration 0015).
 *   - failure cascades skip transitive dependents in the same statement;
 *     recovery fails only EXPIRED claim leases (migration 0028 protocol).
 */

export const BATCH_MAX_ATTEMPTS = 4;
export const BATCH_CLAIM_CAP = 10;
export const INSERT_CHUNK_ROWS = 400;
export const RESULT_DATA_JSON_BUDGET = 2000;

// ---------------------------------------------------------------- helpers

function parseJsonValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return v; }
  }
  return v;
}

function parseItemArgs(v) {
  const parsed = parseJsonValue(v);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function parseResultData(v) {
  const parsed = parseJsonValue(v);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

export function isValidBatchItem(it) {
  return (
    it &&
    typeof it.tool_name === 'string' && it.tool_name.trim() &&
    it.args !== null && typeof it.args === 'object' && !Array.isArray(it.args) &&
    typeof it.idempotency_key === 'string' && it.idempotency_key.trim() &&
    (it.after_seq === null || it.after_seq === undefined || Number.isInteger(it.after_seq)) &&
    (it.label === undefined || it.label === null || typeof it.label === 'string') &&
    (it.ref === undefined || it.ref === null || typeof it.ref === 'string')
  );
}

/**
 * Canonical result_data truncation (budget 2000 chars of JSON, id-ish keys
 * truncated instead of dropped). Ported verbatim from engine/batchQueue.ts
 * truncateScalarsForPersist — which remains the renderer's copy for its own
 * in-memory use; THIS copy is what gets persisted, so they must agree (the
 * batchQueueCore test pins identical output on a shared corpus).
 */
export function truncateScalarsForPersist(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const entries = Object.entries(data);
  if (entries.length === 0) return null;
  const rankKey = (k) => (k === 'id' ? 0 : /Id$/.test(k) ? 1 : /Number$/.test(k) ? 2 : 3);
  const sorted = [...entries].sort((a, b) => rankKey(a[0]) - rankKey(b[0]) || String(a[1]).length - String(b[1]).length);
  const out = {};
  for (const [k, v] of sorted) {
    const trial = { ...out, [k]: v };
    let json;
    try { json = JSON.stringify(trial); } catch { continue; }
    if (json.length <= RESULT_DATA_JSON_BUDGET) {
      out[k] = v;
    } else if (typeof v === 'string' && rankKey(k) <= 2) {
      const room = RESULT_DATA_JSON_BUDGET - JSON.stringify(out).length - k.length - 8;
      if (room > 12) out[k] = v.slice(0, room);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function finalizeBatch(query, batchId, companyId, userId) {
  const rows = await query(
    `UPDATE ai_job_batches
        SET status = CASE WHEN (failed_count + skipped_count) > 0 THEN 'partial' ELSE 'done' END,
            updated_at = NOW()
      WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM ai_job_items
          WHERE batch_id = $1::uuid AND status IN ('queued', 'running')
        )
      RETURNING status`,
    [batchId, companyId, userId || null],
  );
  return rows.length > 0 ? rows[0].status : null;
}

/**
 * Resolve one item's depends_on triple ({seqs, refs, locals}) into concrete
 * producer seqs. `refToSeq` covers every known ref (prior batch items +
 * same-call items — for appends, same-call entries are added by the caller
 * once base seqs are assigned); `localToSeq` maps same-call local index →
 * assigned seq. Unknown refs/seqs are a hard error here: the renderer
 * pre-validates against a snapshot, this is the authoritative check at
 * write time. Self-dependencies are dropped silently (a producer can never
 * be its own consumer; the renderer already rejects them with a clearer
 * message). Returns a deduped, sorted number[].
 */
function resolveDepsToSeqs(deps, { refToSeq, localToSeq, knownSeqs, selfSeq, index }) {
  const out = new Set();
  const seqs = deps?.seqs ?? [];
  const refs = deps?.refs ?? [];
  const locals = deps?.locals ?? [];
  for (const s of seqs) {
    if (!knownSeqs.has(s)) {
      throw new Error(`العنصر ${index}: الاعتماد على التسلسل ${s} غير موجود في الدفعة`);
    }
    if (s !== selfSeq) out.add(s);
  }
  for (const r of refs) {
    const s = refToSeq.get(r);
    if (s === undefined) {
      throw new Error(`العنصر ${index}: المرجع "${r}" غير موجود في الدفعة`);
    }
    if (s !== selfSeq) out.add(s);
  }
  for (const l of locals) {
    const s = localToSeq.get(l);
    if (s === undefined) {
      throw new Error(`العنصر ${index}: الاعتماد المحلي ${l} خارج نطاق الإرسال`);
    }
    if (s !== selfSeq) out.add(s);
  }
  return [...out].sort((a, b) => a - b);
}

function itemDepsOf(it) {
  const d = it.depends_on ?? {};
  return {
    seqs: Array.isArray(d.seqs) ? d.seqs.filter((n) => Number.isInteger(n)) : [],
    refs: Array.isArray(d.refs) ? d.refs.filter((r) => typeof r === 'string' && r) : [],
    locals: Array.isArray(d.locals) ? d.locals.filter((n) => Number.isInteger(n)) : [],
  };
}

async function insertItemsChunked(query, batchId, companyId, rows) {
  // rows: [{seq, tool_name, args, after_seq, idempotency_key, label, ref}]
  // The placeholder layout ($1 batch, $2 company, then 7 per row starting at
  // $3) is the proven shape both transports used; chunking at 400 rows keeps
  // each statement at 2802 params, far below PostgreSQL's 65535 limit — this
  // is what replaces the old hard 500-item rejection without splitting the
  // batch, the approval, or the transaction.
  let inserted = 0;
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_ROWS) {
    const slice = rows.slice(start, start + INSERT_CHUNK_ROWS);
    const placeholders = [];
    const params = [batchId, companyId];
    slice.forEach((it, i) => {
      const base = 2 + i * 7;
      placeholders.push(
        `($2::uuid, $1::uuid, $${base + 1}, $${base + 2}, $${base + 3}::jsonb, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`,
      );
      params.push(
        it.seq,
        String(it.tool_name).slice(0, 120),
        JSON.stringify(it.args),
        it.after_seq === null || it.after_seq === undefined ? null : it.after_seq,
        String(it.idempotency_key).slice(0, 200),
        typeof it.label === 'string' && it.label ? it.label.slice(0, 200) : null,
        typeof it.ref === 'string' && it.ref ? it.ref.slice(0, 100) : null,
      );
    });
    const ins = await query(
      `INSERT INTO ai_job_items
         (company_id, batch_id, seq, tool_name, args, after_seq, idempotency_key, label, ref)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT (batch_id, idempotency_key) DO NOTHING
       RETURNING id`,
      params,
    );
    inserted += ins.length;
  }
  return inserted;
}

async function insertDepsChunked(query, batchId, companyId, edges) {
  // edges: [{item_seq, depends_on_seq}]
  for (let start = 0; start < edges.length; start += 1000) {
    const slice = edges.slice(start, start + 1000);
    const placeholders = [];
    const params = [batchId, companyId];
    slice.forEach((e, i) => {
      // 2 leading params (batch, company) + 2 per row — the stride MUST
      // match the pushed params exactly: a wider stride leaves trailing
      // parameters unreferenced, and PGlite cannot infer their types.
      const base = 2 + i * 2;
      placeholders.push(`($1::uuid, $2::uuid, $${base + 1}, $${base + 2})`);
      params.push(e.item_seq, e.depends_on_seq);
    });
    await query(
      `INSERT INTO ai_job_item_deps (batch_id, company_id, item_seq, depends_on_seq)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT (batch_id, item_seq, depends_on_seq) DO NOTHING`,
      params,
    );
  }
}

async function withUnitOfWork(exec, work, compensate) {
  if (typeof exec.transaction === 'function') {
    return exec.transaction((txQuery) => work(txQuery));
  }
  try {
    return await work(exec.query);
  } catch (err) {
    if (compensate) { try { await compensate(exec.query); } catch { /* best effort */ } }
    throw err;
  }
}

function isSeqConflictError(err) {
  const msg = `${err?.code ?? ''} ${err?.message ?? ''}`;
  return /23505|duplicate key|unique/i.test(msg);
}

// ------------------------------------------------------------- create/meta

/**
 * Create a batch header + items atomically. `status` is 'pending' (one-shot
 * enqueue — approved before this call) or 'draft' (plan_batch — staged,
 * executed only after commitBatch flips it). Items may be empty ONLY for
 * drafts. Every item's depends_on triple is resolved against the payload
 * itself (seqs are payload indices). Returns { batchId, total, inserted }
 * where total === inserted (post-dedupe count — the P2 phantom-remaining
 * fix both transports carried).
 */
export async function createBatch(exec, input) {
  // Phase-24: postRequested is the ORIGINATING request's posting intent,
  // stamped by the engine (never model-controlled). Only an explicit
  // `true` persists — anything else stores NULL/false (fail-closed).
  const { companyId, userId, title, kind, sessionId, expectedCount, requestHash, postRequested } = input;
  const status = input.status === 'draft' ? 'draft' : 'pending';
  const items = Array.isArray(input.items) ? input.items : [];
  if (status !== 'draft' && items.length === 0) throw new Error('items must be a non-empty array');
  if (!items.every(isValidBatchItem)) {
    throw new Error('every item needs tool_name, args object and idempotency_key');
  }

  // Resolve deps payload-locally: refs → payload ref map; locals → identity.
  const refToSeq = new Map();
  items.forEach((it, i) => { if (it.ref) refToSeq.set(String(it.ref).slice(0, 100), i); });
  const knownSeqs = new Set(items.map((_, i) => i));
  const localToSeq = new Map(items.map((_, i) => [i, i]));
  const edges = [];
  const rows = items.map((it, i) => {
    const deps = resolveDepsToSeqs(itemDepsOf(it), { refToSeq, localToSeq, knownSeqs, selfSeq: i, index: i });
    for (const d of deps) edges.push({ item_seq: i, depends_on_seq: d });
    return {
      seq: i,
      tool_name: it.tool_name,
      args: it.args,
      after_seq: it.after_seq === undefined ? null : it.after_seq,
      idempotency_key: it.idempotency_key,
      label: it.label ?? null,
      ref: it.ref ?? null,
    };
  });

  let createdBatchId = null;
  const inserted = await withUnitOfWork(exec, async (query) => {
    const header = await query(
      `INSERT INTO ai_job_batches (company_id, user_id, session_id, kind, title, total_count, status, expected_count, request_hash, post_requested)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::varchar, $5::varchar, $6, $7::varchar, $8, $9::varchar, $10::boolean)
       RETURNING id`,
      [
        companyId,
        userId,
        typeof sessionId === 'string' && sessionId ? sessionId : null,
        typeof kind === 'string' ? kind.slice(0, 40) : 'mixed',
        typeof title === 'string' ? title.slice(0, 200) : null,
        items.length,
        status,
        Number.isInteger(expectedCount) && expectedCount >= 0 ? expectedCount : null,
        typeof requestHash === 'string' && requestHash ? requestHash.slice(0, 64) : null,
        postRequested === true,
      ],
    );
    const batchId = header[0].id;
    createdBatchId = batchId;
    let n = 0;
    if (rows.length > 0) n = await insertItemsChunked(query, batchId, companyId, rows);
    if (edges.length > 0) await insertDepsChunked(query, batchId, companyId, edges);
    await query(
      `UPDATE ai_job_batches SET total_count = $2, updated_at = NOW() WHERE id = $1::uuid`,
      [batchId, n],
    );
    return n;
  }, async (query) => {
    // No-transaction compensation: remove the half-created batch (items and
    // deps cascade) so a failed create is all-or-nothing from the caller's
    // view — the orphan-header failure mode of the old web transport.
    if (createdBatchId) {
      await query(
        `DELETE FROM ai_job_batches WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid`,
        [createdBatchId, companyId, userId],
      );
    }
  });
  return { batchId: createdBatchId, total: inserted, inserted };
}

/**
 * Lightweight append index: [{seq, ref, idempotencyKey}] for one batch —
 * no args payloads (the renderer needs keys for dedupe and refs/seqs for
 * dependency translation; full args would make every append O(batch)).
 */
export async function batchIndex(exec, { companyId, userId, batchId }) {
  const rows = await exec.query(
    `SELECT i.seq, i.ref, i.idempotency_key
       FROM ai_job_items i
       JOIN ai_job_batches b ON b.id = i.batch_id
      WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND b.user_id = $3::uuid
      ORDER BY i.seq ASC`,
    [batchId, companyId, userId],
  );
  return rows.map((r) => ({
    seq: Number(r.seq),
    ref: r.ref || null,
    idempotencyKey: String(r.idempotency_key),
  }));
}

/**
 * Append items to a DRAFT batch (plan→append→commit protocol). Seqs continue
 * from MAX(seq)+1; idempotency-key duplicates (against the draft or within
 * the call) are dropped and counted, never inserted twice. Dependencies may
 * point at prior seqs (seqs), prior-or-same-call refs (refs), or same-call
 * positions (locals) — all resolved authoritatively HERE against a fresh
 * index read, so concurrent appends cannot corrupt edges (the insert itself
 * retries on seq unique-conflict when no transaction serializes appends).
 * Returns { appended, deduped, total, firstSeq }.
 */
export async function appendBatchItems(exec, { companyId, userId, batchId, items }) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('items must be a non-empty array');
  if (!items.every(isValidBatchItem)) {
    throw new Error('every item needs tool_name, args object and idempotency_key');
  }

  const attemptAppend = async (query) => {
    // Lock the header row when transactional: serializes concurrent appends
    // so the JS-assigned seqs below cannot collide. (FOR UPDATE on a plain
    // SELECT outside a transaction is a no-op lock — harmless.)
    const header = await query(
      `SELECT status, total_count FROM ai_job_batches
        WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid
        FOR UPDATE`,
      [batchId, companyId, userId],
    );
    if (header.length === 0) throw new Error('Batch not found');
    if (header[0].status !== 'draft') {
      throw new Error('لا يمكن الإلحاق بدفعة غير مسودة — الدفعة مختومة أو منفذة');
    }

    const index = await query(
      `SELECT seq, ref, idempotency_key FROM ai_job_items
        WHERE batch_id = $1::uuid AND company_id = $2::uuid ORDER BY seq ASC`,
      [batchId, companyId],
    );
    const existingKeys = new Set(index.map((r) => String(r.idempotency_key)));
    const refToSeq = new Map();
    let maxSeq = -1;
    for (const r of index) {
      const s = Number(r.seq);
      if (r.ref) refToSeq.set(String(r.ref), s);
      if (s > maxSeq) maxSeq = s;
    }
    const baseSeq = maxSeq + 1;

    // Dedupe (existing first, then within-call) BEFORE assigning seqs so the
    // kept rows are contiguous — ON CONFLICT below is only a backstop.
    const kept = [];
    const seenKeys = new Set(existingKeys);
    let deduped = 0;
    for (const it of items) {
      const key = String(it.idempotency_key).slice(0, 200);
      if (seenKeys.has(key)) { deduped++; continue; }
      seenKeys.add(key);
      kept.push(it);
    }
    if (kept.length === 0) {
      return { appended: 0, deduped, total: Number(header[0].total_count) || 0, firstSeq: baseSeq };
    }

    const localToSeq = new Map(kept.map((_, i) => [i, baseSeq + i]));
    kept.forEach((it, i) => {
      if (it.ref) refToSeq.set(String(it.ref).slice(0, 100), baseSeq + i);
    });
    const knownSeqs = new Set([
      ...index.map((r) => Number(r.seq)),
      ...kept.map((_, i) => baseSeq + i),
    ]);
    const edges = [];
    const rows = kept.map((it, i) => {
      const deps = resolveDepsToSeqs(itemDepsOf(it), {
        refToSeq, localToSeq, knownSeqs, selfSeq: baseSeq + i, index: i,
      });
      for (const d of deps) edges.push({ item_seq: baseSeq + i, depends_on_seq: d });
      return {
        seq: baseSeq + i,
        tool_name: it.tool_name,
        args: it.args,
        after_seq: it.after_seq === undefined ? null : it.after_seq,
        idempotency_key: it.idempotency_key,
        label: it.label ?? null,
        ref: it.ref ?? null,
      };
    });

    const inserted = await insertItemsChunked(query, batchId, companyId, rows);
    if (edges.length > 0) await insertDepsChunked(query, batchId, companyId, edges);
    if (inserted > 0) {
      await query(
        `UPDATE ai_job_batches SET total_count = total_count + $2, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $3::uuid AND user_id = $4::uuid`,
        [batchId, inserted, companyId, userId],
      );
    }
    const after = await query(
      `SELECT total_count FROM ai_job_batches WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid`,
      [batchId, companyId, userId],
    );
    return {
      appended: inserted,
      deduped,
      total: after.length ? Number(after[0].total_count) || 0 : baseSeq + inserted,
      firstSeq: baseSeq,
    };
  };

  // Retry whole-append on seq unique-conflict: two concurrent appends read
  // the same MAX(seq) and both try to claim baseSeq.. — the loser re-reads
  // the winner's rows and lands after them. Bounded (3 rounds) so a real
  // corruption surfaces instead of spinning.
  if (typeof exec.transaction === 'function') {
    return exec.transaction((txQuery) => attemptAppend(txQuery));
  }
  let lastErr;
  for (let round = 0; round < 3; round++) {
    try {
      return await attemptAppend(exec.query);
    } catch (err) {
      lastErr = err;
      if (!isSeqConflictError(err)) throw err;
    }
  }
  throw lastErr;
}

/**
 * Seal a draft: draft → pending (approved, runnable). Returns the staged
 * total and the plan-time expectedCount so the caller (commit tool) can
 * surface any shortfall BEFORE the worker starts — the card already showed
 * both numbers, this is the execute-time recheck.
 */
export async function commitBatch(exec, { companyId, userId, batchId }) {
  const rows = await exec.query(
    `UPDATE ai_job_batches
        SET status = 'pending', sealed_at = NOW(), updated_at = NOW()
      WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid
        AND status = 'draft'
      RETURNING total_count, expected_count`,
    [batchId, companyId, userId],
  );
  if (rows.length === 0) throw new Error('Batch not found or not a draft');
  return {
    batchId,
    total: Number(rows[0].total_count) || 0,
    expectedCount: rows[0].expected_count === null || rows[0].expected_count === undefined
      ? null
      : Number(rows[0].expected_count),
  };
}

// ------------------------------------------------------------------- claim

/**
 * Claim the next ready items (deps satisfied) and mark them running.
 * Eligibility (one gate, every transport): queued + attempts left + batch
 * pending/running + EVERY materialized dependency done (+ the legacy
 * after_seq belt for pre-0015 rows). The pending→running flip rides in the
 * same statement (electron's `bh` CTE) so claimed rows never sit under a
 * still-'pending' header. SKIP LOCKED keeps concurrent workers apart.
 * Round size stays capped at BATCH_CLAIM_CAP — internal scheduling within
 * the single batch (cancel responsiveness), never a split.
 */
export async function claimBatch(exec, { companyId, userId, batchId, limit, workerId }) {
  const take = Math.max(1, Math.min(Number(limit) || BATCH_CLAIM_CAP, BATCH_CLAIM_CAP));
  const wid = typeof workerId === 'string' && workerId ? String(workerId).slice(0, 64) : null;
  // Lease refresh for THIS worker's in-flight items (the old `touched`
  // CTE). Guarded by a plain JS boolean instead of "$n IS NOT NULL":
  // PGlite's extended-protocol inference cannot type a bare parameter in
  // IS NOT NULL ("could not determine data type of parameter $5") and one
  // statement shape must run identically on real PG and PGlite. When no
  // worker id is supplied the refresh is skipped; new claims still get an
  // unconditional 30-minute lease (only claimed_by is NULL) — safer than
  // the legacy NULL lease recoverBatch treats as expired.
  if (wid !== null) {
    await exec.query(
      `UPDATE ai_job_items SET claim_expires_at = NOW() + INTERVAL '30 minutes', updated_at = NOW()
        WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running' AND claimed_by = $3::varchar`,
      [batchId, companyId, wid],
    );
  }
  const rows = await exec.query(
    `WITH claimed AS (
       SELECT i.id FROM ai_job_items i
       WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND i.status = 'queued'
         AND i.attempts < $6
         AND NOT EXISTS (
           SELECT 1 FROM ai_job_item_deps d
           JOIN ai_job_items p ON p.batch_id = d.batch_id AND p.seq = d.depends_on_seq
           WHERE d.batch_id = $1::uuid AND d.item_seq = i.seq AND p.status <> 'done'
         )
         AND NOT EXISTS (
           SELECT 1 FROM ai_job_items p
           WHERE p.batch_id = $1::uuid AND p.seq = i.after_seq AND p.status <> 'done'
         )
         AND EXISTS (
           SELECT 1 FROM ai_job_batches b
           WHERE b.id = $1::uuid AND b.company_id = $2::uuid
             AND b.user_id = $4::uuid AND b.status IN ('pending', 'running')
         )
       ORDER BY i.seq LIMIT $3
       FOR UPDATE SKIP LOCKED
     ),
     updated AS (
       UPDATE ai_job_items u SET status = 'running', attempts = u.attempts + 1,
         claimed_by = $5::varchar,
         claim_expires_at = NOW() + INTERVAL '30 minutes',
         updated_at = NOW()
       FROM claimed WHERE u.id = claimed.id
       RETURNING u.id
     ),
     bh AS (
       UPDATE ai_job_batches SET status = 'running', updated_at = NOW()
       WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid AND status = 'pending'
       RETURNING id
     )
     SELECT i.id, i.seq, i.tool_name, i.args, i.after_seq, i.label, i.ref, i.attempts, i.idempotency_key
       FROM ai_job_items i JOIN updated ON updated.id = i.id
      ORDER BY i.seq`,
    // $5 carries the worker id into the claim UPDATE; claim_expires_at is
    // stamped unconditionally (wid===null only nulls claimed_by).
    // $6 is the attempts ceiling. Do NOT leave an unused parameter in
    // this list: PGlite cannot infer a type for a parameter the SQL
    // never references.
    [batchId, companyId, take, userId, wid, BATCH_MAX_ATTEMPTS],
  );
  return rows.map((r) => ({
    id: r.id,
    seq: Number(r.seq),
    toolName: r.tool_name,
    args: parseItemArgs(r.args),
    afterSeq: r.after_seq === null || r.after_seq === undefined ? null : Number(r.after_seq),
    label: r.label || null,
    ref: r.ref || null,
    resultData: null,
    status: 'running',
    lastError: null,
    errorCode: null,
    resultRef: null,
    attempts: Number(r.attempts) || 0,
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
  }));
}

// --------------------------------------------------------------- item ends

export async function itemDone(exec, { companyId, userId, batchId, itemId, resultRef, resultData }) {
  const shrunk = truncateScalarsForPersist(
    typeof resultData === 'string' ? parseJsonValue(resultData) : (resultData ?? null),
  );
  const raw = shrunk ? JSON.stringify(shrunk) : null;
  const resultJson = raw && raw.length <= RESULT_DATA_JSON_BUDGET ? raw : null;
  const rows = await exec.query(
    `WITH upd AS (
       UPDATE ai_job_items SET status = 'done', result_ref = $4, result_data = $6::jsonb, updated_at = NOW()
       WHERE id = $1::uuid AND batch_id = $2::uuid AND company_id = $3::uuid AND status = 'running'
       RETURNING id
     )
     UPDATE ai_job_batches b SET done_count = done_count + (SELECT COUNT(*) FROM upd), updated_at = NOW()
     WHERE b.id = $2::uuid AND b.company_id = $3::uuid AND b.user_id = $5::uuid
     RETURNING (SELECT COUNT(*) FROM upd) AS updated`,
    [itemId, batchId, companyId, typeof resultRef === 'string' ? resultRef.slice(0, 200) : null, userId, resultJson],
  );
  if (!rows.length || Number(rows[0].updated) === 0) {
    throw new Error('Item not found or not running');
  }
  const finalStatus = await finalizeBatch(exec.query, batchId, companyId, userId);
  return { finalStatus };
}

// Doomed-cascade edges: materialized deps UNION the legacy after_seq chain.
// One recursive CTE shape shared by itemFail and recoverBatch.
const DOOMED_EDGES = `
  SELECT i.seq FROM ai_job_items i
  JOIN doomed d ON i.batch_id = $5::uuid AND (
    i.after_seq = d.seq
    OR EXISTS (
      SELECT 1 FROM ai_job_item_deps dep
      WHERE dep.batch_id = $5::uuid AND dep.item_seq = i.seq AND dep.depends_on_seq = d.seq
    )
  )`;

export async function itemFail(exec, { companyId, userId, batchId, itemId, error, errorCode, retryable }) {
  const cur = await exec.query(
    `SELECT i.seq, i.attempts FROM ai_job_items i
       JOIN ai_job_batches b ON b.id = i.batch_id
      WHERE i.id = $1::uuid AND i.batch_id = $2::uuid AND i.company_id = $3::uuid
        AND b.user_id = $4::uuid AND i.status = 'running'`,
    [itemId, batchId, companyId, userId],
  );
  if (cur.length === 0) throw new Error('Item not found or not running');
  const attempts = Number(cur[0].attempts) || 0;
  const safeError = typeof error === 'string' ? error.slice(0, 2000) : 'خطأ غير معروف';
  const safeCode = typeof errorCode === 'string' ? errorCode.slice(0, 40) : null;

  if (retryable !== false && attempts < BATCH_MAX_ATTEMPTS) {
    await exec.query(
      `UPDATE ai_job_items SET status = 'queued', last_error = $2, error_code = $3, updated_at = NOW()
        WHERE id = $1::uuid AND company_id = $4::uuid`,
      [itemId, safeError, safeCode, companyId],
    );
    return { retried: true, attempts };
  }

  // Fail + doomed-skip + counters in ONE statement: a crash between the
  // fail UPDATE and the skip can no longer strand queued orphans behind a
  // failed parent that nothing can ever clean.
  const done = await exec.query(
    `WITH RECURSIVE failed AS (
       UPDATE ai_job_items SET status = 'failed', last_error = $2, error_code = $3, updated_at = NOW()
       WHERE id = $1::uuid AND company_id = $4::uuid AND status = 'running'
       RETURNING seq
     ),
     doomed(seq) AS (
       SELECT seq FROM ai_job_items WHERE batch_id = $5::uuid
         AND (after_seq IN (SELECT seq FROM failed)
              OR seq IN (SELECT item_seq FROM ai_job_item_deps
                          WHERE batch_id = $5::uuid AND depends_on_seq IN (SELECT seq FROM failed)))
       UNION
       ${DOOMED_EDGES}
     ),
     skipped AS (
       UPDATE ai_job_items SET status = 'skipped',
         last_error = 'تخطي: فشل عنصر يعتمد عليه', updated_at = NOW()
       WHERE batch_id = $5::uuid AND company_id = $4::uuid AND status = 'queued'
         AND seq IN (SELECT seq FROM doomed)
       RETURNING seq
     ),
     cnt AS (
       UPDATE ai_job_batches SET failed_count = failed_count + (SELECT COUNT(*) FROM failed),
         skipped_count = skipped_count + (SELECT COUNT(*) FROM skipped), updated_at = NOW()
       WHERE id = $5::uuid AND company_id = $4::uuid AND user_id = $6::uuid
     )
     SELECT (SELECT COUNT(*) FROM failed) AS failed_n, (SELECT COUNT(*) FROM skipped) AS skipped_n`,
    [itemId, safeError, safeCode, companyId, batchId, userId],
  );
  const failedN = Number(done[0]?.failed_n || 0);
  const skippedN = Number(done[0]?.skipped_n || 0);
  if (failedN === 0) throw new Error('Item not found or not running');
  const finalStatus = await finalizeBatch(exec.query, batchId, companyId, userId);
  return { retried: false, skipped: skippedN, finalStatus };
}

// ------------------------------------------------------------ header ops

const SET_STATUS_ALLOWED = {
  paused: ['pending', 'running'],
  running: ['paused'],
  cancelled: ['pending', 'running', 'paused'],
};

export async function setBatchStatus(exec, { companyId, userId, batchId, status }) {
  const allowed = SET_STATUS_ALLOWED[status];
  if (!allowed) throw new Error('status must be paused, running or cancelled');
  const upd = await exec.query(
    `UPDATE ai_job_batches SET status = $3, updated_at = NOW()
      WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
        AND status = ANY ($5)
      RETURNING status`,
    [batchId, companyId, status, userId, allowed],
  );
  if (upd.length === 0) throw new Error('Batch not found or transition not allowed');
  let skipped = 0;
  if (status === 'cancelled') {
    // Park QUEUED items only — running items belong to a live worker's
    // in-flight chunk and finish honestly via itemDone/itemFail.
    const res = await exec.query(
      `UPDATE ai_job_items SET status = 'skipped',
         last_error = 'تخطي: أُلغيت الدفعة', updated_at = NOW()
       WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'queued'
       RETURNING seq`,
      [batchId, companyId],
    );
    skipped = res.length;
    await exec.query(
      `UPDATE ai_job_batches SET skipped_count = skipped_count + $2, updated_at = NOW()
        WHERE id = $1::uuid AND company_id = $3::uuid`,
      [batchId, skipped, companyId],
    );
  }
  return { status, skipped };
}

export async function clearQueue(exec, { companyId, userId }) {
  const cleared = await exec.query(
    `WITH live AS (
       UPDATE ai_job_batches SET status = 'cancelled', updated_at = NOW()
       WHERE company_id = $1::uuid AND user_id = $2::uuid AND status IN ('pending', 'running', 'paused')
       RETURNING id
     ),
     parked AS (
       UPDATE ai_job_items SET status = 'skipped',
         last_error = 'تخطي: صُفّر الطابور العام', updated_at = NOW()
       WHERE batch_id IN (SELECT id FROM live) AND company_id = $1::uuid AND status = 'queued'
       RETURNING batch_id
     ),
     bump AS (
       UPDATE ai_job_batches b SET skipped_count = skipped_count + c.n, updated_at = NOW()
       FROM (SELECT batch_id, COUNT(*) AS n FROM parked GROUP BY batch_id) c
       WHERE b.id = c.batch_id
       RETURNING b.id
     )
     SELECT (SELECT COUNT(*) FROM live) AS cancelled, (SELECT COUNT(*) FROM parked) AS skipped`,
    [companyId, userId],
  );
  const stuck = await exec.query(
    `UPDATE ai_job_batches SET status = 'cancelled', updated_at = NOW()
      WHERE company_id = $1::uuid AND user_id = $2::uuid AND status = 'partial'
      RETURNING id`,
    [companyId, userId],
  );
  return {
    cancelled: Number(cleared[0]?.cancelled || 0),
    skipped: Number(cleared[0]?.skipped || 0),
    cleared: stuck.length,
  };
}

/**
 * Crash recovery: items stuck 'running' under EXPIRED leases belong to a
 * dead worker — FAILED, never silently requeued (a half-executed financial
 * write must never run twice); dependents skip via the standard cascade.
 */
export async function recoverBatch(exec, { companyId, userId, batchId }) {
  const res = await exec.query(
    `WITH RECURSIVE stale AS (
       UPDATE ai_job_items SET status = 'failed',
         last_error = 'توقف التنفيذ — انقطع الـ worker (تعطل الجلسة أو إغلاق التطبيق)',
         error_code = 'INTERRUPTED', updated_at = NOW()
       WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
         AND (claim_expires_at IS NULL OR claim_expires_at < NOW())
       RETURNING seq
     ),
     doomed(seq) AS (
       SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid
         AND (after_seq IN (SELECT seq FROM stale)
              OR seq IN (SELECT item_seq FROM ai_job_item_deps
                          WHERE batch_id = $1::uuid AND depends_on_seq IN (SELECT seq FROM stale)))
       UNION
       SELECT i.seq FROM ai_job_items i
       JOIN doomed d ON i.batch_id = $1::uuid AND (
         i.after_seq = d.seq
         OR EXISTS (
           SELECT 1 FROM ai_job_item_deps dep
           WHERE dep.batch_id = $1::uuid AND dep.item_seq = i.seq AND dep.depends_on_seq = d.seq
         )
       )
     ),
     skipped AS (
       UPDATE ai_job_items SET status = 'skipped',
         last_error = 'تخطي: توقف عنصر يعتمد عليه', updated_at = NOW()
       WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'queued'
         AND seq IN (SELECT seq FROM doomed)
       RETURNING seq
     )
     UPDATE ai_job_batches b
        SET failed_count = failed_count + (SELECT COUNT(*) FROM stale),
            skipped_count = skipped_count + (SELECT COUNT(*) FROM skipped),
            updated_at = NOW()
      WHERE b.id = $1::uuid AND b.company_id = $2::uuid AND b.user_id = $3::uuid
        AND b.status IN ('pending', 'running', 'paused')
      RETURNING (SELECT COUNT(*) FROM stale) AS failed,
                (SELECT COUNT(*) FROM skipped) AS skipped`,
    [batchId, companyId, userId],
  );
  const row = res[0] || { failed: '0', skipped: '0' };
  const finalStatus = await finalizeBatch(exec.query, batchId, companyId, userId);
  return {
    recoveredFailed: Number(row.failed) || 0,
    recoveredSkipped: Number(row.skipped) || 0,
    finalStatus,
  };
}

/**
 * Requeue failed items (attempts reset) and reverse the doomed cascade:
 * un-skip skipped items whose every dependency now resolves to
 * done/queued/revived. The claim gate re-verifies deps at execution time,
 * so an optimistic revive can never execute out of order — it can only
 * become claimable early and wait visibly as queued.
 */
export async function retryFailedBatch(exec, { companyId, userId, batchId }) {
  const requeued = await exec.query(
    `UPDATE ai_job_items SET status = 'queued', attempts = 0,
       last_error = NULL, error_code = NULL, updated_at = NOW()
     WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'failed'
     RETURNING seq`,
    [batchId, companyId],
  );
  if (requeued.length === 0) throw new Error('No failed items to retry');
  const unskipped = await exec.query(
    `WITH RECURSIVE revived(seq) AS (
       SELECT i.seq FROM ai_job_items i
       WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND i.status = 'skipped'
         AND NOT EXISTS (
           SELECT 1 FROM ai_job_item_deps d
           JOIN ai_job_items p ON p.batch_id = d.batch_id AND p.seq = d.depends_on_seq
           WHERE d.batch_id = $1::uuid AND d.item_seq = i.seq AND p.status NOT IN ('done', 'queued')
         )
         AND NOT EXISTS (
           SELECT 1 FROM ai_job_items p
           WHERE p.batch_id = $1::uuid AND p.seq = i.after_seq AND p.status NOT IN ('done', 'queued')
         )
       UNION
       SELECT i.seq FROM ai_job_items i
       JOIN revived r ON i.batch_id = $1::uuid AND (
         i.after_seq = r.seq
         OR EXISTS (
           SELECT 1 FROM ai_job_item_deps dep
           WHERE dep.batch_id = $1::uuid AND dep.item_seq = i.seq AND dep.depends_on_seq = r.seq
         )
       )
       WHERE i.company_id = $2::uuid AND i.status = 'skipped'
     )
     UPDATE ai_job_items SET status = 'queued', attempts = 0,
       last_error = NULL, error_code = NULL, updated_at = NOW()
     WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'skipped'
       AND seq IN (SELECT seq FROM revived)
     RETURNING seq`,
    [batchId, companyId],
  );
  await exec.query(
    `UPDATE ai_job_batches SET status = 'running',
       failed_count = failed_count - $2, skipped_count = skipped_count - $3, updated_at = NOW()
     WHERE id = $1::uuid AND company_id = $4::uuid AND user_id = $5::uuid
       AND status IN ('partial', 'paused')`,
    [batchId, requeued.length, unskipped.length, companyId, userId],
  );
  return { requeued: requeued.length, unskipped: unskipped.length };
}

/**
 * Release claimed-but-unstarted items back to `queued` WITHOUT burning an
 * attempt (cooperative stop). Scoped to OUR workerId — a concurrent live
 * worker's leases are never touched. Cap 500/call (the renderer chunks its
 * releases) — was 10 when claims were the only thing believed to be small.
 */
export async function releaseBatchItems(exec, { companyId, userId, batchId, workerId, itemIds }) {
  const ids = Array.isArray(itemIds) ? itemIds.filter((x) => typeof x === 'string' && x) : [];
  if (ids.length === 0) return { released: 0 };
  if (ids.length > 500) throw new Error('too many itemIds');
  const inList = ids.map((_, i) => `$${i + 5}::uuid`).join(', ');
  const res = await exec.query(
    `UPDATE ai_job_items SET status = 'queued', claimed_by = NULL,
       claim_expires_at = NULL, updated_at = NOW()
     WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
       AND claimed_by = $4::varchar
       AND id IN (${inList})
       AND EXISTS (
         SELECT 1 FROM ai_job_batches b
         WHERE b.id = $1::uuid AND b.company_id = $2::uuid AND b.user_id = $3::uuid
       )
     RETURNING id`,
    [batchId, companyId, userId, typeof workerId === 'string' ? workerId.slice(0, 64) : null, ...ids],
  );
  return { released: res.length };
}

// ------------------------------------------------------------------- reads

function mapHeader(h) {
  return {
    id: h.id,
    kind: h.kind,
    title: h.title,
    totalCount: Number(h.total_count) || 0,
    doneCount: Number(h.done_count) || 0,
    failedCount: Number(h.failed_count) || 0,
    skippedCount: Number(h.skipped_count) || 0,
    status: h.status,
    expectedCount: h.expected_count === null || h.expected_count === undefined ? null : Number(h.expected_count),
    requestHash: h.request_hash || null,
    // Phase-24: NULL (legacy) reads false — fail-closed.
    postRequested: h.post_requested === true,
    createdAt: h.created_at,
    updatedAt: h.updated_at,
  };
}

export async function getBatch(exec, { companyId, userId, batchId }) {
  const header = await exec.query(
    `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
            status, expected_count, request_hash, post_requested, created_at, updated_at
       FROM ai_job_batches
      WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid`,
    [batchId, companyId, userId],
  );
  if (header.length === 0) throw new Error('Batch not found');
  const items = await exec.query(
    `SELECT id, seq, tool_name, args, after_seq, label, ref, status, attempts,
            last_error, error_code, result_ref, result_data, idempotency_key
       FROM ai_job_items
      WHERE batch_id = $1::uuid AND company_id = $2::uuid
      ORDER BY seq ASC`,
    [batchId, companyId],
  );
  return {
    ...mapHeader(header[0]),
    items: items.map((r) => ({
      id: r.id,
      seq: Number(r.seq),
      toolName: r.tool_name,
      args: parseItemArgs(r.args),
      afterSeq: r.after_seq === null || r.after_seq === undefined ? null : Number(r.after_seq),
      label: r.label || null,
      ref: r.ref || null,
      status: r.status,
      attempts: Number(r.attempts) || 0,
      lastError: r.last_error,
      errorCode: r.error_code,
      resultRef: r.result_ref,
      resultData: parseResultData(r.result_data),
      idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    })),
  };
}

export async function listBatches(exec, { companyId, userId, status }) {
  const params = [companyId, userId];
  let where = 'WHERE company_id = $1::uuid AND user_id = $2::uuid';
  if (typeof status === 'string' && status) {
    params.push(status.slice(0, 20));
    where += ' AND status = $3';
  }
  const rows = await exec.query(
    `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
            status, expected_count, request_hash, post_requested, created_at, updated_at
       FROM ai_job_batches ${where}
      ORDER BY updated_at DESC
      LIMIT 20`,
    params,
  );
  return rows.map(mapHeader);
}

/**
 * Cross-batch twin lookup for the re-entry guard: an item with the same
 * idempotency key already DONE inside another batch that originated from
 * the SAME user request (request_hash). Scoped by company; the worker
 * skips execution (honest DUPLICATE_DONE failure) instead of writing the
 * financial document a second time. Returns { batchId, seq } or null.
 */
export async function findDoneTwin(exec, { companyId, requestHash, idempotencyKey, excludeBatchId }) {
  if (!requestHash || !idempotencyKey) return null;
  const rows = await exec.query(
    `SELECT i.batch_id, i.seq
       FROM ai_job_items i
       JOIN ai_job_batches b ON b.id = i.batch_id
      WHERE i.company_id = $1::uuid AND i.idempotency_key = $2
        AND i.status = 'done'
        AND b.request_hash = $3 AND b.id <> $4::uuid
      ORDER BY i.updated_at DESC
      LIMIT 1`,
    [companyId, String(idempotencyKey).slice(0, 200), String(requestHash).slice(0, 64), excludeBatchId],
  );
  if (rows.length === 0) return null;
  return { batchId: rows[0].batch_id, seq: Number(rows[0].seq) };
}
