/**
 * HR Payroll Engine — Pure Functions (Single Source of Truth)
 *
 * EVERY financial calculation in the HR module lives here. The API layer,
 * the React pages, and the AI agent tools all import these same functions —
 * no caller may store its own computed numbers. The API layer re-computes
 * and persists what these functions return (client-supplied derived values
 * are ignored server-side).
 *
 * Design rules:
 *  - Pure: no DB, no I/O, no side effects — fully unit-testable.
 *  - Policy-driven: multipliers, work hours, leave entitlements come from
 *    company HR settings (drizzle/0014_hr_professional.sql defaults), never
 *    hardcoded inside formulas.
 *  - Money: rounded to 2 decimals at the boundary (round2), intermediate
 *    math kept in full precision.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export interface HrPolicy {
  /** Annual leave entitlement (days/year). Default 21. */
  annualLeaveDays: number;
  /** Sick leave entitlement (days/year). Default 30. */
  sickLeaveDays: number;
  /** Emergency leave entitlement (days/year). Default 30. */
  emergencyLeaveDays: number;
  /** Overtime pay multiplier. Default 1.5. */
  overtimeRate: number;
  /** Standard work hours per day. Default 8. */
  standardWorkHours: number;
  /** Minutes after official start that still count as on-time. Default 15. */
  lateGraceMinutes: number;
  /** EOS multiplier for the first 5 service years (of monthly salary). Default 0.5. */
  eosFirstYearsMultiplier: number;
  /** EOS multiplier for service years beyond 5 (of monthly salary). Default 1. */
  eosBeyondYearsMultiplier: number;
  /** Official work-day start "HH:mm" — the anchor for late derivation. Default '08:00'. */
  workStartTime: string;
  /**
   * Deduct approved unpaid-leave days and absent days from payroll
   * (daily rate = baseSalary / 30). Default true — unpaid leave and
   * unexcused absence are not paid time. Companies that pay absences
   * in full can switch this off in HR policies.
   */
  deductUnpaidAndAbsent: boolean;
}

export const DEFAULT_HR_POLICY: HrPolicy = {
  annualLeaveDays: 21,
  sickLeaveDays: 30,
  emergencyLeaveDays: 30,
  overtimeRate: 1.5,
  standardWorkHours: 8,
  lateGraceMinutes: 15,
  eosFirstYearsMultiplier: 0.5,
  eosBeyondYearsMultiplier: 1,
  workStartTime: '08:00',
  deductUnpaidAndAbsent: true,
};

/** Leave entitlement key per leave type. `unpaid` has NO entitlement cap. */
export const LEAVE_ENTITLEMENT_KEY: Record<string, keyof HrPolicy | null> = {
  annual: 'annualLeaveDays',
  sick: 'sickLeaveDays',
  emergency: 'emergencyLeaveDays',
  unpaid: null,
};

export type PayrollComponentType = 'earning' | 'deduction' | 'tax' | 'insurance' | 'net';
export type PayrollCalcMethod = 'fixed' | 'percentage';

export interface PayrollComponentRule {
  code: string;
  nameAr: string;
  type: PayrollComponentType;
  calculationMethod: PayrollCalcMethod;
  /** fixed: absolute amount; percentage: % of base salary. */
  defaultAmount: number;
}

export interface PayrollLineInput {
  employeeId: string;
  employeeName?: string;
  /** Monthly base salary from the employee card (source of truth). */
  baseSalary: number;
  /** Overtime hours worked (usually aggregated from attendance). */
  overtimeHours: number;
  /**
   * Days of this payroll period the employee actually serves (intersection
   * of [hireDate, terminationDate] with the period month). Defaults to a
   * full period — mid-month hires/leavers are prorated by
   * payableDays / periodDays. Use computePayableDaysInPeriod to derive it.
   */
  payableDays?: number;
  /** Calendar days in the period month (28–31). Defaults to 30. */
  periodDays?: number;
  /**
   * Approved unpaid-leave days + absent days inside the period. Deducted at
   * the daily rate (full base / 30) when policy.deductUnpaidAndAbsent is on.
   * Silently capped at payableDays so a day can never be deducted twice
   * (e.g. an absence recorded on top of an unpaid-leave day).
   */
  unpaidDays?: number;
}

