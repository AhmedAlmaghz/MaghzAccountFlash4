import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { safeUserId } from '@/core/utils/userIdValidator';
import { splitPagedRpcRows } from '@/core/utils/pagedRpc';
import { validateInput, idCompanySchema, companyIdSchema, createEmployeeSchema } from '@/core/utils/validation';
import { clampPageArgs, paginatedResult, type PaginatedQueryResult } from '@/core/utils/pagination';
import { getNextDocumentNumber } from '@/core/api';
import { runTransaction, buildJournalEntryStatement, type TxStatement } from '@/core/database/tx';
import { getDefaultAccountId } from '@/core/utils/journalEntryGenerator';
import { logAudit } from '@/core/utils/auditLogger';
import { toDateString } from '@/core/utils/mapPgRow';
import { localToday } from '@/core/utils/date';
import {
  buildPolicy, computeLeaveDays, computeLeaveDaysInYear, computePayableDaysInPeriod, daysInMonth,
  leavesOverlap, computeLeaveBalance, computePayroll,
  computeEos, deriveAttendance,
  type HrPolicy, type PayrollComponentRule, type ComputedPayroll, type LeaveBalance, type PayrollLineInput,
} from './payrollEngine';
import type { Employee, AttendanceRecord, PayrollRun, PayrollLine, Leave, EndOfService, Department, PayrollComponent } from './types';

// ─── Input DTOs (server-computed fields are NOT accepted from callers) ──────

/** createLeave input — days/status are derived server-side (days ignored if sent). */
export interface CreateLeaveInput {
  companyId: string;
  employeeId: string;
  leaveType: Leave['leaveType'];
  startDate: string;
  endDate: string;
  reason?: string;
  status?: 'pending';
}

/** createPayrollRun input — server recomputes every line; only employeeId (+ optional overrides) matter. */
export interface CreatePayrollRunInput {
  companyId: string;
  month: number;
  year: number;
  status: 'draft' | 'posted';
  /** Free-text note stored on the run (payroll_runs.notes — migration 0016). */
  notes?: string;
  /** Optional per-employee allowance/deduction adjustments (extra on top of components). */
  lines: Array<Pick<PayrollLine, 'employeeId'> & Partial<Pick<PayrollLine, 'allowances' | 'deductions'>>>;
}

/** createEndOfService input — serviceYears/lastSalary/eosAmount are computed server-side. */
export interface CreateEndOfServiceInput {
  companyId: string;
  employeeId: string;
  terminationDate: string;
  reason: EndOfService['reason'];
  status?: 'draft';
  notes?: string;
}


// Typed RPC bridge for HR (Phase 4 slice 9). In Electron the renderer sends a
// structured payload and the main process derives `company_id` + audit
// `user_id` from the authenticated session. The fallback path (PGlite / e2e)
// still uses `adapter.query` with explicit `company_id = $N` filters.
// NOTE: the live schema has no `updated_at` column on attendance / leaves /
// payroll_runs — both paths omit it there (employees / end_of_service do have
// it, so those keep `updated_at = NOW()`).
type RpcEnvelope = { success: boolean; rows?: Record<string, unknown>[]; error?: string };