export interface PayrollLineOverride {
  employeeId: string;
  /** Replace a component value for this employee (fixed amount). */
  components?: Partial<Record<string, number>>;
  /**
   * Signed allowances/deductions adjustments applied AFTER components
   * (negative lowers the component total — this is how the UI sends
   * "total I want − component total"). Final totals are clamped ≥ 0 and
   * deductions are capped at gross, so a bad adjustment can never produce
   * a negative allowance/deduction or a negative net.
   */
  extraAllowances?: number;
  extraDeductions?: number;
}

export interface ComputedPayrollLine {
  employeeId: string;
  employeeName?: string;
  baseSalary: number;
  /** Sum of active EARNING components (allowances). */
  allowances: number;
  /** Sum of DEDUCTION/TAX/INSURANCE components. */
  deductions: number;
  /** Overtime pay = hourlyRate × overtimeHours × overtimeRate. */
  overtime: number;
  overtimeHours: number;
  netSalary: number;
  /** Gross payroll expense = base + allowances + overtime (before deductions). */
  gross: number;
  /** Days of the period actually served (proration input, echoed for the UI). */
  payableDays: number;
  /** Unpaid/absent days deducted from this line (0 when the policy is off). */
  unpaidDays: number;
  /**
   * Deductions that exceeded gross and therefore could NOT be taken this
   * period (deductions are capped at gross so the JE always balances and
   * net never goes negative). > 0 means HR must carry the excess forward
   * manually — the UI surfaces it as a warning.
   */
  excessDeductions: number;
}

export interface ComputedPayroll {
  lines: ComputedPayrollLine[];
  totalGross: number;
  totalDeductions: number;
  totalNet: number;
  totalOvertimeHours: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function toNum(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : fallback;
}

function toBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === null || v === undefined || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return fallback;
}

/** Validate/normalize an "HH:mm" work-start time; falls back to the default. */
export function normalizeWorkStartTime(v: unknown): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
  if (!m) return DEFAULT_HR_POLICY.workStartTime;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return DEFAULT_HR_POLICY.workStartTime;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

/** Coerce raw settings rows (strings from DB) into a full HrPolicy. */
export function buildPolicy(rows: Record<string, unknown>): HrPolicy {
  return {
    annualLeaveDays: toNum(rows['hr.leave.annualDays'], DEFAULT_HR_POLICY.annualLeaveDays),
    sickLeaveDays: toNum(rows['hr.leave.sickDays'], DEFAULT_HR_POLICY.sickLeaveDays),
    emergencyLeaveDays: toNum(rows['hr.leave.emergencyDays'], DEFAULT_HR_POLICY.emergencyLeaveDays),
    overtimeRate: toNum(rows['hr.overtimeRate'], DEFAULT_HR_POLICY.overtimeRate),
    standardWorkHours: toNum(rows['hr.standardWorkHours'], DEFAULT_HR_POLICY.standardWorkHours),
    lateGraceMinutes: toNum(rows['hr.lateGraceMinutes'], DEFAULT_HR_POLICY.lateGraceMinutes),
    eosFirstYearsMultiplier: toNum(rows['hr.eos.firstYearsMultiplier'], DEFAULT_HR_POLICY.eosFirstYearsMultiplier),
    eosBeyondYearsMultiplier: toNum(rows['hr.eos.beyondYearsMultiplier'], DEFAULT_HR_POLICY.eosBeyondYearsMultiplier),
    workStartTime: normalizeWorkStartTime(rows['hr.workStartTime']),
    deductUnpaidAndAbsent: toBool(rows['hr.payroll.deductUnpaidAbsences'], DEFAULT_HR_POLICY.deductUnpaidAndAbsent),
  };
}

/** Calendar days in a month (month is 1-based). */
export function daysInMonth(year: number, month: number): number {
  if (!Number.isFinite(year) || month < 1 || month > 12) return 30;
  return new Date(year, month, 0).getDate();
}

function fmtLocalDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Days of the period month (year/month, month 1-based) covered by the
 * employee's service window [hireDate, terminationDate]. A missing
 * hireDate means "employed for the whole period" (legacy cards); a window
 * that does not intersect the period returns 0 — the employee must not
 * appear on that period's payroll at all.
 */
export function computePayableDaysInPeriod(
  hireDate: string | null | undefined,
  terminationDate: string | null | undefined,
  year: number,
  month: number,
): number {
  const total = daysInMonth(year, month);
  if (!hireDate) return total;
  const hire = String(hireDate).slice(0, 10);
  const periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
  const periodEnd = fmtLocalDate(new Date(year, month, 0));
  const start = hire > periodStart ? hire : periodStart;
  const term = terminationDate ? String(terminationDate).slice(0, 10) : periodEnd;
  const end = term < periodEnd ? term : periodEnd;
  return computeLeaveDays(start, end);
}

/**
 * Inclusive days of [startDate, endDate] that fall inside one calendar
 * year — a leave spanning New Year is charged to BOTH years pro-rata
 * instead of entirely to its start year.
 */
export function computeLeaveDaysInYear(startDate: string, endDate: string, year: number): number {
  if (!startDate || !endDate || !Number.isFinite(year)) return 0;
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const s = startDate.slice(0, 10) > yearStart ? startDate.slice(0, 10) : yearStart;
  const e = endDate.slice(0, 10) < yearEnd ? endDate.slice(0, 10) : yearEnd;
  return computeLeaveDays(s, e);
}

// ─── Leaves ──────────────────────────────────────────────────────────────────