async function invokeHrRpc(method: string, payload: Record<string, unknown> = {}): Promise<RpcEnvelope> {
  const hr = (typeof window !== 'undefined' && window.electronDB?.hr) as
    | Record<string, ((p: Record<string, unknown>) => Promise<RpcEnvelope>) | undefined>
    | undefined;
  const fn = hr?.[method];
  if (!fn) return { success: false, error: 'RPC unavailable' };
  try {
    // `call(hr, ...)` preserves the surface object as `this` so the e2e
    // shim handlers (which call `this._cid()`) resolve the company id.
    return await fn.call(hr, payload);
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function parseJsonLines(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

// ─── Policy & component loaders (work on BOTH environments via adapter.query) ──

async function loadHrPolicy(companyId: string): Promise<HrPolicy> {
  // Phase-70: typed read on desktop. A failed lookup degrades to the
  // default policy exactly like the raw path (rows absent → defaults).
  if (isElectronPg()) {
    const res = await invokeHrRpc('getHrPolicySettings');
    const rows: Record<string, unknown> = {};
    for (const r of res.success ? (res.rows || []) : []) rows[String(r.key)] = r.value;
    return buildPolicy(rows);
  }
  const adapter = await getDbAdapter();
  const res = await adapter.query<{ key: string; value: string }>(
    `SELECT key, value FROM settings WHERE company_id = $1::uuid AND key LIKE 'hr.%'`,
    [companyId],
  );
  const rows: Record<string, unknown> = {};
  for (const r of res.rows || []) rows[r.key] = r.value;
  return buildPolicy(rows);
}

async function loadPayrollComponents(companyId: string): Promise<PayrollComponentRule[]> {
  // Phase-70: typed read on desktop.
  if (isElectronPg()) {
    const res = await invokeHrRpc('getActivePayrollComponents');
    return (res.success ? (res.rows || []) : []).map((r: Record<string, unknown>) => ({
      code: String(r.code),
      nameAr: String(r.name_ar || r.code),
      type: String(r.type) as PayrollComponentRule['type'],
      calculationMethod: String(r.calculation_method) as PayrollComponentRule['calculationMethod'],
      defaultAmount: Number(r.default_amount) || 0,
    }));
  }
  const adapter = await getDbAdapter();
  const res = await adapter.query(
    `SELECT code, name_ar, type, calculation_method, default_amount
       FROM payroll_components
      WHERE company_id = $1::uuid AND is_active = true
      ORDER BY type, code`,
    [companyId],
  );
  return (res.rows || []).map((r: Record<string, unknown>) => ({
    code: String(r.code),
    nameAr: String(r.name_ar || r.code),
    type: String(r.type) as PayrollComponentRule['type'],
    calculationMethod: String(r.calculation_method) as PayrollComponentRule['calculationMethod'],
    defaultAmount: Number(r.default_amount) || 0,
  }));
}

/**
 * YYYY-MM-DD for any date-like DB value. pg returns `date` columns as Date
 * objects in some paths — String(date) is locale text ("Mon Aug 31 2026…")
 * which silently breaks every slice(0,10) consumer downstream (leave-day
 * math, EOS service years, employee hire dates). ALWAYS route date columns
 * through here instead of String(...).slice(0,10).
 */
function dateOnly(v: unknown): string {
  return toDateString(v) ?? '';
}

function periodRange(year: number, month: number): { start: string; end: string; days: number } {
  const days = daysInMonth(year, month);
  const mm = String(month).padStart(2, '0');
  return { start: `${year}-${mm}-01`, end: `${year}-${mm}-${String(days).padStart(2, '0')}`, days };
}

/**
 * Approved + pending days of a leave type for an employee within a calendar
 * year. A leave spanning New Year contributes only its in-year portion —
 * SUM(days) grouped by start year charged the whole leave to year one.
 */
async function getUsedLeaveDays(companyId: string, employeeId: string, leaveType: string, year: number): Promise<number> {
  // Phase-70: typed read on desktop.
  if (isElectronPg()) {
    const res = await invokeHrRpc('getUsedLeaveDays', { employeeId, leaveType, year });
    return Number(res.rows?.[0]?.total || 0);
  }
  const adapter = await getDbAdapter();
  const res = await adapter.query<{ total: string | number }>(
    `SELECT COALESCE(SUM(LEAST(end_date, $5::date) - GREATEST(start_date, $4::date) + 1), 0) AS total FROM leaves
      WHERE company_id = $1::uuid AND employee_id = $2::uuid AND type = $3
        AND status IN ('pending', 'approved')
        AND start_date <= $5::date AND end_date >= $4::date`,
    [companyId, employeeId, leaveType, `${year}-01-01`, `${year}-12-31`],
  );
  return Number(res.rows?.[0]?.total || 0);
}

interface PayrollEmployeeSourceRow {
  id: string;
  full_name?: string;
  base_salary?: string | number;
  hire_date?: unknown;
  termination_date?: unknown;
}

/**
 * Approved unpaid-leave days + absent days per employee inside the period —
 * the input to the engine's absence deduction. Both queries use GROUP BY 1
 * (employee_id is the first select column) so the figures stay unambiguous.
 */
async function loadPeriodUnpaidDays(
  companyId: string,
  empIds: string[],
  month: number,
  year: number,
  policy: HrPolicy,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!policy.deductUnpaidAndAbsent || empIds.length === 0) return result;
  const { start, end } = periodRange(year, month);
  // Phase-70: one combined typed read on desktop (unpaid-leave days +
  // absent count unioned and re-grouped — the same sums the two raw
  // queries below added together).
  if (isElectronPg()) {
    const res = await invokeHrRpc('getPeriodUnpaidDays', { employeeIds: empIds, start, end });
    if (res.success) {
      for (const r of res.rows || []) {
        const id = String(r.employee_id);
        result.set(id, (result.get(id) || 0) + (Number(r.total) || 0));
      }
    }
    return result;
  }
  const adapter = await getDbAdapter();
  const unpaid = await adapter.query<Record<string, unknown>>(
    `SELECT employee_id, COALESCE(SUM(LEAST(end_date, $4::date) - GREATEST(start_date, $3::date) + 1), 0) AS total
       FROM leaves
      WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[]) AND type = 'unpaid' AND status = 'approved'
        AND start_date <= $4::date AND end_date >= $3::date
      GROUP BY 1`,
    [companyId, empIds, start, end],
  );
  const absent = await adapter.query<Record<string, unknown>>(
    `SELECT employee_id, COUNT(*)::int AS total FROM attendance
      WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[]) AND status = 'absent'
        AND date >= $3::date AND date <= $4::date
      GROUP BY 1`,
    [companyId, empIds, start, end],
  );
  for (const r of [...(unpaid.rows || []), ...(absent.rows || [])] as Array<Record<string, unknown>>) {
    const id = String(r.employee_id);
    result.set(id, (result.get(id) || 0) + (Number(r.total) || 0));
  }
  return result;
}

/**
 * The ONE payroll-input builder shared by preview and create: employee
 * cards + period overtime (attendance) + proration window + unpaid/absent
 * days. Preview and creation can never diverge again.
 */
async function buildPayrollInputs(
  companyId: string,
  employees: PayrollEmployeeSourceRow[],
  month: number,
  year: number,
  policy: HrPolicy,
): Promise<PayrollLineInput[]> {
  const adapter = await getDbAdapter();
  const empIds = employees.map((e) => String(e.id));
  const { days: periodDays } = periodRange(year, month);
  // Phase-70: desktop overtime via one typed read; the tail (unpaid
  // days + employee mapping) is identical to the fallback's.
  if (isElectronPg()) {
    const otByEmp = new Map<string, number>();
    if (empIds.length > 0) {
      const r = await invokeHrRpc('getPeriodOvertime', { employeeIds: empIds, month, year });
      if (r.success) {
        for (const row of r.rows || []) otByEmp.set(String(row.employee_id), Number(row.total) || 0);
      }
    }
    const unpaidByEmp = await loadPeriodUnpaidDays(companyId, empIds, month, year, policy);
    return employees.map((e) => {
      const hireDate = e.hire_date !== undefined && e.hire_date !== null ? dateOnly(e.hire_date) : undefined;
      const terminationDate = e.termination_date ? dateOnly(e.termination_date) : undefined;
      const payableDays = computePayableDaysInPeriod(hireDate || null, terminationDate || null, year, month);
      return {
        employeeId: String(e.id),
        employeeName: e.full_name ? String(e.full_name) : undefined,
        baseSalary: Number(e.base_salary) || 0,
        overtimeHours: otByEmp.get(String(e.id)) ?? 0,
        payableDays,
        periodDays,
        unpaidDays: Math.min(payableDays, unpaidByEmp.get(String(e.id)) || 0),
      };
    });
  }
  const otRes = empIds.length > 0
    ? await adapter.query<{ employee_id: string; total: string | number }>(
        `SELECT employee_id, COALESCE(SUM(overtime_hours), 0) AS total FROM attendance
          WHERE company_id = $1::uuid AND employee_id = ANY($2::uuid[])
            AND EXTRACT(MONTH FROM date) = $3 AND EXTRACT(YEAR FROM date) = $4
          GROUP BY employee_id`,
        [companyId, empIds, month, year],
      )
    : { rows: [] as Array<{ employee_id: string; total: string | number }> };
  const otByEmp = new Map((otRes.rows || []).map((r) => [String(r.employee_id), Number(r.total) || 0]));
  const unpaidByEmp = await loadPeriodUnpaidDays(companyId, empIds, month, year, policy);
  return employees.map((e) => {
    const hireDate = e.hire_date !== undefined && e.hire_date !== null ? dateOnly(e.hire_date) : undefined;
    const terminationDate = e.termination_date ? dateOnly(e.termination_date) : undefined;
    const payableDays = computePayableDaysInPeriod(hireDate || null, terminationDate || null, year, month);
    return {
      employeeId: String(e.id),
      employeeName: e.full_name ? String(e.full_name) : undefined,
      baseSalary: Number(e.base_salary) || 0,
      overtimeHours: otByEmp.get(String(e.id)) ?? 0,
      payableDays,
      periodDays,
      unpaidDays: Math.min(payableDays, unpaidByEmp.get(String(e.id)) || 0),
    };
  });
}

/** Resolve a default-account id by function key (default_accounts → code fallback). */
async function resolveHrAccountId(companyId: string, functionKey: string, fallbackCode: string): Promise<string | null> {
  // Phase-70: one typed UNION read on desktop (default_accounts first,
  // then the chart-of-accounts code fallback — same precedence).
  if (isElectronPg()) {
    const res = await invokeHrRpc('resolveHrAccount', { functionKey, fallbackCode });
    if (!res.success) return null;
    return (res.rows?.[0]?.id as string | undefined) || null;
  }
  const adapter = await getDbAdapter();
  const da = await adapter.query<{ account_id: string }>(
    `SELECT account_id FROM default_accounts WHERE company_id = $1::uuid AND function_key = $2`,
    [companyId, functionKey],
  );
  const acc = da.rows?.[0]?.account_id
    ? null
    : await adapter.query<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1::uuid AND code = $2 LIMIT 1`,
        [companyId, fallbackCode],
      );
  return da.rows?.[0]?.account_id || acc?.rows?.[0]?.id || null;
}

export const hrApi = {
  // ─── Employees ────────────────────────────────────────────────────────────
  async getEmployees(companyId: string): Promise<{ success: boolean; data?: Employee[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getEmployees');
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapEmployeeRow(r)) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT e.*, d.name as department_name FROM employees e LEFT JOIN departments d ON e.department_id = d.id WHERE e.company_id = $1 ORDER BY e.full_name`,
        [companyId]
      );
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapEmployeeRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getEmployeesPaginated(
    companyId: string,
    page: number,
    pageSize: number,
    filters?: { isActive?: boolean; departmentId?: string; search?: string }
  ): Promise<PaginatedQueryResult<Employee>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeHrRpc('getEmployeesPaginated', {
          page: p,
          pageSize: ps,
          isActive: filters?.isActive ?? null,
          departmentId: filters?.departmentId ?? null,
          search: filters?.search ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const items = rows.map((r: Record<string, unknown>) => mapEmployeeRow(r));
        return { success: true, data: paginatedResult(items, total, p, ps) };
      }
      const adapter = await getDbAdapter();
      const { offset } = clampPageArgs(page, pageSize);

      const conditions: string[] = ['e.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.isActive !== undefined) {
        params.push(filters.isActive);
        conditions.push(`e.is_active = $${params.length}`);
      }
      if (filters?.departmentId) {
        params.push(filters.departmentId);
        conditions.push(`e.department_id = $${params.length}`);
      }
      if (filters?.search) {
        // Escape LIKE wildcards so "100%" searches literally, not as a pattern.
        const term = filters.search.replace(/[%_\\]/g, '\\$&');
        params.push(`%${term}%`);
        conditions.push(`(e.full_name ILIKE $${params.length} OR e.employee_number ILIKE $${params.length} OR e.email ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM employees e WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps);
      params.push(offset);
      const limitIdx = params.length - 1;
      const offsetIdx = params.length;

      const dataResult = await adapter.query(
        `SELECT e.*, d.name as department_name
         FROM employees e LEFT JOIN departments d ON e.department_id = d.id
         WHERE ${where}
         ORDER BY e.full_name
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((r: Record<string, unknown>) => mapEmployeeRow(r));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getEmployeeById(id: string, companyId: string): Promise<{ success: boolean; data?: Employee; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getEmployeeById', { id });
        if (result.success && result.rows?.[0]) return { success: true, data: mapEmployeeRow(result.rows[0]) };
        return { success: false, error: result.error || 'Not found' };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query('SELECT e.*, d.name as department_name FROM employees e LEFT JOIN departments d ON e.department_id = d.id WHERE e.id = $1 AND e.company_id = $2 LIMIT 1', [id, companyId]);
      if (result.success && result.rows?.[0]) return { success: true, data: mapEmployeeRow(result.rows[0]) };
      return { success: false, error: result.error || 'Not found' };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createEmployee(data: Omit<Employee, 'id'>, _userId?: string): Promise<{ success: boolean; id?: string; error?: string; warning?: string }> {
    try {
      const validation = validateInput(createEmployeeSchema, data);
      if (!validation.success) return { success: false, error: validation.error };
      // Explicit guards (the schema is the first line, these hold even when a
      // caller reaches the API through a path that skips schema validation).
      if (!data.hireDate) return { success: false, error: 'تاريخ التعيين مطلوب.' };
      if (data.baseSalary !== undefined && data.baseSalary !== null && (!Number.isFinite(Number(data.baseSalary)) || Number(data.baseSalary) < 0)) {
        return { success: false, error: 'الراتب الأساسي لا يمكن أن يكون سالباً.' };
      }
      if (data.openingBalance !== undefined && data.openingBalance !== null && (!Number.isFinite(Number(data.openingBalance)) || Number(data.openingBalance) < 0)) {
        return { success: false, error: 'السلفة الافتتاحية لا يمكن أن تكون سالبة.' };
      }
      if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
        return { success: false, error: 'بريد إلكتروني غير صحيح.' };
      }
      if (data.terminationDate && dateOnly(data.terminationDate) < dateOnly(data.hireDate)) {
        return { success: false, error: 'تاريخ نهاية الخدمة قبل تاريخ التعيين.' };
      }

      // توليد رقم موظف تلقائي إذا لم يتم تمريره
      let employeeData = data;
      if (!data.employeeNumber) {
        const seq = await getNextDocumentNumber(data.companyId, 'employee');
        if (seq.success && seq.number) {
          employeeData = { ...data, employeeNumber: seq.number };
        }
      }

      if (isElectronPg()) {
        const result = await invokeHrRpc('createEmployee', {
          employeeNumber: employeeData.employeeNumber,
          fullName: employeeData.fullName,
          nationalId: employeeData.nationalId ?? null,
          phone: employeeData.phone ?? null,
          email: employeeData.email ?? null,
          address: employeeData.address ?? null,
          departmentId: employeeData.departmentId ?? null,
          position: employeeData.position ?? null,
          grade: employeeData.grade ?? null,
          hireDate: employeeData.hireDate,
          terminationDate: employeeData.terminationDate ?? null,
          baseSalary: employeeData.baseSalary ?? 0,
          isActive: employeeData.isActive ?? true,
          photoUrl: employeeData.photoUrl ?? null,
          attachments: employeeData.attachments ?? null,
        });
        if (result.success && result.rows?.[0]) {
          const employeeId = String(result.rows[0].id);
          // Opening balance (employee advance): Dr Advances / Cr Opening Equity.
          // The posting result was DISCARDED — a failed advance entry left an
          // employee whose card and the ledger disagree, with plain success
          // reported. Reported as a warning instead.
          const opening = Number(employeeData.openingBalance) || 0;
          if (opening > 0 && !employeeData.openingBalancePosted) {
            const { postEmployeeOpening } = await import('@/core/utils/openingBalance');
            const posted = await postEmployeeOpening(data.companyId, { id: employeeId, name: employeeData.fullName, amount: opening });
            if (posted && posted.success === false) {
              return { success: true, id: employeeId, warning: `تعذّر ترحيل سلفة الموظف الافتتاحية: ${posted.error || 'سبب غير معروف'}` };
            }
          }
          return { success: true, id: employeeId };
        }
        return { success: false, error: result.error };
      }

      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `INSERT INTO employees (company_id, employee_number, full_name, national_id, phone, email, address, department_id, position, grade, hire_date, termination_date, base_salary, is_active, photo_url, attachments, created_by, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [employeeData.companyId, employeeData.employeeNumber, employeeData.fullName, employeeData.nationalId, employeeData.phone, employeeData.email, employeeData.address, employeeData.departmentId, employeeData.position, employeeData.grade, employeeData.hireDate, employeeData.terminationDate, employeeData.baseSalary, employeeData.isActive, employeeData.photoUrl, employeeData.attachments ? JSON.stringify(employeeData.attachments) : null, safeUserId(_userId), safeUserId(_userId)]
      );
      if (result.success && result.rows?.[0]) {
        const employeeId = String(result.rows[0].id);
        const opening = Number(employeeData.openingBalance) || 0;
        if (opening > 0 && !employeeData.openingBalancePosted) {
          const { postEmployeeOpening } = await import('@/core/utils/openingBalance');
          const posted = await postEmployeeOpening(data.companyId, { id: employeeId, name: employeeData.fullName, amount: opening });
          if (posted && posted.success === false) {
            return { success: true, id: employeeId, warning: `تعذّر ترحيل سلفة الموظف الافتتاحية: ${posted.error || 'سبب غير معروف'}` };
          }
        }
        return { success: true, id: employeeId };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateEmployee(id: string, companyId: string, data: Partial<Omit<Employee, 'id' | 'companyId'>>, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (data.baseSalary !== undefined && (!Number.isFinite(Number(data.baseSalary)) || Number(data.baseSalary) < 0)) {
        return { success: false, error: 'الراتب الأساسي لا يمكن أن يكون سالباً.' };
      }
      if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
        return { success: false, error: 'بريد إلكتروني غير صحيح.' };
      }
      if (data.hireDate && data.terminationDate && dateOnly(data.terminationDate) < dateOnly(data.hireDate)) {
        return { success: false, error: 'تاريخ نهاية الخدمة قبل تاريخ التعيين.' };
      }
      if (isElectronPg()) {
        const result = await invokeHrRpc('updateEmployee', {
          id,
          ...data,
          ...(data.attachments !== undefined ? { attachments: data.attachments } : {}),
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.employeeNumber !== undefined) { fields.push(`employee_number = $${idx++}`); values.push(data.employeeNumber); }
      if (data.fullName !== undefined) { fields.push(`full_name = $${idx++}`); values.push(data.fullName); }
      if (data.nationalId !== undefined) { fields.push(`national_id = $${idx++}`); values.push(data.nationalId); }
      if (data.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(data.phone); }
      if (data.email !== undefined) { fields.push(`email = $${idx++}`); values.push(data.email); }
      if (data.address !== undefined) { fields.push(`address = $${idx++}`); values.push(data.address); }
      if (data.departmentId !== undefined) { fields.push(`department_id = $${idx++}`); values.push(data.departmentId); }
      if (data.position !== undefined) { fields.push(`position = $${idx++}`); values.push(data.position); }
      if (data.grade !== undefined) { fields.push(`grade = $${idx++}`); values.push(data.grade); }
      if (data.hireDate !== undefined) { fields.push(`hire_date = $${idx++}`); values.push(data.hireDate); }
      if (data.terminationDate !== undefined) { fields.push(`termination_date = $${idx++}`); values.push(data.terminationDate); }
      if (data.baseSalary !== undefined) { fields.push(`base_salary = $${idx++}`); values.push(data.baseSalary); }
      if (data.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.isActive); }
      if (data.photoUrl !== undefined) { fields.push(`photo_url = $${idx++}`); values.push(data.photoUrl); }
      if (data.attachments !== undefined) { fields.push(`attachments = $${idx++}`); values.push(JSON.stringify(data.attachments)); }
      if (_userId !== undefined) { fields.push(`updated_by = $${idx++}`); values.push(safeUserId(_userId)); }
      fields.push('updated_at = NOW()');
      if (fields.length === 1) return { success: true };
      values.push(id);
      values.push(companyId);
      const result = await adapter.query(`UPDATE employees SET ${fields.join(', ')} WHERE id = $${idx} AND company_id = $${idx + 1}`, values);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteEmployee(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Guard: an employee with any payroll/leave/attendance/EOS history must
      // be deactivated, never hard-deleted (FK CASCADE would silently destroy
      // financial history).
      // Phase-71: history probe via typed RPC on desktop.
      let histRel: string | undefined;
      if (isElectronPg()) {
        const readRes = await invokeHrRpc('getEmployeeHistoryRel', { id });
        if (!readRes.success) return { success: false, error: readRes.error };
        histRel = readRes.rows?.[0]?.rel as string | undefined;
      } else {
        const hist = await adapter.query<{ rel: string }>(
          `SELECT 'payroll_lines' AS rel FROM payroll_lines pl JOIN employees e ON pl.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
           UNION ALL SELECT 'leaves' FROM leaves l JOIN employees e ON l.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
           UNION ALL SELECT 'attendance' FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
           UNION ALL SELECT 'end_of_service' FROM end_of_service eos JOIN employees e ON eos.employee_id = e.id WHERE e.id = $1::uuid AND e.company_id = $2::uuid
           LIMIT 1`,
          [id, companyId],
        );
        histRel = hist.rows?.[0]?.rel;
      }
      if (histRel) {
        return {
          success: false,
          error: `لا يمكن حذف الموظف لوجود سجلات مرتبطة (${histRel === 'payroll_lines' ? 'مسيرات رواتب' : histRel === 'leaves' ? 'إجازات' : histRel === 'attendance' ? 'حضور' : 'نهاية خدمة'}). استخدم "تعطيل الموظف" بدلاً من الحذف.`,
        };
      }
      if (isElectronPg()) {
        const result = await invokeHrRpc('deleteEmployee', { id });
        return { success: result.success, error: result.error };
      }
      const result = await adapter.query('DELETE FROM employees WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Attendance ───────────────────────────────────────────────────────────
  async getAttendance(companyId: string, month: number, year: number): Promise<{ success: boolean; data?: AttendanceRecord[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getAttendance', { month, year });
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapAttendanceRow(r)) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT a.*, e.full_name as employee_name FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE a.company_id = $1 AND EXTRACT(MONTH FROM a.date) = $2 AND EXTRACT(YEAR FROM a.date) = $3 ORDER BY a.date DESC`,
        [companyId, month, year]
      );
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapAttendanceRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // Phase-52: paginated attendance across ALL months (window + server
  // search) — the month-scoped getAttendance above remains for the
  // date-directed path; name/status lookups without a date use this.
  async getAttendancePaginated(
    companyId: string,
    page: number = 1,
    pageSize: number = 25,
    filters?: { status?: string; employeeId?: string; search?: string }
  ): Promise<PaginatedQueryResult<AttendanceRecord>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps, offset } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeHrRpc('getAttendancePaginated', {
          page: p,
          pageSize: ps,
          status: filters?.status ?? null,
          employeeId: filters?.employeeId ?? null,
          search: filters?.search ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        return { success: true, data: paginatedResult(rows.map((r: Record<string, unknown>) => mapAttendanceRow(r)), total, p, ps) };
      }
      const adapter = await getDbAdapter();
      const conditions: string[] = ['a.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`a.status = $${params.length}`);
      }
      if (filters?.employeeId) {
        params.push(filters.employeeId);
        conditions.push(`a.employee_id = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(e.full_name ILIKE $${params.length} OR a.status ILIKE $${params.length} OR a.date::text ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');
      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);
      params.push(ps);
      params.push(offset);
      const dataResult = await adapter.query(
        `SELECT a.*, e.full_name as employee_name FROM attendance a JOIN employees e ON a.employee_id = e.id WHERE ${where} ORDER BY a.date DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };
      const items = (dataResult.rows || []).map((r: Record<string, unknown>) => mapAttendanceRow(r));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async saveAttendance(records: Omit<AttendanceRecord, 'id'>[], _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      if (records.length === 0) return { success: true };
      const cidValidation = validateInput(companyIdSchema, records[0].companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };

      // Server-side normalization + derivation.
      //
      // NORMALIZATION (bug fix "invalid input syntax for type timestamp: 08:00"):
      // `attendance.check_in/check_out` are timestamptz columns, but callers
      // send one of three shapes — time-only ("08:00" from the UI time input),
      // full datetime ("2026-08-31 08:00" from the AI tool), or empty. We
      // normalize to "YYYY-MM-DD HH:mm:ss" (or NULL) BEFORE any branch so both
      // the RPC and the fallback receive identical, valid values.
      const normalizePunch = (punch: string | undefined, date: string): string | null => {
        const raw = String(punch || '').trim();
        if (!raw) return null;
        // Full datetime already? Keep the date part + time part.
        const dt = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2})(:\d{2})?/.exec(raw);
        if (dt) return `${dt[1]} ${dt[2]}:00${dt[3] || ''}`.replace(/:00(\d\d)$/, ':00');
        // Time-only "HH:mm(:ss)" — combine with the record's date.
        const tm = /^(\d{1,2}):(\d{2})(:(\d{2}))?$/.exec(raw);
        if (tm) {
          const hh = tm[1].padStart(2, '0');
          return `${date} ${hh}:${tm[2]}:${tm[4] || '00'}`;
        }
        return null; // unparseable → NULL (never send a bare time to a timestamp column)
      };

      // Batch hygiene: valid dates only, and one record per employee/day
      // (last wins) — a duplicated pair would blow the upsert transaction.
      const deduped = new Map<string, Omit<AttendanceRecord, 'id'>>();
      for (const r of records) {
        if (!r.employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(dateOnly(r.date))) {
          return { success: false, error: 'سجل حضور بتاريخ أو موظف غير صالح.' };
        }
        deduped.set(`${r.employeeId}:${dateOnly(r.date)}`, r);
      }
      const policy = await loadHrPolicy(records[0].companyId);
      const prepared = [...deduped.values()].map((r) => {
        const status = (['present', 'absent', 'late', 'on_leave'] as const).includes(r.status) ? r.status : 'present';
        const normIn = normalizePunch(r.checkIn, r.date);
        const normOut = normalizePunch(r.checkOut, r.date);
        // Punches only make sense for worked days. BOTH late derivation and
        // overtime derivation run for present AND late records — deriving
        // overtime only for 'present' silently zeroed the overtime of every
        // employee the user had marked late by hand.
        const derived = normIn && normOut && (status === 'present' || status === 'late')
          ? deriveAttendance(normIn, normOut, policy, policy.workStartTime)
          : null;
        // Server-derived late: a 'present' punch after start+grace IS late,
        // whatever the caller claimed. Absent/on_leave are never relabeled.
        const finalStatus = status === 'present' && derived?.isLate ? 'late' : status;
        const manualOvertime = Number(r.overtimeHours) || 0;
        // Manual overtime wins when provided, capped at the worked hours
        // when punches exist (overtime cannot exceed time actually worked).
        const overtimeHours = manualOvertime > 0
          ? (derived && derived.workedHours > 0 ? Math.min(manualOvertime, derived.workedHours) : manualOvertime)
          : (derived?.overtimeHours ?? 0);
        return {
          ...r,
          date: dateOnly(r.date),
          checkIn: normIn ?? undefined,
          checkOut: normOut ?? undefined,
          status: finalStatus,
          overtimeHours,
        };
      });

      if (isElectronPg()) {
        const result = await invokeHrRpc('saveAttendance', {
          data: {
            records: prepared.map((r) => ({
              employeeId: r.employeeId,
              date: r.date,
              checkIn: r.checkIn ?? null,
              checkOut: r.checkOut ?? null,
              overtimeHours: r.overtimeHours ?? null,
              status: r.status,
              notes: r.notes ?? null,
            })),
          },
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      // Pre-fetch existing attendance records in one query.
      // CRITICAL: `date` comes back as a pg Date object — building the map
      // key with String(row.date) yields locale text ("Mon Aug 31 2026…")
      // that NEVER matches the "YYYY-MM-DD" lookup key → the upsert always
      // took the INSERT branch → duplicate-key on uq_attendance_emp_date.
      // toDateString() on both sides makes the keys comparable.
      const placeholders = records.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`).join(',');
      const empParams = records.flatMap(r => [r.employeeId, r.date, r.companyId]);
      const existingRes = await adapter.query<{ employee_id: string; date: string; id: string }>(
        `SELECT employee_id, date, id FROM attendance WHERE (employee_id, date, company_id) IN (${placeholders})`,
        empParams
      );
      const existingMap = new Map<string, string>();
      for (const row of (existingRes.rows || [])) {
        existingMap.set(`${row.employee_id}:${toDateString(row.date) ?? String(row.date).slice(0, 10)}`, row.id);
      }
      // Build upsert queries — attendance has no updated_at column
      const queries: { sql: string; params: unknown[] }[] = [];
      for (const rec of prepared) {
        const key = `${rec.employeeId}:${String(rec.date).slice(0, 10)}`;
        const existingId = existingMap.get(key);
        if (existingId) {
          queries.push({ sql: 'UPDATE attendance SET check_in = $1::timestamptz, check_out = $2::timestamptz, overtime_hours = $3, status = $4, notes = $5, updated_by = $8 WHERE id = $6 AND company_id = $7', params: [rec.checkIn ?? null, rec.checkOut ?? null, rec.overtimeHours, rec.status, rec.notes ?? null, existingId, rec.companyId, safeUserId(_userId)] });
        } else {
          queries.push({ sql: 'INSERT INTO attendance (company_id, employee_id, date, check_in, check_out, overtime_hours, status, notes, created_by, updated_by) VALUES ($1,$2,$3,$4::timestamptz,$5::timestamptz,$6,$7,$8,$9,$10)', params: [rec.companyId, rec.employeeId, rec.date, rec.checkIn ?? null, rec.checkOut ?? null, rec.overtimeHours, rec.status, rec.notes ?? null, safeUserId(_userId), safeUserId(_userId)] });
        }
      }
      const result = await adapter.transaction(queries);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Payroll ──────────────────────────────────────────────────────────────
  async getPayrollRuns(companyId: string): Promise<{ success: boolean; data?: PayrollRun[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getPayrollRuns');
        if (!result.success) return { success: false, error: result.error };
        const runs = (result.rows || []).map((r: Record<string, unknown>) => {
          const run = mapPayrollRunRow(r);
          run.lines = parseJsonLines(r.lines).map(mapPayrollLineRow);
          return run;
        });
        return { success: true, data: runs };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query('SELECT * FROM payroll_runs WHERE company_id = $1 ORDER BY year DESC, month DESC', [companyId]);
      if (!result.success) return { success: false, error: result.error };
      const runs = (result.rows || []).map((r: Record<string, unknown>) => mapPayrollRunRow(r));
      if (runs.length > 0) {
        const runIds = runs.map((r) => r.id);
        const linesRes = await adapter.query(
          `SELECT pl.*, e.full_name as employee_name FROM payroll_lines pl LEFT JOIN employees e ON pl.employee_id = e.id AND e.company_id = $2::uuid WHERE pl.payroll_run_id = ANY($1)`,
          [runIds, companyId]
        );
        const linesByRun = new Map<string, PayrollLine[]>();
        for (const lr of (linesRes.rows || []) as Record<string, unknown>[]) {
          const runId = String(lr.payroll_run_id);
          if (!linesByRun.has(runId)) linesByRun.set(runId, []);
          linesByRun.get(runId)!.push(mapPayrollLineRow(lr));
        }
        for (const run of runs) {
          run.lines = linesByRun.get(run.id) || [];
        }
      }
      return { success: true, data: runs };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getPayrollRunsPaginated(
    companyId: string,
    page: number = 1,
    pageSize: number = 25,
    // Phase-47: month/year equality filters (server-side) so AI payroll
    // lookups reach runs beyond the newest window.
    filters?: { status?: string; month?: number; year?: number }
  ): Promise<PaginatedQueryResult<PayrollRun>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeHrRpc('getPayrollRunsPaginated', {
          page: p,
          pageSize: ps,
          status: filters?.status ?? null,
          month: filters?.month ?? null,
          year: filters?.year ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const runs = rows.map((r: Record<string, unknown>) => {
          const run = mapPayrollRunRow(r);
          run.lines = parseJsonLines(r.lines).map(mapPayrollLineRow);
          return run;
        });
        return { success: true, data: paginatedResult(runs, total, p, ps) };
      }
      const adapter = await getDbAdapter();
      const { offset } = clampPageArgs(page, pageSize);

      const conditions: string[] = ['pr.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`pr.status = $${params.length}`);
      }
      if (filters?.month !== undefined) {
        params.push(filters.month);
        conditions.push(`pr.month = $${params.length}`);
      }
      if (filters?.year !== undefined) {
        params.push(filters.year);
        conditions.push(`pr.year = $${params.length}`);
      }
      const where = conditions.join(' AND ');

      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM payroll_runs pr WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps, offset);
      const dataResult = await adapter.query(
        `SELECT pr.* FROM payroll_runs pr
         WHERE ${where}
         ORDER BY pr.year DESC, pr.month DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };
      const runs = (dataResult.rows || []).map((r: Record<string, unknown>) => mapPayrollRunRow(r));
      if (runs.length > 0) {
        const runIds = runs.map((r) => r.id);
        const linesRes = await adapter.query(
          `SELECT pl.*, e.full_name as employee_name FROM payroll_lines pl LEFT JOIN employees e ON pl.employee_id = e.id AND e.company_id = $2::uuid WHERE pl.payroll_run_id = ANY($1)`,
          [runIds, companyId]
        );
        const linesByRun = new Map<string, PayrollLine[]>();
        for (const lr of (linesRes.rows || []) as Record<string, unknown>[]) {
          const runId = String(lr.payroll_run_id);
          if (!linesByRun.has(runId)) linesByRun.set(runId, []);
          linesByRun.get(runId)!.push(mapPayrollLineRow(lr));
        }
        for (const run of runs) {
          run.lines = linesByRun.get(run.id) || [];
        }
      }
      return { success: true, data: paginatedResult(runs, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createPayrollRun(data: CreatePayrollRunInput, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, data.companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!data.lines || data.lines.length === 0) return { success: false, error: 'لا يمكن إنشاء مسير رواتب بدون موظفين (سطور).' };
      if (data.month < 1 || data.month > 12) return { success: false, error: 'الشهر يجب أن يكون بين 1 و 12.' };
      if (data.year < 2000 || data.year > 2100) return { success: false, error: 'السنة يجب أن تكون بين 2000 و 2100.' };

      const adapter = await getDbAdapter();

      // Guard: one active run per period (uq_payroll_runs_period backs this
      // at the DB level too — the pre-check gives a friendly Arabic error).
      // Phase-72: duplicate probe via typed RPC on desktop.
      let dupeId: string | undefined;
      if (isElectronPg()) {
        const r = await invokeHrRpc('getPayrollRunByPeriod', { month: data.month, year: data.year });
        if (!r.success) return { success: false, error: r.error };
        dupeId = r.rows?.[0]?.id as string | undefined;
      } else {
        const dupe = await adapter.query<{ id: string }>(
          `SELECT id FROM payroll_runs WHERE company_id = $1::uuid AND month = $2 AND year = $3 AND status IN ('draft', 'posted') LIMIT 1`,
          [data.companyId, data.month, data.year],
        );
        dupeId = dupe.rows?.[0]?.id;
      }
      if (dupeId) {
        return { success: false, error: `يوجد مسير رواتب للفترة ${data.month}/${data.year} بالفعل. لا يمكن إنشاء مسيرين لنفس الشهر.` };
      }

      let runNumber: string | undefined;
      const seq = await getNextDocumentNumber(data.companyId, 'payroll_run');
      if (seq.success && seq.number) {
        runNumber = seq.number;
      }

      // Duplicate employee lines would pay the same person twice — refuse.
      const empIds = data.lines.map((l) => l.employeeId);
      if (empIds.some((id) => !id) || new Set(empIds).size !== empIds.length) {
        return { success: false, error: 'يوجد موظف مكرر أو سطر بدون موظف في المسير.' };
      }

      // SERVER-SIDE recomputation (single source of truth): fetch employee
      // cards, recompute every line through the payroll engine (proration +
      // unpaid/absent days included). Client-supplied derived values are
      // merged only as signed adjustments the engine re-validates.
      // Phase-72: employee cards via typed RPC on desktop.
      let empRows: PayrollEmployeeSourceRow[];
      if (isElectronPg()) {
        const r = await invokeHrRpc('getEmployeesByIds', { employeeIds: empIds });
        if (!r.success) return { success: false, error: r.error };
        empRows = (r.rows || []) as unknown as PayrollEmployeeSourceRow[];
      } else {
        const empsRes = await adapter.query(
          `SELECT id, full_name, base_salary, hire_date, termination_date, is_active FROM employees WHERE company_id = $1::uuid AND id = ANY($2::uuid[])`,
          [data.companyId, empIds],
        );
        empRows = (empsRes.rows || []) as PayrollEmployeeSourceRow[];
      }
      const emps = new Map(empRows.map((r) => [String(r.id), r]));
      if (empIds.some((id) => !emps.has(id))) {
        return { success: false, error: 'بعض الموظفين في المسير غير موجودين في الشركة — راجع قائمة الموظفين.' };
      }

      const policy = await loadHrPolicy(data.companyId);
      const components = await loadPayrollComponents(data.companyId);
      const inputs = await buildPayrollInputs(data.companyId, data.lines.map((l) => emps.get(l.employeeId)!), data.month, data.year, policy);
      // Nobody is paid for a period outside their service window.
      const outside = inputs.filter((i) => (i.payableDays ?? 0) <= 0);
      if (outside.length > 0) {
        const names = outside.map((i) => i.employeeName || i.employeeId).join('، ');
        return { success: false, error: `خارج فترة الخدمة لهذا المسير (${data.month}/${data.year}): ${names}. أزلهم من المسير.` };
      }
      const computed = computePayroll(
        inputs,
        components,
        policy,
        data.lines.map((l) => ({
          employeeId: l.employeeId,
          // Signed adjustments on top of components (negative lowers the
          // total); the engine clamps totals ≥ 0 and caps deductions ≤ gross.
          extraAllowances: Number(l.allowances) || 0,
          extraDeductions: Number(l.deductions) || 0,
        })),
      );
      // A run is ALWAYS born a draft: 'posted' exists only after
      // postPayrollRun books the GL entry. Accepting a client-supplied
      // 'posted' here would create a paid-looking run with no journal.
      const runStatus = 'draft' as const;

      const totalAmount = computed.totalNet;
      const lines = computed.lines.map((c) => ({
        employeeId: c.employeeId,
        baseSalary: c.baseSalary,
        allowances: c.allowances,
        deductions: c.deductions,
        overtime: c.overtime,
        overtimeHours: c.overtimeHours,
        netSalary: c.netSalary,
      }));

      if (isElectronPg()) {
        const result = await invokeHrRpc('createPayrollRun', {
          month: data.month,
          year: data.year,
          totalAmount,
          status: runStatus,
          runNumber: runNumber ?? null,
          notes: data.notes ?? null,
          lines: lines.map((line) => ({
            employeeId: line.employeeId,
            baseSalary: line.baseSalary,
            allowances: line.allowances,
            deductions: line.deductions,
            overtime: line.overtime,
            netSalary: line.netSalary,
          })),
        });
        if (result.success && result.rows?.[0]) return { success: true, id: String(result.rows[0].id) };
        return { success: false, error: result.error };
      }

      // The run id is minted in JS so the header and its lines can share ONE
      // transaction. Previously the header committed alone and the lines were a
      // discarded follow-up: a failed insert left a run with no employees —
      // whose total_amount was already set — AND that orphan run occupies the
      // period (partial unique index on draft/posted), so the next payroll for
      // the same month is rejected outright.
      const runId = crypto.randomUUID();
      const lineValues = lines.map((_, i: number) => {
        const off = i * 8;
        // numeric casts required: a bare $N in VALUES is text and PG rejects it
        // for base_salary/allowances/deductions/overtime/overtime_hours/net_salary.
        return `($${off + 1}::uuid, $${off + 2}::uuid, $${off + 3}::numeric, $${off + 4}::numeric, $${off + 5}::numeric, $${off + 6}::numeric, $${off + 7}::numeric, $${off + 8}::numeric)`;
      }).join(', ');
      const lineParams = lines.flatMap((line) => [runId, line.employeeId, line.baseSalary, line.allowances, line.deductions, line.overtime, line.overtimeHours, line.netSalary]);
      const stmts: Array<{ sql: string; params?: unknown[] }> = [
        { sql: `INSERT INTO payroll_runs (id, company_id, month, year, total_amount, status, run_number, notes, created_by, updated_by) VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, params: [runId, data.companyId, data.month, data.year, totalAmount, runStatus, runNumber || null, data.notes ?? null, safeUserId(_userId), safeUserId(_userId)] },
      ];
      if (lines.length > 0) {
        stmts.push({
          sql: `INSERT INTO payroll_lines (payroll_run_id, employee_id, base_salary, allowances, deductions, overtime, overtime_hours, net_salary) VALUES ${lineValues}`,
          params: lineParams,
        });
      }
      const tx = await adapter.transaction(stmts);
      if (!tx.success) return { success: false, error: tx.error };
      return { success: true, id: runId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Preview a payroll run WITHOUT persisting: employee cards + components +
   * attendance overtime run through the same engine used at creation. The UI
   * preview table and the AI agent both call this — one source of truth.
   */
  async previewPayrollRun(
    companyId: string,
    month: number,
    year: number,
    overrides?: Array<{ employeeId: string; components?: Record<string, number>; extraAllowances?: number; extraDeductions?: number }>,
  ): Promise<{ success: boolean; data?: ComputedPayroll; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (month < 1 || month > 12 || year < 2000 || year > 2100) return { success: false, error: 'شهر أو سنة غير صالحة.' };
      const adapter = await getDbAdapter();

      // Phase-72: active-employee list via typed RPC on desktop.
      let employees: PayrollEmployeeSourceRow[];
      if (isElectronPg()) {
        const r = await invokeHrRpc('getActiveEmployeesForPayroll');
        if (!r.success) return { success: false, error: r.error };
        employees = (r.rows || []) as unknown as PayrollEmployeeSourceRow[];
      } else {
        const empsRes = await adapter.query(
          `SELECT id, full_name, base_salary, hire_date, termination_date FROM employees WHERE company_id = $1::uuid AND is_active = true ORDER BY full_name`,
          [companyId],
        );
        employees = (empsRes.rows || []) as PayrollEmployeeSourceRow[];
      }
      if (employees.length === 0) return { success: true, data: { lines: [], totalGross: 0, totalDeductions: 0, totalNet: 0, totalOvertimeHours: 0 } };

      const policy = await loadHrPolicy(companyId);
      const components = await loadPayrollComponents(companyId);
      // Same builder as creation (proration + absence days), minus employees
      // whose service window does not intersect this period at all.
      const inputs = (await buildPayrollInputs(companyId, employees, month, year, policy))
        .filter((i) => (i.payableDays ?? 0) > 0);
      const computed = computePayroll(inputs, components, policy, overrides);
      return { success: true, data: computed };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deletePayrollRun(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Draft-only: posted runs already booked the GL entry.
      // Phase-71: status pre-read via typed RPC on desktop.
      let status: string | undefined;
      if (isElectronPg()) {
        const readRes = await invokeHrRpc('getPayrollRunById', { id });
        if (!readRes.success) return { success: false, error: readRes.error };
        status = readRes.rows?.[0]?.status as string | undefined;
      } else {
        const statusRes = await adapter.query<{ status: string }>(
          `SELECT status FROM payroll_runs WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        status = statusRes.rows?.[0]?.status;
      }
      if (!status) return { success: false, error: 'المسير غير موجود.' };
      if (status !== 'draft') return { success: false, error: 'لا يمكن حذف مسير مرحَّل. المسيرات المرحّلة محفوظة للسلامة المالية.' };
      if (isElectronPg()) {
        const result = await invokeHrRpc('deletePayrollRun', { id });
        return { success: result.success, error: result.error };
      }
      const result = await adapter.query('DELETE FROM payroll_runs WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Post a payroll run: atomic gross-up journal entry + status flip.
   *   Dr  52101  Salaries Expense      (base + allowances + overtime)
   *   Cr  21501  Salaries Payable      (net)
   *   Cr  21502  Payroll Deductions    (total deductions — omitted when 0)
   * Accounts resolve via default_accounts (configurable) with code fallback.
   *
   * Runs UNIFIED through runTransaction on BOTH environments (Electron's
   * db:internal-transaction channel applies per-statement auth guards, and
   * the SQL_MODULE_TABLE_RULES grant hr.create/hr.edit writes to
   * transactions/journal_entries). The old status-flip-only RPC handler is
   * intentionally NOT used — posting MUST book the GL entry.
   */
  async postPayrollRun(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; runNumber?: string; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();

      const [salariesAcc, payableAcc, deductionsAcc] = await Promise.all([
        resolveHrAccountId(companyId, 'default_salaries', '52101'),
        resolveHrAccountId(companyId, 'default_salaries_payable', '21501'),
        resolveHrAccountId(companyId, 'default_payroll_deductions', '21502'),
      ]);
      if (!salariesAcc || !payableAcc || !deductionsAcc) {
        return { success: false, error: 'حسابات الرواتب غير مهيأة. راجع الحسابات الافتراضية في الإعدادات (52101/21501/21502).' };
      }

      // Atomic: lock the run, recompute totals from stored lines, book the
      // gross-up JE, and flip status — all inside ONE transaction. Works on
      // both Electron (db:internal-transaction) and PGlite.
      const statements: TxStatement[] = [];

      // 1) Locked read of run + lines totals (single CTE for validation done below via adapter)
      // Phase-74: totals read via typed RPC on desktop.
      type PayrollRunTotals = { run_number?: string; status: string; month?: string | number; year?: string | number; gross: string | number; deductions: string | number; net: string | number };
      let run: PayrollRunTotals | undefined;
      if (isElectronPg()) {
        const r = await invokeHrRpc('getPayrollRunTotals', { id });
        if (!r.success) return { success: false, error: r.error };
        run = r.rows?.[0] as PayrollRunTotals | undefined;
      } else {
        const runRes = await adapter.query(
          `SELECT pr.run_number, pr.status, pr.month, pr.year,
                  COALESCE(SUM(pl.base_salary + pl.allowances + pl.overtime), 0) AS gross,
                  COALESCE(SUM(pl.deductions), 0) AS deductions,
                  COALESCE(SUM(pl.net_salary), 0) AS net
             FROM payroll_runs pr
             JOIN payroll_lines pl ON pl.payroll_run_id = pr.id
            WHERE pr.id = $1::uuid AND pr.company_id = $2::uuid
            GROUP BY pr.run_number, pr.status, pr.month, pr.year`,
          [id, companyId],
        );
        run = runRes.rows?.[0] as PayrollRunTotals | undefined;
      }
      if (!run) return { success: false, error: 'المسير غير موجود أو لا يحتوي سطوراً.' };
      if (run.status !== 'draft') return { success: false, error: 'لا يمكن ترحيل مسير غير مسودة (أو مرحَّل مسبقاً).' };

      const gross = Number(run.gross) || 0;
      const deductions = Number(run.deductions) || 0;
      const net = Number(run.net) || 0;
      if (gross <= 0 || net <= 0) return { success: false, error: 'المسير يحتوي أصفاراً مالية — لا يمكن ترحيله.' };

      const runNumber = String(run.run_number || '');
      // The JE is dated at the END of the payroll period (accrual): an
      // August payroll belongs to August's P&L even when posted in
      // September. Dating it today shifted a whole month of salary expense
      // into the posting month. (The hr.postPayrollRun RPC validator in
      // the main process already asserts the period-end date.)
      const todayLabel = localToday();
      const runMonth = Number(run.month);
      const runYear = Number(run.year);
      const monthLabel = runMonth >= 1 && runMonth <= 12 && runYear > 0
        ? periodRange(runYear, runMonth).end
        : todayLabel;
      // Phase 3: closed periods reject the JE at its (accrual) date.
      const { assertPeriodOpen } = await import('@/modules/tax/engine');
      const payGate = await assertPeriodOpen(companyId, monthLabel, adapter);
      if (!payGate.open) {
        return { success: false, error: `الفترة الضريبية مغلقة (${payGate.period.startDate} – ${payGate.period.endDate}) — لا يمكن الترحيل بتاريخ داخلها` };
      }
      // Phase 5: a closed fiscal year locks its dates for every posting path.
      const { assertAccountingPeriodOpen: assertFiscalPay } = await import('@/modules/accounting/yearEnd');
      const fiscalPayGate = await assertFiscalPay(companyId, monthLabel, adapter);
      if (!fiscalPayGate.open) {
        return { success: false, error: `السنة المالية ${fiscalPayGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const entries = [
        { accountId: salariesAcc, debit: gross, credit: 0, memo: `مصروف رواتب — مسير ${runNumber}` },
        { accountId: payableAcc, debit: 0, credit: net, memo: `رواتب مستحقة الدفع — مسير ${runNumber}` },
        ...(deductions > 0
          ? [{ accountId: deductionsAcc, debit: 0, credit: deductions, memo: `استقطاعات مستحقة — مسير ${runNumber}` }]
          : []),
      ];

      // Phase-74: structured JE + draft-guarded flip in ONE main-process
      // transaction on desktop (the retired flip-only channel now books
      // the journal; a lost flip race rolls the JE back with it).
      if (isElectronPg()) {
        const res = await invokeHrRpc('postPayrollRun', {
          id,
          je: {
            reference: runNumber || `PR-${id.slice(0, 8)}`,
            description: `ترحيل مسير رواتب ${runNumber} — إجمالي ${gross} / صافي ${net} / استقطاعات ${deductions}`,
            date: monthLabel,
            totalAmount: gross,
            entries,
          },
        });
        if (!res.success) return { success: false, error: res.error || 'فشل ترحيل المسير' };
        return { success: true, runNumber };
      }

      statements.push(buildJournalEntryStatement(companyId, {
        reference: runNumber || `PR-${id.slice(0, 8)}`,
        description: `ترحيل مسير رواتب ${runNumber} — إجمالي ${gross} / صافي ${net} / استقطاعات ${deductions}`,
        date: monthLabel,
        totalAmount: gross,
        entries,
      }));
      // Status flip inside the same atomic batch
      statements.push({
        sql: `UPDATE payroll_runs SET status = 'posted', updated_by = $3::uuid WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
        params: [id, companyId, safeUserId(_userId)],
      });

      const tx = await runTransaction(statements);
      if (!tx.success) return { success: false, error: tx.error || 'فشل ترحيل المسير' };
      return { success: true, runNumber };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Leaves ───────────────────────────────────────────────────────────────
  async getLeaves(companyId: string): Promise<{ success: boolean; data?: Leave[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getLeaves');
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapLeaveRow(r)) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT l.*, e.full_name as employee_name FROM leaves l JOIN employees e ON l.employee_id = e.id WHERE l.company_id = $1 ORDER BY l.created_at DESC`,
        [companyId]
      );
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapLeaveRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getLeavesPaginated(
    companyId: string,
    page: number = 1,
    pageSize: number = 25,
    // Phase-47: search = ILIKE over employee name / type / status / start
    // date (fallback joins employees; RPC mirrors it).
    filters?: { status?: string; search?: string }
  ): Promise<PaginatedQueryResult<Leave>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeHrRpc('getLeavesPaginated', {
          page: p,
          pageSize: ps,
          status: filters?.status ?? null,
          search: filters?.search ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const items = rows.map((r: Record<string, unknown>) => mapLeaveRow(r));
        return { success: true, data: paginatedResult(items, total, p, ps) };
      }
      const adapter = await getDbAdapter();
      const { offset } = clampPageArgs(page, pageSize);

      const conditions: string[] = ['l.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`l.status = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(e.full_name ILIKE $${params.length} OR l.type ILIKE $${params.length} OR l.status ILIKE $${params.length} OR l.start_date::text ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      // Phase-48 fix: count query needs the employees join the search
      // condition references (e.full_name).
      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM leaves l JOIN employees e ON l.employee_id = e.id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps, offset);
      const dataResult = await adapter.query(
        `SELECT l.*, e.full_name as employee_name
         FROM leaves l JOIN employees e ON l.employee_id = e.id
         WHERE ${where}
         ORDER BY l.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((r: Record<string, unknown>) => mapLeaveRow(r));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createLeave(data: CreateLeaveInput, _userId?: string): Promise<{ success: boolean; id?: string; days?: number; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, data.companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!data.employeeId) return { success: false, error: 'الموظف مطلوب.' };
      // Whitelist the type: an unknown type silently becomes "uncapped" in
      // the balance engine (no entitlement key) — that must never be
      // reachable from a caller.
      const leaveType = (['annual', 'sick', 'emergency', 'unpaid'] as const).includes(data.leaveType)
        ? data.leaveType
        : null;
      if (!leaveType) return { success: false, error: 'نوع الإجازة غير صالح (annual/sick/emergency/unpaid).' };

      const startDate = dateOnly(data.startDate);
      const endDate = dateOnly(data.endDate);
      // SERVER-side day computation (client values ignored)
      const days = computeLeaveDays(startDate, endDate);
      if (days <= 0) return { success: false, error: 'نطاق التواريخ غير صالح: تاريخ النهاية يجب أن يكون بعد البداية.' };

      const adapter = await getDbAdapter();
      // The employee must exist in THIS company (friendly error instead of
      // a raw FK failure deep inside the INSERT).
      // Overlap guard: reject a new request intersecting a pending/approved
      // leave. Bounds are INCLUSIVE ('[]'): the default '[)' range excludes
      // the end date, which made single-day leaves (empty ranges) invisible
      // to this check entirely — duplicate same-day leaves slipped through.
      // Phase-72: both probes via typed RPCs on desktop (existence reuses
      // hr.getEmployeeById); guards/messages shared.
      let empExists = false;
      let ov: { id: string; start_date: unknown; end_date: unknown } | undefined;
      if (isElectronPg()) {
        const empRes = await invokeHrRpc('getEmployeeById', { id: data.employeeId });
        if (!empRes.success) return { success: false, error: empRes.error };
        empExists = Boolean(empRes.rows?.[0]);
        if (empExists) {
          const overlapRes = await invokeHrRpc('getOverlappingLeave', { employeeId: data.employeeId, start: startDate, end: endDate });
          if (!overlapRes.success) return { success: false, error: overlapRes.error };
          ov = overlapRes.rows?.[0] as { id: string; start_date: unknown; end_date: unknown } | undefined;
        }
      } else {
        const empRes = await adapter.query<{ id: string }>(
          `SELECT id FROM employees WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [data.employeeId, data.companyId],
        );
        empExists = Boolean(empRes.rows?.[0]);
        if (empExists) {
          const overlap = await adapter.query<{ id: string; start_date: string; end_date: string }>(
            `SELECT id, start_date, end_date FROM leaves
              WHERE company_id = $1::uuid AND employee_id = $2::uuid
                AND status IN ('pending', 'approved')
                AND daterange(start_date, end_date, '[]') && daterange($3::date, $4::date, '[]')
              LIMIT 1`,
            [data.companyId, data.employeeId, startDate, endDate],
          );
          ov = overlap.rows?.[0];
        }
      }
      if (!empExists) return { success: false, error: 'الموظف غير موجود في الشركة.' };
      if (ov && leavesOverlap(startDate, endDate, dateOnly(ov.start_date), dateOnly(ov.end_date))) {
        return { success: false, error: `يوجد طلب إجازة متداخل للفترة ${dateOnly(ov.start_date)} إلى ${dateOnly(ov.end_date)}.` };
      }

      const status = 'pending' as const; // always born pending; approval is a separate audited step
      if (isElectronPg()) {
        const result = await invokeHrRpc('createLeave', {
          employeeId: data.employeeId,
          leaveType,
          startDate,
          endDate,
          days,
          status,
          reason: data.reason ?? null,
        });
        if (result.success && result.rows?.[0]) return { success: true, id: String(result.rows[0].id), days };
        return { success: false, error: result.error };
      }
      const result = await adapter.query(
        `INSERT INTO leaves (company_id, employee_id, type, start_date, end_date, days, status, reason, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [data.companyId, data.employeeId, leaveType, startDate, endDate, days, status, data.reason, safeUserId(_userId), safeUserId(_userId)]
      );
      if (result.success && result.rows?.[0]) return { success: true, id: result.rows[0].id, days };
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Leave balances per type for one employee (entitlement − used in `year`).
   * The year defaults to the current one; the leave form passes the
   * requested leave's start year so next-year requests show next year's
   * balance instead of this year's.
   */
  async getLeaveBalances(companyId: string, employeeId: string, year?: number): Promise<{ success: boolean; data?: LeaveBalance[]; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id: employeeId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const policy = await loadHrPolicy(companyId);
      const y = year !== undefined && Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : new Date().getFullYear();
      const types: Leave['leaveType'][] = ['annual', 'sick', 'emergency', 'unpaid'];
      const balances = await Promise.all(types.map(async (t) => computeLeaveBalance({
        leaveType: t,
        usedDays: await getUsedLeaveDays(companyId, employeeId, t, y),
        policy,
      })));
      return { success: true, data: balances };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * State machine: pending → approved/rejected/cancelled only.
   * Approving enforces the leave balance STRICTLY (row-lock + recompute) —
   * the API is the last line of defense, not the UI.
   */
  async updateLeaveStatus(id: string, companyId: string, status: Leave['status'], _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (!['pending', 'approved', 'rejected', 'cancelled'].includes(status)) {
        return { success: false, error: 'حالة إجازة غير صالحة.' };
      }
      const adapter = await getDbAdapter();
      // Phase-69: the leave pre-read goes through hr.getLeaveById on
      // desktop (was a raw adapter query before the RPC write, i.e.
      // still desktop-reachable raw SQL); guards below are shared.
      type LeaveRow = { employee_id: string; type: string; start_date: unknown; end_date: unknown; status: string; approved_at?: unknown };
      let leave: LeaveRow | undefined;
      if (isElectronPg()) {
        const readRes = await invokeHrRpc('getLeaveById', { id });
        if (!readRes.success) return { success: false, error: readRes.error };
        leave = readRes.rows?.[0] as LeaveRow | undefined;
      } else {
        const leaveRes = await adapter.query(
          `SELECT employee_id, type, start_date, end_date, status, approved_at FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        leave = leaveRes.rows?.[0] as LeaveRow | undefined;
      }
      if (!leave) return { success: false, error: 'الإجازة غير موجودة.' };

      // State machine guards
      const from = leave.status;
      if (from === status) return { success: true };
      const allowed: Record<string, string[]> = {
        pending: ['approved', 'rejected', 'cancelled'],
        approved: ['cancelled'],
        rejected: [],
        cancelled: [],
      };
      if (!(allowed[from] || []).includes(status)) {
        return { success: false, error: `لا يمكن الانتقال من حالة "${from}" إلى "${status}".` };
      }

      // Strict balance enforcement on approval — checked PER CALENDAR YEAR
      // the leave touches: a Dec 30–Jan 5 leave draws 2 days from this
      // year's entitlement and 5 from next year's, and each side must fit.
      if (status === 'approved') {
        const start = dateOnly(leave.start_date);
        const end = dateOnly(leave.end_date);
        const policy = await loadHrPolicy(companyId);
        const typeLabel = String(leave.type) === 'annual' ? 'سنوية' : String(leave.type) === 'sick' ? 'مرضية' : 'طارئة';
        for (let y = Number(start.slice(0, 4)); y <= Number(end.slice(0, 4)); y++) {
          const daysInYear = computeLeaveDaysInYear(start, end, y);
          if (daysInYear <= 0) continue;
          const usedInYear = await getUsedLeaveDays(companyId, String(leave.employee_id), String(leave.type), y);
          // The pending leave itself is already counted in `used` — exclude
          // this leave's in-year portion.
          const usedOther = Math.max(0, usedInYear - daysInYear);
          const balance = computeLeaveBalance({ leaveType: String(leave.type), usedDays: usedOther, policy });
          if (!balance.uncapped && daysInYear > balance.remaining) {
            return {
              success: false,
              error: `رصيد الإجازة غير كافٍ: المطلوب ${daysInYear} يوماً والمتبقي ${balance.remaining} يوماً من أصل ${balance.entitled} (رصيد ${typeLabel}، سنة ${y}).`,
            };
          }
        }
      }

      if (isElectronPg()) {
        // No approvedBy: the approver is the session user. A renderer that
        // names a different approver is asking for an audit lie, so the field
        // is gone rather than ignored.
        const result = await invokeHrRpc('updateLeaveStatus', { id, status });
        return { success: result.success, error: result.error };
      }
      // leaves has no updated_at column. approved_at is stamped on approval
      // and PRESERVED on reject/cancel (the audit trail of who approved,
      // and when, must survive a later cancellation).
      const result = await adapter.query(
        'UPDATE leaves SET status = $1, approved_by = $2, approved_at = $3, updated_by = $4 WHERE id = $5 AND company_id = $6',
        [status, safeUserId(_userId), status === 'approved' ? new Date().toISOString() : (leave.approved_at ?? null), safeUserId(_userId), id, companyId]
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteLeave(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Only pending/rejected leaves may be deleted; approved leaves must be
      // cancelled instead (preserves the attendance/history trail).
      // Phase-69: status pre-read via hr.getLeaveById on desktop.
      let st: string | undefined;
      if (isElectronPg()) {
        const readRes = await invokeHrRpc('getLeaveById', { id });
        if (!readRes.success) return { success: false, error: readRes.error };
        st = readRes.rows?.[0]?.status as string | undefined;
      } else {
        const statusRes = await adapter.query<{ status: string }>(
          `SELECT status FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        st = statusRes.rows?.[0]?.status;
      }
      if (!st) return { success: false, error: 'الإجازة غير موجودة.' };
      if (st === 'approved') return { success: false, error: 'لا يمكن حذف إجازة معتمدة — استخدم "إلغاء" بدلاً من الحذف.' };
      if (isElectronPg()) {
        const result = await invokeHrRpc('deleteLeave', { id });
        return { success: result.success, error: result.error };
      }
      const result = await adapter.query('DELETE FROM leaves WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── End of Service ───────────────────────────────────────────────────────
  async getEndOfServices(companyId: string): Promise<{ success: boolean; data?: EndOfService[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getEndOfServices');
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapEosRow(r)) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT e.*, emp.full_name as employee_name FROM end_of_service e JOIN employees emp ON e.employee_id = emp.id WHERE e.company_id = $1 ORDER BY e.created_at DESC`,
        [companyId]
      );
      if (result.success) {
        const rows = (result.rows || []).map((r: Record<string, unknown>) => mapEosRow(r));
        return { success: true, data: rows };
      }
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async getEndOfServicesPaginated(
    companyId: string,
    page: number = 1,
    pageSize: number = 25,
    // Phase-47: search = ILIKE over employee name / status.
    filters?: { status?: string; search?: string }
  ): Promise<PaginatedQueryResult<EndOfService>> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      const { page: p, pageSize: ps } = clampPageArgs(page, pageSize);
      if (isElectronPg()) {
        const result = await invokeHrRpc('getEndOfServicesPaginated', {
          page: p,
          pageSize: ps,
          status: filters?.status ?? null,
          search: filters?.search ?? null,
        });
        if (!result.success) return { success: false, error: result.error };
        const { rows, total } = splitPagedRpcRows(result.rows);
        const items = rows.map((r: Record<string, unknown>) => mapEosRow(r));
        return { success: true, data: paginatedResult(items, total, p, ps) };
      }
      const adapter = await getDbAdapter();
      const { offset } = clampPageArgs(page, pageSize);

      const conditions: string[] = ['e.company_id = $1'];
      const params: unknown[] = [companyId];
      if (filters?.status) {
        params.push(filters.status);
        conditions.push(`e.status = $${params.length}`);
      }
      if (filters?.search) {
        params.push(`%${filters.search}%`);
        conditions.push(`(emp.full_name ILIKE $${params.length} OR e.status ILIKE $${params.length})`);
      }
      const where = conditions.join(' AND ');

      // Phase-48 fix: count query needs the employees join the search
      // condition references (emp.full_name).
      const countResult = await adapter.query(
        `SELECT COUNT(*)::int AS total FROM end_of_service e JOIN employees emp ON e.employee_id = emp.id WHERE ${where}`,
        params
      );
      const total = Number(countResult.rows?.[0]?.total || 0);

      params.push(ps, offset);
      const dataResult = await adapter.query(
        `SELECT e.*, emp.full_name as employee_name
         FROM end_of_service e JOIN employees emp ON e.employee_id = emp.id
         WHERE ${where}
         ORDER BY e.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      if (!dataResult.success) return { success: false, error: dataResult.error };

      const items = (dataResult.rows || []).map((r: Record<string, unknown>) => mapEosRow(r));
      return { success: true, data: paginatedResult(items, total, p, ps) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * SERVER-side EOS computation: the employee's hire date + current base
   * salary + company policy are the ONLY inputs. Client-supplied
   * serviceYears/lastSalary/eosAmount are IGNORED (anti-hallucination for
   * AI tools and anti-tampering for the UI).
   */
  async createEndOfService(data: CreateEndOfServiceInput, _userId?: string): Promise<{ success: boolean; id?: string; eosAmount?: number; serviceYears?: number; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, data.companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!data.employeeId) return { success: false, error: 'الموظف مطلوب.' };

      const adapter = await getDbAdapter();
      // Phase-73: employee card + live-EOS probes via typed RPCs on desktop.
      type EosEmpRow = { hire_date: unknown; base_salary: string | number; full_name: string };
      let emp: EosEmpRow | undefined;
      let dupStatus: string | undefined;
      if (isElectronPg()) {
        const empRes = await invokeHrRpc('getEmployeeById', { id: data.employeeId });
        if (!empRes.success) return { success: false, error: empRes.error };
        emp = empRes.rows?.[0] as EosEmpRow | undefined;
        if (emp) {
          const dupRes = await invokeHrRpc('getLiveEndOfService', { employeeId: data.employeeId });
          if (!dupRes.success) return { success: false, error: dupRes.error };
          dupStatus = dupRes.rows?.[0]?.status as string | undefined;
        }
      } else {
        const empRes = await adapter.query(
          `SELECT hire_date, base_salary, full_name FROM employees WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [data.employeeId, data.companyId],
        );
        emp = empRes.rows?.[0] as EosEmpRow | undefined;
        if (emp) {
          const dupRes = await adapter.query<{ status: string }>(
            `SELECT status FROM end_of_service
              WHERE company_id = $1::uuid AND employee_id = $2::uuid AND status IN ('draft', 'approved', 'paid')
              LIMIT 1`,
            [data.companyId, data.employeeId],
          );
          dupStatus = dupRes.rows?.[0]?.status;
        }
      }
      if (!emp) return { success: false, error: 'الموظف غير موجود.' };

      // One live EOS per employee: a second draft/approved/paid record would
      // book a second accrual and pay the same gratuity twice.
      if (dupStatus) {
        const st = String(dupStatus);
        const stLabel = st === 'draft' ? 'مسودة' : st === 'approved' ? 'معتمد (قيد الاستحقاق محجوز)' : 'مدفوع';
        return { success: false, error: `يوجد سجل نهاية خدمة قائم لهذا الموظف (${stLabel}). لا يمكن إنشاء أكثر من سجل نشط واحد لكل موظف.` };
      }

      const hireDate = dateOnly(emp.hire_date);
      const terminationDate = dateOnly(data.terminationDate);
      const policy = await loadHrPolicy(data.companyId);
      const computed = computeEos(hireDate, terminationDate, Number(emp.base_salary) || 0, data.reason, policy);
      if (computed.serviceYears <= 0) return { success: false, error: 'سنوات الخدمة صفر — تاريخ نهاية الخدمة قبل التعيين.' };
      if (computed.eosAmount <= 0) return { success: false, error: 'مستحقات نهاية الخدمة صفر.' };

      const reason = (['resignation', 'termination', 'contract_end', 'retirement'] as const).includes(data.reason) ? data.reason : 'resignation';
      const status = data.status === 'draft' ? 'draft' : 'draft';

      if (isElectronPg()) {
        const result = await invokeHrRpc('createEndOfService', {
          employeeId: data.employeeId,
          terminationDate,
          serviceYears: computed.serviceYears,
          lastSalary: computed.lastSalary,
          eosAmount: computed.eosAmount,
          reason,
          status,
          notes: data.notes ?? null,
        });
        if (result.success && result.rows?.[0]) return { success: true, id: String(result.rows[0].id), eosAmount: computed.eosAmount, serviceYears: computed.serviceYears };
        return { success: false, error: result.error };
      }
      const result = await adapter.query(
        `INSERT INTO end_of_service (company_id, employee_id, termination_date, service_years, last_salary, eos_amount, reason, status, notes, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [data.companyId, data.employeeId, terminationDate, computed.serviceYears, computed.lastSalary, computed.eosAmount, reason, status, data.notes, safeUserId(_userId), safeUserId(_userId)]
      );
      if (result.success && result.rows?.[0]) return { success: true, id: result.rows[0].id, eosAmount: computed.eosAmount, serviceYears: computed.serviceYears };
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /** Preview EOS without persisting (UI card + AI tool share this). */
  async previewEndOfService(
    companyId: string,
    employeeId: string,
    terminationDate: string,
    reason: EndOfService['reason'],
  ): Promise<{ success: boolean; data?: { serviceYears: number; lastSalary: number; eosAmount: number; firstYearsAmount: number; beyondYearsAmount: number }; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id: employeeId, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Phase-73: employee card via typed RPC on desktop.
      let emp: { hire_date: unknown; base_salary: string | number } | undefined;
      if (isElectronPg()) {
        const empRes = await invokeHrRpc('getEmployeeById', { id: employeeId });
        if (!empRes.success) return { success: false, error: empRes.error };
        emp = empRes.rows?.[0] as { hire_date: unknown; base_salary: string | number } | undefined;
      } else {
        const empRes = await adapter.query(
          `SELECT hire_date, base_salary FROM employees WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [employeeId, companyId],
        );
        emp = empRes.rows?.[0] as { hire_date: unknown; base_salary: string | number } | undefined;
      }
      if (!emp) return { success: false, error: 'الموظف غير موجود.' };
      const policy = await loadHrPolicy(companyId);
      const computed = computeEos(dateOnly(emp.hire_date), dateOnly(terminationDate), Number(emp.base_salary) || 0, reason, policy);
      return { success: true, data: computed };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * EOS state machine with ATOMIC journal entries:
   *   draft → approved : accrual JE  (Dr 52501 EOS Expense / Cr 21503 EOS Payable)
   *   approved → paid  : settlement JE (Dr 21503 / Cr cash-box GL account)
   *                       via payEndOfService(cashBoxId) — NOT this method.
   * paid is terminal (no transitions out).
   */
  async updateEndOfServiceStatus(id: string, companyId: string, status: EndOfService['status'], _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (!['draft', 'approved', 'paid', 'cancelled'].includes(status)) {
        return { success: false, error: 'حالة غير صالحة.' };
      }
      const adapter = await getDbAdapter();
      // Phase-73: EOS pre-read via typed RPC on desktop.
      let eos: { status: string; eos_amount: string | number; employee_id: string; termination_date?: unknown } | undefined;
      if (isElectronPg()) {
        const eosRes = await invokeHrRpc('getEndOfServiceById', { id });
        if (!eosRes.success) return { success: false, error: eosRes.error };
        eos = eosRes.rows?.[0] as { status: string; eos_amount: string | number; employee_id: string; termination_date?: unknown } | undefined;
      } else {
        const eosRes = await adapter.query(
          `SELECT status, eos_amount, employee_id, termination_date FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        eos = eosRes.rows?.[0] as { status: string; eos_amount: string | number; employee_id: string; termination_date?: unknown } | undefined;
      }
      if (!eos) return { success: false, error: 'سجل نهاية الخدمة غير موجود.' };
      const from = String(eos.status);
      if (from === status) return { success: true };

      // State machine
      const allowed: Record<string, string[]> = {
        draft: ['approved', 'cancelled'],
        approved: ['paid', 'cancelled'],
        paid: [],
        cancelled: [],
      };
      if (!(allowed[from] || []).includes(status)) {
        return { success: false, error: `لا يمكن الانتقال من حالة "${from}" إلى "${status}".` };
      }
      // paid MUST go through payEndOfService (needs cashBoxId for the JE)
      if (status === 'paid') {
        return { success: false, error: 'الدفع يتم عبر دفع مستحقات نهاية الخدمة مع اختيار الخزنة — لا يمكن وضعه "مدفوع" مباشرة.' };
      }

      if (status === 'approved') {
        // The accrual JE is dated today — a closed fiscal year / tax period
        // must refuse it, exactly like the payroll posting path.
        const approvalDate = localToday();
        const { assertAccountingPeriodOpen: assertFiscalEosApprove } = await import('@/modules/accounting/yearEnd');
        const fiscalGate = await assertFiscalEosApprove(companyId, approvalDate, adapter);
        if (!fiscalGate.open) {
          return { success: false, error: `السنة المالية ${fiscalGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
        }
        const { assertPeriodOpen: assertTaxEosApprove } = await import('@/modules/tax/engine');
        const taxGate = await assertTaxEosApprove(companyId, approvalDate, adapter);
        if (!taxGate.open) {
          return { success: false, error: `الفترة الضريبية مغلقة (${taxGate.period.startDate} – ${taxGate.period.endDate}) — لا يمكن الترحيل بتاريخ داخلها` };
        }
        // Atomic: accrual JE + status flip + employee lifecycle stamp
        const [eosExpenseAcc, eosPayableAcc] = await Promise.all([
          resolveHrAccountId(companyId, 'default_eos_expense', '52501'),
          resolveHrAccountId(companyId, 'default_eos_payable', '21503'),
        ]);
        if (!eosExpenseAcc || !eosPayableAcc) {
          return { success: false, error: 'حسابات نهاية الخدمة غير مهيأة (52501/21503). راجع الحسابات الافتراضية.' };
        }
        const amount = Number(eos.eos_amount) || 0;
        if (amount <= 0) return { success: false, error: 'مبلغ نهاية الخدمة صفر — لا يمكن اعتماده.' };
        const statements: TxStatement[] = [
          buildJournalEntryStatement(companyId, {
            reference: `EOS-${id.slice(0, 8)}`,
            description: `استحقاق نهاية خدمة موظف — ${amount}`,
            date: localToday(),
            totalAmount: amount,
            entries: [
              { accountId: eosExpenseAcc, debit: amount, credit: 0, memo: 'مصروف نهاية الخدمة', partyType: 'employee', partyId: eos.employee_id },
              { accountId: eosPayableAcc, debit: 0, credit: amount, memo: 'مستحقات نهاية الخدمة', partyType: 'employee', partyId: eos.employee_id },
            ],
          }),
          {
            sql: `UPDATE end_of_service SET status = 'approved', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'draft'`,
            params: [id, companyId, safeUserId(_userId)],
          },
          // Lifecycle: approval means employment has ended — stamp the
          // termination date and deactivate the card in the SAME atomic
          // batch, so the employee drops out of future payroll previews
          // and any later period is prorated to the termination date.
          // (Cancelling an approved EOS afterwards does not auto-reactivate;
          // HR reopens the card from the employee form.)
          {
            sql: `UPDATE employees SET termination_date = $3::date, is_active = false, updated_by = $4::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
            params: [eos.employee_id, companyId, dateOnly(eos.termination_date) || null, safeUserId(_userId)],
          },
        ];
        const tx = await runTransaction(statements);
        if (!tx.success) return { success: false, error: tx.error || 'فشل اعتماد نهاية الخدمة' };
        return { success: true };
      }

      // cancelled (from draft or approved — approved cancellation does NOT
      // auto-reverse the accrual JE; accountants post a manual reversal JE)
      // Phase-73: typed status RPC on desktop (session-stamped).
      if (isElectronPg()) {
        const result = await invokeHrRpc('updateEndOfServiceStatus', { id, status });
        return { success: result.success, error: result.error };
      }
      const result = await adapter.query(
        `UPDATE end_of_service SET status = 'cancelled', updated_by = $3::uuid, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
        [id, companyId, safeUserId(_userId)],
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Settle an approved EOS: payment JE (Dr 21503 EOS Payable / Cr cash-box
   * account) + status→paid + cash_box_id/paid_at stamping — ONE atomic batch.
   */
  async payEndOfService(id: string, companyId: string, cashBoxId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (!cashBoxId) return { success: false, error: 'الخزنة مطلوبة لتسوية الدفع.' };
      const adapter = await getDbAdapter();

      // Phase-73: EOS snapshot + cash-box account via typed RPCs on desktop.
      let eos: { status: string; eos_amount: string | number; employee_id?: string } | undefined;
      if (isElectronPg()) {
        const eosRes = await invokeHrRpc('getEndOfServiceById', { id });
        if (!eosRes.success) return { success: false, error: eosRes.error };
        eos = eosRes.rows?.[0] as { status: string; eos_amount: string | number; employee_id?: string } | undefined;
      } else {
        const eosRes = await adapter.query(
          `SELECT status, eos_amount, employee_id FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        eos = eosRes.rows?.[0] as { status: string; eos_amount: string | number; employee_id?: string } | undefined;
      }
      if (!eos) return { success: false, error: 'سجل نهاية الخدمة غير موجود.' };
      if (String(eos.status) !== 'approved') return { success: false, error: 'لا يمكن الدفع قبل اعتماد الاستحقاق.' };
      const amount = Number(eos.eos_amount) || 0;
      if (amount <= 0) return { success: false, error: 'المبلغ صفر.' };

      let eosPayableAcc: string | null;
      let cashAcc: string | null;
      if (isElectronPg()) {
        const [payableRes, boxRes] = await Promise.all([
          invokeHrRpc('resolveHrAccount', { functionKey: 'default_eos_payable', fallbackCode: '21503' }),
          invokeHrRpc('getCashBoxAccount', { cashBoxId }),
        ]);
        eosPayableAcc = payableRes.success ? ((payableRes.rows?.[0]?.id as string | undefined) || null) : null;
        cashAcc = boxRes.success ? ((boxRes.rows?.[0]?.account_id as string | undefined) || null) : null;
      } else {
        const [payableAcc, cashBoxRes] = await Promise.all([
          resolveHrAccountId(companyId, 'default_eos_payable', '21503'),
          adapter.query<{ account_id: string }>(
            `SELECT account_id FROM cash_boxes WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
            [cashBoxId, companyId],
          ),
        ]);
        eosPayableAcc = payableAcc;
        cashAcc = cashBoxRes.rows?.[0]?.account_id || null;
      }
      if (!eosPayableAcc) return { success: false, error: 'حساب مستحقات نهاية الخدمة غير مهيأ (21503).' };
      if (!cashAcc) return { success: false, error: 'الخزنة المختارة غير مرتبطة بحساب محاسبي — راجع شاشة النقدية والخزائن.' };
      // Phase 5: the settlement JE is dated today — a closed fiscal year
      // locks it like every other posting path. The tax-period gate is
      // checked too (payroll posting checks both; EOS used to check only
      // the fiscal year).
      const settlementDate = localToday();
      const { assertAccountingPeriodOpen: assertFiscalEos } = await import('@/modules/accounting/yearEnd');
      const fiscalEosGate = await assertFiscalEos(companyId, settlementDate, adapter);
      if (!fiscalEosGate.open) {
        return { success: false, error: `السنة المالية ${fiscalEosGate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const { assertPeriodOpen: assertTaxEos } = await import('@/modules/tax/engine');
      const taxEosGate = await assertTaxEos(companyId, settlementDate, adapter);
      if (!taxEosGate.open) {
        return { success: false, error: `الفترة الضريبية مغلقة (${taxEosGate.period.startDate} – ${taxEosGate.period.endDate}) — لا يمكن الترحيل بتاريخ داخلها` };
      }

      const statements: TxStatement[] = [
        buildJournalEntryStatement(companyId, {
          reference: `EOS-PAY-${id.slice(0, 8)}`,
          description: `دفع مستحقات نهاية الخدمة — ${amount}`,
          date: localToday(),
          totalAmount: amount,
          entries: [
            { accountId: eosPayableAcc, debit: amount, credit: 0, memo: 'تسوية مستحقات نهاية الخدمة', partyType: 'employee', partyId: eos.employee_id ?? null },
            { accountId: cashAcc, debit: 0, credit: amount, memo: 'دفع من الخزنة', partyType: 'employee', partyId: eos.employee_id ?? null },
          ],
        }),
        {
          sql: `UPDATE end_of_service SET status = 'paid', cash_box_id = $3::uuid, paid_at = NOW(), updated_by = $4::uuid, updated_at = NOW()
                 WHERE id = $1::uuid AND company_id = $2::uuid AND status = 'approved'`,
          params: [id, companyId, cashBoxId, safeUserId(_userId)],
        },
      ];
      const tx = await runTransaction(statements);
      if (!tx.success) return { success: false, error: tx.error || 'فشل تسجيل الدفع' };
      return { success: true };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * IAS 19 accumulating-absence provision (Phase 5): unused annual leave
   * liability at year-end — Σ remaining days × (base/30) per active
   * employee, trued-up against the 21504 subledger (never payroll clearing
   * 21501). Top-up: Dr 52101 / Cr 21504; excess: Dr 21504 / Cr 52101.
   * Reference LEAVE-YYYY is once-per-year (rerun refuses — reverse to fix).
   */
  async postLeaveProvision(companyId: string, year: number, userId?: string): Promise<{ success: boolean; data?: { reference: string; employees: number; amount: number }; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        return { success: false, error: 'Invalid year' };
      }
      const yearEnd = `${year}-12-31`;
      const today = toDateString(new Date()) || '';
      if (yearEnd > today) return { success: false, error: 'Cannot provide for a year that has not ended' };
      const adapter = await getDbAdapter();
      const { assertAccountingPeriodOpen } = await import('@/modules/accounting/yearEnd');
      const gate = await assertAccountingPeriodOpen(companyId, yearEnd, adapter);
      if (!gate.open) {
        return { success: false, error: `السنة المالية ${gate.period.year} مقفلة — لا يمكن الترحيل بتاريخ داخلها` };
      }
      const reference = `LEAVE-${year}`;
      // Phase-73: duplicate probe + active salaries + 21504 balance via
      // typed RPCs on desktop (accounting.txByReference mirrors the raw
      // probe exactly); computation and JE booking are shared.
      let dupExists = false;
      if (isElectronPg()) {
        const surface = typeof window !== 'undefined' ? window.electronDB?.accounting : undefined;
        if (!surface?.txByReference) return { success: false, error: 'RPC unavailable' };
        const dupRes = (await surface.txByReference({ reference })) as RpcEnvelope;
        if (!dupRes.success) return { success: false, error: dupRes.error };
        dupExists = Boolean(dupRes.rows?.length);
      } else {
        const dup = await adapter.query(
          `SELECT id FROM transactions WHERE company_id = $1::uuid AND reference = $2 LIMIT 1`,
          [companyId, reference]
        );
        if (!dup.success) return { success: false, error: dup.error };
        dupExists = Boolean(dup.rows?.length);
      }
      if (dupExists) return { success: false, error: 'Provision for this year is already posted — reverse it to correct' };
      const policy = await loadHrPolicy(companyId);
      let empRows: Array<Record<string, unknown>>;
      if (isElectronPg()) {
        const r = await invokeHrRpc('getActiveEmployeeSalaries');
        if (!r.success) return { success: false, error: r.error };
        empRows = r.rows || [];
      } else {
        const empRes = await adapter.query(
          `SELECT id, base_salary FROM employees WHERE company_id = $1::uuid AND is_active = true`,
          [companyId]
        );
        if (!empRes.success) return { success: false, error: empRes.error };
        empRows = (empRes.rows || []) as Record<string, unknown>[];
      }
      let target = 0;
      let employees = 0;
      for (const r of empRows) {
        const used = await getUsedLeaveDays(companyId, String(r.id), 'annual', year);
        const balance = computeLeaveBalance({ leaveType: 'annual', usedDays: used, policy });
        if (balance.uncapped || balance.remaining <= 0) continue;
        const daily = (Number(r.base_salary) || 0) / 30;
        if (daily <= 0) continue;
        target += balance.remaining * daily;
        employees++;
      }
      target = Math.round(target * 100) / 100;
      let curBal: unknown;
      if (isElectronPg()) {
        const r = await invokeHrRpc('getLeaveProvisionBalance');
        if (!r.success) return { success: false, error: r.error };
        curBal = r.rows?.[0]?.bal;
      } else {
        const cur = await adapter.query(
          `SELECT COALESCE(SUM(je.debit - je.credit), 0) AS bal
             FROM journal_entries je JOIN transactions t ON t.id = je.transaction_id
             JOIN accounts a ON a.id = je.account_id
            WHERE je.company_id = $1::uuid AND t.status = 'posted' AND a.code = '21504'`,
          [companyId]
        );
        if (!cur.success) return { success: false, error: cur.error };
        curBal = (cur.rows?.[0] as Record<string, unknown> | undefined)?.bal;
      }
      // 21504 is credit-natured: balance>0 means over-provided... note the
      // JE sign convention here is (debit − credit), so a credit balance
      // reads NEGATIVE. Flip to liability-positive for the true-up math.
      const current = -1 * (Number(curBal) || 0);
      const delta = Math.round((target - current) * 100) / 100;
      if (Math.abs(delta) < 0.005) {
        return { success: true, data: { reference, employees, amount: 0 } };
      }
      const salariesAcc = await getDefaultAccountId(companyId, 'default_salaries');
      // Phase-73: on desktop the default→code fallback is the single
      // hr.resolveHrAccount UNION read (same precedence as the two raw
      // steps below).
      let provisionAcc: string | null;
      if (isElectronPg()) {
        const r = await invokeHrRpc('resolveHrAccount', { functionKey: 'default_leave_provision', fallbackCode: '21504' });
        provisionAcc = r.success ? ((r.rows?.[0]?.id as string | undefined) || null) : null;
      } else {
        provisionAcc = await getDefaultAccountId(companyId, 'default_leave_provision');
        if (!provisionAcc) {
          const byCode = await adapter.query(
            `SELECT id FROM accounts WHERE company_id = $1::uuid AND code = '21504' LIMIT 1`,
            [companyId]
          );
          provisionAcc = byCode.success ? String((byCode.rows?.[0] as Record<string, unknown> | undefined)?.id || '') : '';
        }
      }
      if (!salariesAcc) return { success: false, error: 'Salaries account not configured (52101)' };
      if (!provisionAcc) return { success: false, error: 'Leave-provision account not configured (21504)' };
      const abs = Math.abs(delta);
      const statements: TxStatement[] = [
        buildJournalEntryStatement(companyId, {
          reference,
          description: `مخصص الإجازات غير المستخدمة ${year} — ${employees} موظف`,
          date: yearEnd,
          totalAmount: abs,
          entries:
            delta > 0
              ? [
                  { accountId: salariesAcc, debit: abs, credit: 0, memo: `مخصص إجازات ${year}` },
                  { accountId: provisionAcc, debit: 0, credit: abs, memo: `التزام إجازات ${year}` },
                ]
              : [
                  { accountId: provisionAcc, debit: abs, credit: 0, memo: `عكس فائض مخصص ${year}` },
                  { accountId: salariesAcc, debit: 0, credit: abs, memo: `عكس فائض مخصص ${year}` },
                ],
        }),
      ];
      const result = await runTransaction(statements);
      if (!result.success) return { success: false, error: result.error };
      await logAudit({
        companyId,
        userId: safeUserId(userId) || 'system',
        action: 'post',
        tableName: 'employees',
        recordId: reference,
        newValues: { year, employees, target, previous: Math.round(current * 100) / 100, posted: delta },
      }).catch(() => undefined);
      return { success: true, data: { reference, employees, amount: delta } };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteEndOfService(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      const adapter = await getDbAdapter();
      // Only draft/cancelled may be deleted — approved/paid records carry JEs.
      // Phase-71: status pre-read via typed RPC on desktop.
      let st: string | undefined;
      if (isElectronPg()) {
        const readRes = await invokeHrRpc('getEndOfServiceById', { id });
        if (!readRes.success) return { success: false, error: readRes.error };
        st = readRes.rows?.[0]?.status as string | undefined;
      } else {
        const statusRes = await adapter.query<{ status: string }>(
          `SELECT status FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid LIMIT 1`,
          [id, companyId],
        );
        st = statusRes.rows?.[0]?.status;
      }
      if (!st) return { success: false, error: 'السجل غير موجود.' };
      if (st === 'approved' || st === 'paid') {
        return { success: false, error: `لا يمكن حذف سجل ${st === 'paid' ? 'مدفوع' : 'معتمد'} — له قيود محاسبية مرتبطة.` };
      }
      if (isElectronPg()) {
        const result = await invokeHrRpc('deleteEndOfService', { id });
        return { success: result.success, error: result.error };
      }
      const result = await adapter.query('DELETE FROM end_of_service WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Departments ───────────────────────────────────────────────────────────
  // Departments and payroll components are `db:rpc:hr.*` channels (Phase 0
  // tranche 9). On the desktop the company and the audit user come from the
  // session, so `created_by`/`updated_by` are not caller-chosen; the PGlite
  // fallback below keeps the explicit `company_id = $N` filters.
  async getDepartments(companyId: string): Promise<{ success: boolean; data?: Department[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getDepartments');
        if (!result.success) return { success: false, error: result.error };
        return {
          success: true,
          data: (result.rows || []).map((r: Record<string, unknown>) => mapDepartmentRow(r)),
        };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT d.id, d.company_id, d.name, d.manager_id, mu.full_name AS manager_name,
                (SELECT COUNT(*)::int FROM employees e WHERE e.department_id = d.id AND e.company_id = d.company_id) AS employee_count
           FROM departments d
           LEFT JOIN users mu ON d.manager_id = mu.id
          WHERE d.company_id = $1::uuid
          ORDER BY d.name`,
        [companyId],
      );
      if (!result.success) return { success: false, error: result.error };
      return {
        success: true,
        data: (result.rows || []).map((r: Record<string, unknown>) => mapDepartmentRow(r)),
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createDepartment(data: { companyId: string; name: string; managerId?: string }, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, data.companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!data.name || !data.name.trim()) return { success: false, error: 'اسم القسم مطلوب.' };
      if (isElectronPg()) {
        const result = await invokeHrRpc('createDepartment', { name: data.name, managerId: data.managerId });
        if (!result.success) return { success: false, error: result.error };
        if (result.rows?.[0]?.id) return { success: true, id: String(result.rows[0].id) };
        return { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `INSERT INTO departments (company_id, name, manager_id, created_by, updated_by)
         VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid) RETURNING id`,
        [data.companyId, data.name.trim(), data.managerId || null, safeUserId(_userId), safeUserId(_userId)],
      );
      if (result.success && result.rows?.[0]) return { success: true, id: String(result.rows[0].id) };
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updateDepartment(id: string, companyId: string, data: { name?: string; managerId?: string | null }, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (data.name !== undefined && !data.name.trim()) return { success: false, error: 'اسم القسم مطلوب.' };
      if (data.name === undefined && data.managerId === undefined) return { success: true };
      if (isElectronPg()) {
        const result = await invokeHrRpc('updateDepartment', { id, name: data.name, managerId: data.managerId });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.name !== undefined) { fields.push(`name = $${idx++}`); values.push(data.name.trim()); }
      if (data.managerId !== undefined) { fields.push(`manager_id = $${idx++}::uuid`); values.push(data.managerId || null); }
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      values.push(id);
      values.push(companyId);
      const result = await adapter.query(
        `UPDATE departments SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`,
        values,
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async deleteDepartment(id: string, companyId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('deleteDepartment', { id });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      // Guard: a department with linked employees must not be deleted —
      // moving the employees first is the user's job. The desktop channel runs
      // this as one statement (count and delete in the same snapshot); here it
      // stays as two statements, which is what PGlite has always done.
      const count = await adapter.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM employees WHERE department_id = $1::uuid AND company_id = $2::uuid`,
        [id, companyId],
      );
      const linked = Number(count.rows?.[0]?.cnt || 0);
      if (linked > 0) {
        return { success: false, error: `لا يمكن حذف القسم لوجود ${linked} موظف مرتبط به — انقل الموظفين إلى قسم آخر أولاً.` };
      }
      const result = await adapter.query('DELETE FROM departments WHERE id = $1::uuid AND company_id = $2::uuid', [id, companyId]);
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Payroll Components (unified API — the engine + AI + UI all call these) ──
  async getPayrollComponentsList(companyId: string): Promise<{ success: boolean; data?: PayrollComponent[]; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getPayrollComponentsList');
        if (!result.success) return { success: false, error: result.error };
        return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapPayrollComponentRow(r)) };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `SELECT * FROM payroll_components WHERE company_id = $1::uuid ORDER BY type, name_ar`,
        [companyId],
      );
      if (!result.success) return { success: false, error: result.error };
      return { success: true, data: (result.rows || []).map((r: Record<string, unknown>) => mapPayrollComponentRow(r)) };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async createPayrollComponent(data: {
    companyId: string;
    nameAr: string;
    nameEn?: string;
    code?: string;
    type: PayrollComponent['type'];
    calculationMethod?: PayrollComponent['calculationMethod'];
    defaultAmount?: number;
    isActive?: boolean;
  }, _userId?: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
      const cidValidation = validateInput(companyIdSchema, data.companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (!data.nameAr || !data.nameAr.trim()) return { success: false, error: 'اسم المكوّن بالعربية مطلوب.' };
      if (data.defaultAmount !== undefined && (!Number.isFinite(Number(data.defaultAmount)) || Number(data.defaultAmount) < 0)) {
        return { success: false, error: 'قيمة المكوّن لا يمكن أن تكون سالبة.' };
      }
      const validTypes = ['earning', 'deduction', 'tax', 'insurance', 'net'] as const;
      const validMethods = ['fixed', 'percentage', 'formula'] as const;
      const type = validTypes.includes(data.type) ? data.type : null;
      if (!type) return { success: false, error: 'نوع المكوّن غير صالح (earning/deduction/tax/insurance/net).' };
      const method = (data.calculationMethod && validMethods.includes(data.calculationMethod)) ? data.calculationMethod : 'fixed';
      if (isElectronPg()) {
        // The three affect_* columns are DERIVED from the type on the main side.
        // They are not sent: a payload that could set them would let a caller
        // mark a deduction as part of gross salary and move every payroll total.
        const result = await invokeHrRpc('createPayrollComponent', {
          nameAr: data.nameAr,
          nameEn: data.nameEn,
          code: data.code,
          type,
          calculationMethod: method,
          defaultAmount: data.defaultAmount,
          isActive: data.isActive,
        });
        if (result.rows?.[0]?.id) return { success: true, id: String(result.rows[0].id) };
        return { success: false, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `INSERT INTO payroll_components (company_id, name_ar, name_en, code, type, calculation_method, default_amount, affects_gross_salary, affects_tax, affects_social_insurance, is_active, created_by, updated_by)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::uuid, $13::uuid) RETURNING id`,
        [data.companyId, data.nameAr.trim(), data.nameEn || null, data.code || null, type, method, data.defaultAmount ?? 0, type === 'earning', type === 'tax', type === 'insurance', data.isActive ?? true, safeUserId(_userId), safeUserId(_userId)],
      );
      if (result.success && result.rows?.[0]) return { success: true, id: String(result.rows[0].id) };
      return { success: false, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  async updatePayrollComponent(id: string, companyId: string, data: {
    nameAr?: string;
    nameEn?: string;
    code?: string;
    type?: PayrollComponent['type'];
    calculationMethod?: PayrollComponent['calculationMethod'];
    defaultAmount?: number;
    isActive?: boolean;
  }, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (data.nameAr !== undefined && !data.nameAr.trim()) return { success: false, error: 'اسم المكوّن بالعربية مطلوب.' };
      if (data.defaultAmount !== undefined && (!Number.isFinite(Number(data.defaultAmount)) || Number(data.defaultAmount) < 0)) {
        return { success: false, error: 'قيمة المكوّن لا يمكن أن تكون سالبة.' };
      }
      const validTypes = ['earning', 'deduction', 'tax', 'insurance', 'net'] as const;
      const validMethods = ['fixed', 'percentage', 'formula'] as const;
      if (data.type !== undefined && !validTypes.includes(data.type)) return { success: false, error: 'نوع المكوّن غير صالح.' };
      if (data.calculationMethod !== undefined && !validMethods.includes(data.calculationMethod)) return { success: false, error: 'طريقة الحساب غير صالحة.' };
      if (isElectronPg()) {
        const result = await invokeHrRpc('updatePayrollComponent', {
          id,
          nameAr: data.nameAr,
          nameEn: data.nameEn,
          code: data.code,
          type: data.type,
          calculationMethod: data.calculationMethod,
          defaultAmount: data.defaultAmount,
          isActive: data.isActive,
        });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const fields: string[] = [];
      const values: unknown[] = [];
      let idx = 1;
      if (data.nameAr !== undefined) { fields.push(`name_ar = $${idx++}`); values.push(data.nameAr.trim()); }
      if (data.nameEn !== undefined) { fields.push(`name_en = $${idx++}`); values.push(data.nameEn || null); }
      if (data.code !== undefined) { fields.push(`code = $${idx++}`); values.push(data.code || null); }
      if (data.type !== undefined) { fields.push(`type = $${idx++}`); values.push(data.type); }
      if (data.calculationMethod !== undefined) { fields.push(`calculation_method = $${idx++}`); values.push(data.calculationMethod); }
      if (data.defaultAmount !== undefined) { fields.push(`default_amount = $${idx++}`); values.push(data.defaultAmount); }
      if (data.isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(data.isActive); }
      if (fields.length === 0) return { success: true };
      fields.push(`updated_by = $${idx++}::uuid`);
      values.push(safeUserId(_userId));
      fields.push('updated_at = NOW()');
      values.push(id);
      values.push(companyId);
      const result = await adapter.query(
        `UPDATE payroll_components SET ${fields.join(', ')} WHERE id = $${idx}::uuid AND company_id = $${idx + 1}::uuid`,
        values,
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  /**
   * Soft delete only — components may be referenced by past payroll runs so a
   * HARD delete is unsafe; deactivation keeps history intact.
   */
  async deactivatePayrollComponent(id: string, companyId: string, _userId?: string): Promise<{ success: boolean; error?: string }> {
    try {
      const idValidation = validateInput(idCompanySchema, { id, companyId });
      if (!idValidation.success) return { success: false, error: idValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('deactivatePayrollComponent', { id });
        return { success: result.success, error: result.error };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `UPDATE payroll_components SET is_active = false, updated_by = $3::uuid, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid`,
        [id, companyId, safeUserId(_userId)],
      );
      return { success: result.success, error: result.error };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },

  // ─── Dashboard KPIs ────────────────────────────────────────────────────────────
  /**
   * Company-wide HR aggregates for the hub + page KPI cards. Every count is
   * computed over the FULL tables — pages used to derive KPIs from the
   * current paginated page (25 rows), which silently under-reported as soon
   * as a company grew past one page.
   */
  async getHrKpis(companyId: string): Promise<{
    success: boolean;
    data?: {
      totalEmployees: number;
      activeEmployees: number;
      inactiveEmployees: number;
      /** Sum of base salaries of ACTIVE employees (monthly payroll mass). */
      activePayrollMass: number;
      pendingLeaves: number;
      approvedLeaves: number;
      rejectedLeaves: number;
      payrollDrafts: number;
      payrollPosted: number;
      eosDrafts: number;
      eosApproved: number;
      /** Live EOS liability: Σ amounts of draft/approved/paid records. */
      eosLiabilityTotal: number;
      totalPayrollAmount: number;
    };
    error?: string;
  }> {
    try {
      const cidValidation = validateInput(companyIdSchema, companyId);
      if (!cidValidation.success) return { success: false, error: cidValidation.error };
      if (isElectronPg()) {
        const result = await invokeHrRpc('getHrKpis');
        if (!result.success) return { success: false, error: result.error };
        const row = result.rows?.[0] || {};
        return {
          success: true,
          data: {
            totalEmployees: Number(row.total_employees || 0),
            activeEmployees: Number(row.active_employees || 0),
            inactiveEmployees: Number(row.inactive_employees || 0),
            activePayrollMass: Number(row.active_payroll_mass || 0),
            pendingLeaves: Number(row.pending_leaves || 0),
            approvedLeaves: Number(row.approved_leaves || 0),
            rejectedLeaves: Number(row.rejected_leaves || 0),
            payrollDrafts: Number(row.payroll_drafts || 0),
            payrollPosted: Number(row.payroll_posted || 0),
            eosDrafts: Number(row.eos_drafts || 0),
            eosApproved: Number(row.eos_approved || 0),
            eosLiabilityTotal: Number(row.eos_liability || 0),
            totalPayrollAmount: Number(row.total_payroll || 0),
          },
        };
      }
      const adapter = await getDbAdapter();
      const [empResult, activeResult, leavesResult, payrollResult, massResult, leaveStatusResult, runStatusResult, eosResult] = await Promise.all([
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM employees WHERE company_id = $1`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM employees WHERE company_id = $1 AND is_active = true`,
          [companyId],
        ),
        adapter.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM leaves WHERE company_id = $1 AND status = 'pending'`,
          [companyId],
        ),
        adapter.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(pl.net_salary), 0) AS total
             FROM payroll_lines pl
             JOIN payroll_runs pr ON pl.payroll_run_id = pr.id
             JOIN employees e ON pl.employee_id = e.id
            WHERE pr.company_id = $1
              AND e.company_id = $1
              AND pr.status = 'posted'`,
          [companyId],
        ),
        adapter.query<{ total: string | number }>(
          `SELECT COALESCE(SUM(base_salary), 0) AS total FROM employees WHERE company_id = $1 AND is_active = true`,
          [companyId],
        ),
        adapter.query<{ status: string; cnt: string | number }>(
          `SELECT status, COUNT(*)::int AS cnt FROM leaves WHERE company_id = $1 AND status IN ('approved', 'rejected') GROUP BY status`,
          [companyId],
        ),
        adapter.query<{ status: string; cnt: string | number }>(
          `SELECT status, COUNT(*)::int AS cnt FROM payroll_runs WHERE company_id = $1 AND status IN ('draft', 'posted') GROUP BY status`,
          [companyId],
        ),
        adapter.query<{ status: string; cnt: string | number; total: string | number }>(
          `SELECT status, COUNT(*)::int AS cnt, COALESCE(SUM(eos_amount), 0) AS total FROM end_of_service WHERE company_id = $1 AND status IN ('draft', 'approved', 'paid') GROUP BY status`,
          [companyId],
        ),
      ]);
      const byStatus = (rows: Array<{ status: string; cnt: string | number }> | undefined, key: string) =>
        Number((rows || []).find((r) => r.status === key)?.cnt || 0);
      const eosRows = (eosResult.rows || []) as Array<{ status: string; cnt: string | number; total: string | number }>;
      const activeEmployees = Number(activeResult.rows?.[0]?.cnt || 0);
      const totalEmployees = Number(empResult.rows?.[0]?.cnt || 0);
      return {
        success: true,
        data: {
          totalEmployees,
          activeEmployees,
          inactiveEmployees: Math.max(0, totalEmployees - activeEmployees),
          activePayrollMass: Number(massResult.rows?.[0]?.total || 0),
          pendingLeaves: Number(leavesResult.rows?.[0]?.cnt || 0),
          approvedLeaves: byStatus(leaveStatusResult.rows, 'approved'),
          rejectedLeaves: byStatus(leaveStatusResult.rows, 'rejected'),
          payrollDrafts: byStatus(runStatusResult.rows, 'draft'),
          payrollPosted: byStatus(runStatusResult.rows, 'posted'),
          eosDrafts: byStatus(eosRows, 'draft'),
          eosApproved: byStatus(eosRows, 'approved'),
          eosLiabilityTotal: Number(eosRows.reduce((s, r) => s + (Number(r.total) || 0), 0)),
          totalPayrollAmount: Number(payrollResult.rows?.[0]?.total || 0),
        },
      };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  },
};

function mapEmployeeRow(r: Record<string, unknown>): Employee {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    employeeNumber: String(r.employee_number),
    fullName: String(r.full_name),
    nationalId: r.national_id ? String(r.national_id) : undefined,
    phone: r.phone ? String(r.phone) : undefined,
    email: r.email ? String(r.email) : undefined,
    address: r.address ? String(r.address) : undefined,
    departmentId: r.department_id ? String(r.department_id) : undefined,
    departmentName: r.department_name ? String(r.department_name) : undefined,
    position: r.position ? String(r.position) : undefined,
    grade: r.grade ? String(r.grade) : undefined,
    hireDate: r.hire_date ? dateOnly(r.hire_date) : undefined,
    terminationDate: r.termination_date ? dateOnly(r.termination_date) : undefined,
    baseSalary: r.base_salary !== undefined && r.base_salary !== null ? Number(r.base_salary) : undefined,
    openingBalance: r.opening_balance !== undefined && r.opening_balance !== null ? Number(r.opening_balance) : undefined,
    openingBalancePosted: r.opening_balance_posted === undefined || r.opening_balance_posted === null
      ? undefined
      : (r.opening_balance_posted === true || r.opening_balance_posted === 'true'),
    isActive: r.is_active === true || r.is_active === 'true',
    photoUrl: r.photo_url ? String(r.photo_url) : undefined,
    attachments: r.attachments ? (typeof r.attachments === 'string' ? JSON.parse(r.attachments) : r.attachments) : undefined,
  };
}

/** Local "HH:mm" from a timestamptz/Date value (page tables split on ':'). */
function punchTime(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const d = value instanceof Date ? value : new Date(String(value));
  if (isNaN(d.getTime())) return undefined;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function mapAttendanceRow(r: Record<string, unknown>): AttendanceRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    employeeId: String(r.employee_id),
    employeeName: r.employee_name ? String(r.employee_name) : undefined,
    // toDateString (Phase 45 guard): pg returns Date objects for date columns —
    // String(date) yields locale text that never matches a "YYYY-MM-DD" filter.
    date: toDateString(r.date) ?? String(r.date),
    checkIn: punchTime(r.check_in),
    checkOut: punchTime(r.check_out),
    overtimeHours: r.overtime_hours ? Number(r.overtime_hours) : undefined,
    status: String(r.status) as AttendanceRecord['status'],
    notes: r.notes ? String(r.notes) : undefined,
  };
}

function mapPayrollRunRow(r: Record<string, unknown>): PayrollRun {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    month: Number(r.month),
    year: Number(r.year),
    totalAmount: Number(r.total_amount) || 0,
    status: String(r.status) as PayrollRun['status'],
    runNumber: r.run_number ? String(r.run_number) : undefined,
    notes: r.notes ? String(r.notes) : undefined,
    lines: [],
  };
}

function mapPayrollLineRow(r: Record<string, unknown>): PayrollLine {
  return {
    id: String(r.id),
    payrollRunId: String(r.payroll_run_id),
    employeeId: String(r.employee_id),
    employeeName: r.employee_name ? String(r.employee_name) : '',
    baseSalary: Number(r.base_salary) || 0,
    allowances: Number(r.allowances) || 0,
    deductions: Number(r.deductions) || 0,
    overtime: Number(r.overtime) || 0,
    netSalary: Number(r.net_salary) || 0,
  };
}function mapLeaveRow(r: Record<string, unknown>): Leave {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    employeeId: String(r.employee_id),
    employeeName: r.employee_name ? String(r.employee_name) : undefined,
    leaveType: String(r.type) as Leave['leaveType'],
    startDate: dateOnly(r.start_date),
    endDate: dateOnly(r.end_date),
    days: Number(r.days) || 0,
    status: String(r.status) as Leave['status'],
    approvedBy: r.approved_by ? String(r.approved_by) : undefined,
    approvedAt: r.approved_at ? String(r.approved_at) : undefined,
    reason: r.reason ? String(r.reason) : undefined,
  };
}

function mapEosRow(r: Record<string, unknown>): EndOfService {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    employeeId: String(r.employee_id),
    employeeName: r.employee_name ? String(r.employee_name) : undefined,
    terminationDate: dateOnly(r.termination_date),
    serviceYears: Number(r.service_years) || 0,
    lastSalary: Number(r.last_salary) || 0,
    eosAmount: Number(r.eos_amount) || 0,
    reason: String(r.reason) as EndOfService['reason'],
    status: String(r.status) as EndOfService['status'],
    cashBoxId: r.cash_box_id ? String(r.cash_box_id) : undefined,
    paidAt: r.paid_at ? String(r.paid_at) : undefined,
    notes: r.notes ? String(r.notes) : undefined,
  };
}

function mapDepartmentRow(r: Record<string, unknown>): Department {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    name: String(r.name),
    managerId: r.manager_id ? String(r.manager_id) : undefined,
    managerName: r.manager_name ? String(r.manager_name) : undefined,
    employeeCount: Number(r.employee_count) || 0,
    createdAt: r.created_at ? String(r.created_at) : undefined,
  };
}

function mapPayrollComponentRow(r: Record<string, unknown>): PayrollComponent {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    nameAr: String(r.name_ar),
    nameEn: r.name_en ? String(r.name_en) : undefined,
    code: r.code ? String(r.code) : undefined,
    type: String(r.type) as PayrollComponent['type'],
    calculationMethod: String(r.calculation_method || 'fixed') as PayrollComponent['calculationMethod'],
    defaultAmount: Number(r.default_amount) || 0,
    affectsGrossSalary: r.affects_gross_salary === true,
    affectsTax: r.affects_tax === true,
    affectsSocialInsurance: r.affects_social_insurance === true,
    isActive: r.is_active === true,
    defaultAccountId: r.default_account_id ? String(r.default_account_id) : undefined,
    createdAt: r.created_at ? String(r.created_at) : undefined,
  };
}