/** Inclusive day count between two YYYY-MM-DD dates; 0 when invalid range. */
export function computeLeaveDays(startDate: string, endDate: string): number {
  if (!startDate || !endDate) return 0;
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T00:00:00`);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return 0;
  const diffDays = Math.ceil((end.getTime() - start.getTime()) / 86_400_000);
  return diffDays >= 0 ? diffDays + 1 : 0;
}

/** True when [start,end] intersects any existing [start,end] range. */
export function leavesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

export interface LeaveBalanceInput {
  leaveType: string;
  /** Approved + pending days of this type within the same calendar year. */
  usedDays: number;
  policy: HrPolicy;
}

export interface LeaveBalance {
  leaveType: string;
  entitled: number;
  used: number;
  remaining: number;
  /** unpaid leaves are uncapped. */
  uncapped: boolean;
}

export function computeLeaveBalance(input: LeaveBalanceInput): LeaveBalance {
  const key = LEAVE_ENTITLEMENT_KEY[input.leaveType] ?? null;
  if (key === null) {
    return { leaveType: input.leaveType, entitled: Infinity, used: input.usedDays, remaining: Infinity, uncapped: true };
  }
  const entitled = Math.max(0, toNum(input.policy[key]));
  const used = Math.max(0, input.usedDays);
  return { leaveType: input.leaveType, entitled, used, remaining: round2(Math.max(0, entitled - used)), uncapped: false };
}

// ─── Payroll ─────────────────────────────────────────────────────────────────

/**
 * Compute ONE payroll line from the employee card + component rules.
 *
 * netSalary = base + Σ(earnings) + overtime − Σ(deductions)
 * overtime  = (base / 30 / standardWorkHours) × overtimeHours × overtimeRate
 *
 * Overrides (per-employee) replace component values or add direct extras —
 * used by the UI preview table so the user adjusts ONE place and the server
 * recomputes the same way.
 */
export function computePayrollLine(
  input: PayrollLineInput,
  components: PayrollComponentRule[],
  policy: HrPolicy,
  override?: PayrollLineOverride,
): ComputedPayrollLine {
  const fullBase = Math.max(0, toNum(input.baseSalary));
  const otHours = Math.max(0, toNum(input.overtimeHours));

  // Proration: an employee who serves only part of the period (hired or
  // leaving mid-month) is paid payableDays/periodDays of the monthly base
  // and of fixed components. Percentage components apply to the prorated
  // base. The overtime HOURLY rate always uses the full monthly base —
  // an hour of overtime is worth the same in a partial month.
  const periodDaysRaw = toNum(input.periodDays);
  const periodDays = periodDaysRaw > 0 ? periodDaysRaw : 30;
  const payableRaw = input.payableDays === undefined || input.payableDays === null ? periodDays : toNum(input.payableDays);
  const payableDays = round2(Math.min(periodDays, Math.max(0, payableRaw)));
  const factor = periodDays > 0 ? payableDays / periodDays : 1;
  const base = round2(fullBase * factor);

  let allowances = 0;
  let deductions = 0;
  for (const c of components) {
    if (c.type === 'net') continue; // 'net' components are display-only
    // Component amounts can never be negative — a negative earning would
    // silently shrink gross and a negative deduction inflate net.
    let value = Math.max(0, toNum(c.defaultAmount));
    if (override?.components && c.code in override.components) {
      value = Math.max(0, toNum(override.components[c.code]));
    }
    if (c.calculationMethod === 'percentage') value = (base * value) / 100;
    else value = value * factor;
    if (c.type === 'earning') allowances += value;
    else deductions += value; // deduction | tax | insurance
  }

  const hourlyRate = policy.standardWorkHours > 0 ? fullBase / 30 / policy.standardWorkHours : 0;
  const overtime = round2(hourlyRate * otHours * Math.max(0, policy.overtimeRate));

  // Signed adjustments (see PayrollLineOverride): clamped at the TOTAL
  // level below, never per-adjustment.
  const extraAllow = toNum(override?.extraAllowances);
  const extraDeduct = toNum(override?.extraDeductions);

  // Unpaid-leave / absence deduction at the conventional daily rate.
  const deductEnabled = policy.deductUnpaidAndAbsent !== false;
  const unpaidDays = deductEnabled
    ? round2(Math.min(payableDays, Math.max(0, toNum(input.unpaidDays))))
    : 0;
  const absenceDeduction = round2((fullBase / 30) * unpaidDays);

  allowances = round2(Math.max(0, allowances + extraAllow));
  const deductionsPre = round2(Math.max(0, deductions + extraDeduct)) + absenceDeduction;
  const gross = round2(base + allowances + overtime);
  // Deductions are capped at gross: net can never go negative, and the
  // posting JE (Dr gross / Cr net / Cr deductions) always balances. The
  // untaken remainder is reported, not silently dropped.
  const cappedDeductions = round2(Math.min(round2(deductionsPre), gross));
  const excessDeductions = round2(Math.max(0, round2(deductionsPre) - cappedDeductions));
  const netSalary = round2(gross - cappedDeductions);

  return {
    employeeId: input.employeeId,
    employeeName: input.employeeName,
    baseSalary: base,
    allowances,
    deductions: cappedDeductions,
    overtime,
    overtimeHours: otHours,
    netSalary,
    gross,
    payableDays,
    unpaidDays,
    excessDeductions,
  };
}

/** Compute a whole run (sorted by input order). */
export function computePayroll(
  lines: PayrollLineInput[],
  components: PayrollComponentRule[],
  policy: HrPolicy,
  overrides?: PayrollLineOverride[],
): ComputedPayroll {
  const byEmp = new Map((overrides || []).map((o) => [o.employeeId, o]));
  const computed = lines.map((l) => computePayrollLine(l, components, policy, byEmp.get(l.employeeId)));
  return {
    lines: computed,
    totalGross: round2(computed.reduce((s, l) => s + l.gross, 0)),
    totalDeductions: round2(computed.reduce((s, l) => s + l.deductions, 0)),
    totalNet: round2(computed.reduce((s, l) => s + l.netSalary, 0)),
    totalOvertimeHours: round2(computed.reduce((s, l) => s + l.overtimeHours, 0)),
  };
}

// ─── End of Service ──────────────────────────────────────────────────────────

export interface ComputedEos {
  /** Service years with 2-decimal precision. */
  serviceYears: number;
  lastSalary: number;
  eosAmount: number;
  /** Breakdown for display: first-5-years portion + beyond-5 portion. */
  firstYearsAmount: number;
  beyondYearsAmount: number;
}

/**
 * Gratuity (Odoo/QuickBooks-style progressive formula, Yemeni/Gulf practice):
 *   first ≤5 years  : lastSalary × firstYearsMultiplier × min(years, 5)
 *   years beyond 5  : lastSalary × beyondYearsMultiplier × max(0, years − 5)
 * `reason` reserved for future reason-sensitive rules — the base formula is
 * policy-configurable so companies can tune multipliers without code changes.
 */
export function computeEos(
  hireDate: string,
  terminationDate: string,
  lastSalary: number,
  _reason: string,
  policy: HrPolicy,
): ComputedEos {
  const salary = Math.max(0, toNum(lastSalary));
  const hire = new Date(`${hireDate}T00:00:00`);
  const term = new Date(`${terminationDate}T00:00:00`);
  if (isNaN(hire.getTime()) || isNaN(term.getTime()) || term < hire) {
    return { serviceYears: 0, lastSalary: salary, eosAmount: 0, firstYearsAmount: 0, beyondYearsAmount: 0 };
  }
  const ms = term.getTime() - hire.getTime();
  const serviceYears = round2(Math.max(0, ms / (365.25 * 86_400_000)));

  const firstMult = Math.max(0, policy.eosFirstYearsMultiplier);
  const beyondMult = Math.max(0, policy.eosBeyondYearsMultiplier);
  const capped = Math.min(serviceYears, 5);
  const beyond = Math.max(0, serviceYears - 5);
  const firstYearsAmount = round2(salary * firstMult * capped);
  const beyondYearsAmount = round2(salary * beyondMult * beyond);

  return {
    serviceYears,
    lastSalary: salary,
    eosAmount: round2(firstYearsAmount + beyondYearsAmount),
    firstYearsAmount,
    beyondYearsAmount,
  };
}

// ─── Attendance ──────────────────────────────────────────────────────────────

export interface DerivedAttendance {
  /** True when checkIn exceeds officialStart + grace. */
  isLate: boolean;
  /** Overtime hours = hours worked − standardWorkHours (≥ 0). */
  overtimeHours: number;
  /** Total hours worked (0 when missing punches). */
  workedHours: number;
}

/**
 * Derive late/overtime from punches + policy. Accepts BOTH punch formats:
 *   - time-only:      "08:00" / "08:00:00"        (UI <input type="time">)
 *   - full timestamp: "2026-08-31 08:00" / "...T08:00:00"  (AI tool / API)
 * `officialStart` is the work-day start "HH:MM" (defaults 08:00 when empty).
 */
export function deriveAttendance(
  checkIn: string,
  checkOut: string,
  policy: HrPolicy,
  officialStart = '08:00',
): DerivedAttendance {
  // Extract the TIME part from either format: "HH:mm[:ss]" possibly preceded
  // by a date ("YYYY-MM-DD HH:mm" or "YYYY-MM-DDTHH:mm"). Anchored at the end
  // so the date digits are never mistaken for hours.
  const toMin = (t: string): number => {
    const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(String(t || '').trim());
    if (!m) return NaN;
    const h = Number(m[1]);
    const mm = Number(m[2]);
    if (h > 23 || mm > 59) return NaN;
    return h * 60 + mm;
  };
  const inMin = toMin(checkIn);
  const outMin = toMin(checkOut);
  if (!Number.isFinite(inMin) || !Number.isFinite(outMin) || outMin <= inMin) {
    return { isLate: false, overtimeHours: 0, workedHours: 0 };
  }
  const startMin = Number.isFinite(toMin(officialStart)) ? toMin(officialStart) : 8 * 60;
  const workedHours = round2((outMin - inMin) / 60);
  const isLate = inMin > startMin + Math.max(0, policy.lateGraceMinutes);
  const overtimeHours = round2(Math.max(0, workedHours - Math.max(0, policy.standardWorkHours)));
  return { isLate, overtimeHours, workedHours };
}
