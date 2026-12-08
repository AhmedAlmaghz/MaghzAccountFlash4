import { describe, it, expect } from 'vitest';
import {
  DEFAULT_HR_POLICY,
  buildPolicy,
  computeLeaveDays,
  computeLeaveDaysInYear,
  computePayableDaysInPeriod,
  daysInMonth,
  leavesOverlap,
  computeLeaveBalance,
  computePayrollLine,
  computePayroll,
  computeEos,
  deriveAttendance,
  normalizeWorkStartTime,
  round2,
} from './payrollEngine';

const policy = DEFAULT_HR_POLICY;

describe('round2', () => {
  it('rounds to 2 decimals with float safety', () => {
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(1.005)).toBe(1.01);
  });
  it('returns 0 for non-finite', () => {
    expect(round2(NaN)).toBe(0);
    expect(round2(Infinity)).toBe(0);
  });
});

describe('buildPolicy', () => {
  it('coerces raw DB strings and applies defaults for missing keys', () => {
    const p = buildPolicy({
      'hr.leave.annualDays': '30',
      'hr.overtimeRate': '2',
      // missing keys → defaults
    });
    expect(p.annualLeaveDays).toBe(30);
    expect(p.overtimeRate).toBe(2);
    expect(p.sickLeaveDays).toBe(30);
    expect(p.standardWorkHours).toBe(8);
    expect(p.eosFirstYearsMultiplier).toBe(0.5);
  });
  it('falls back to defaults on garbage values', () => {
    const p = buildPolicy({ 'hr.overtimeRate': 'abc' });
    expect(p.overtimeRate).toBe(1.5);
  });
  it('parses workStartTime and deductUnpaidAbsences with safe fallbacks', () => {
    expect(buildPolicy({ 'hr.workStartTime': '9:30' }).workStartTime).toBe('09:30');
    expect(buildPolicy({ 'hr.workStartTime': '25:00' }).workStartTime).toBe('08:00');
    expect(buildPolicy({ 'hr.workStartTime': 'garbage' }).workStartTime).toBe('08:00');
    expect(buildPolicy({}).workStartTime).toBe('08:00');
    expect(buildPolicy({ 'hr.payroll.deductUnpaidAbsences': 'false' }).deductUnpaidAndAbsent).toBe(false);
    expect(buildPolicy({ 'hr.payroll.deductUnpaidAbsences': 'true' }).deductUnpaidAndAbsent).toBe(true);
    expect(buildPolicy({}).deductUnpaidAndAbsent).toBe(true);
    expect(normalizeWorkStartTime('7:05')).toBe('07:05');
    expect(normalizeWorkStartTime(undefined)).toBe('08:00');
  });
});

describe('computeLeaveDays', () => {
  it('counts inclusive days', () => {
    expect(computeLeaveDays('2026-08-01', '2026-08-10')).toBe(10);
    expect(computeLeaveDays('2026-08-01', '2026-08-01')).toBe(1);
  });
  it('returns 0 for reversed or invalid ranges', () => {
    expect(computeLeaveDays('2026-08-10', '2026-08-01')).toBe(0);
    expect(computeLeaveDays('', '2026-08-01')).toBe(0);
    expect(computeLeaveDays('garbage', '2026-08-01')).toBe(0);
  });
});

describe('leavesOverlap', () => {
  it('detects intersections', () => {
    expect(leavesOverlap('2026-08-01', '2026-08-10', '2026-08-05', '2026-08-15')).toBe(true);
    expect(leavesOverlap('2026-08-01', '2026-08-10', '2026-08-11', '2026-08-20')).toBe(false);
    expect(leavesOverlap('2026-08-01', '2026-08-10', '2026-08-10', '2026-08-10')).toBe(true);
  });
});

describe('computeLeaveBalance', () => {
  it('caps annual leave at entitlement minus used', () => {
    const b = computeLeaveBalance({ leaveType: 'annual', usedDays: 5, policy });
    expect(b.entitled).toBe(21);
    expect(b.remaining).toBe(16);
    expect(b.uncapped).toBe(false);
  });
  it('returns Infinity for uncapped unpaid leave', () => {
    const b = computeLeaveBalance({ leaveType: 'unpaid', usedDays: 100, policy });
    expect(b.uncapped).toBe(true);
    expect(b.remaining).toBe(Infinity);
  });
  it('never returns negative remaining', () => {
    const b = computeLeaveBalance({ leaveType: 'annual', usedDays: 30, policy });
    expect(b.remaining).toBe(0);
  });
});

const components = [
  { code: 'HOU', nameAr: 'بدل سكن', type: 'earning' as const, calculationMethod: 'fixed' as const, defaultAmount: 150_000 },
  { code: 'TRN', nameAr: 'بدل نقل', type: 'earning' as const, calculationMethod: 'fixed' as const, defaultAmount: 50_000 },
  { code: 'INS', nameAr: 'تأمينات', type: 'deduction' as const, calculationMethod: 'percentage' as const, defaultAmount: 9 },
];

describe('computePayrollLine', () => {
  it('computes base + earnings + overtime − deductions', () => {
    // base 300,000 → hourly = 300000/30/8 = 1250; OT 4h × 1.5 → 7500
    const line = computePayrollLine(
      { employeeId: 'e1', baseSalary: 300_000, overtimeHours: 4 },
      components,
      policy,
    );
    expect(line.allowances).toBe(200_000);
    expect(line.overtime).toBe(7500);
    expect(line.deductions).toBe(27_000); // 9% of base
    expect(line.gross).toBe(507_500);
    expect(line.netSalary).toBe(480_500);
  });

  it('applies per-employee component overrides', () => {
    const line = computePayrollLine(
      { employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 },
      components,
      policy,
      { employeeId: 'e1', components: { HOU: 250_000 } },
    );
    expect(line.allowances).toBe(300_000);
    expect(line.deductions).toBe(9000);
  });

  it('applies extra allowances/deductions AFTER components', () => {
    const line = computePayrollLine(
      { employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 },
      components,
      policy,
      { employeeId: 'e1', extraAllowances: 10_000, extraDeductions: 5000 },
    );
    expect(line.allowances).toBe(210_000);
    expect(line.deductions).toBe(14_000);
  });

  it('ignores net-type components (display-only)', () => {
    const withNet = [...components, { code: 'NET', nameAr: 'الصافي', type: 'net' as const, calculationMethod: 'fixed' as const, defaultAmount: 999_999 }];
    const line = computePayrollLine({ employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 }, withNet, policy);
    expect(line.netSalary).not.toBe(100_000 - 999_999);
  });

  it('treats negative base/overtime as zero (defensive)', () => {
    const line = computePayrollLine({ employeeId: 'e1', baseSalary: -5, overtimeHours: -3 }, components, policy);
    expect(line.baseSalary).toBe(0);
    expect(line.overtimeHours).toBe(0);
    expect(line.overtime).toBe(0);
  });
});

describe('computePayroll (run-level)', () => {
  it('aggregates totals across lines', () => {
    const run = computePayroll(
      [
        { employeeId: 'e1', baseSalary: 300_000, overtimeHours: 4 },
        { employeeId: 'e2', baseSalary: 200_000, overtimeHours: 0 },
      ],
      components,
      policy,
    );
    expect(run.lines).toHaveLength(2);
    expect(run.totalOvertimeHours).toBe(4);
    // gross = 507500 (e1) + 400000 (e2: 200k base + 200k allowances)
    expect(run.totalGross).toBe(907_500);
    // deductions: 27000 + 18000
    expect(run.totalDeductions).toBe(45_000);
    expect(run.totalNet).toBe(862_500);
  });
});

describe('computeEos', () => {
  it('half month per year for first 5 years', () => {
    // 3 years × 0.5 × 100,000 = 150,000
    const eos = computeEos('2023-08-01', '2026-08-01', 100_000, 'resignation', policy);
    expect(eos.serviceYears).toBe(3);
    expect(eos.eosAmount).toBe(150_000);
    expect(eos.firstYearsAmount).toBe(150_000);
    expect(eos.beyondYearsAmount).toBe(0);
  });

  it('full month per year beyond 5 years', () => {
    // 7 years: 5×0.5×100k + 2×1×100k = 250k + 200k = 450k
    const eos = computeEos('2019-08-01', '2026-08-01', 100_000, 'resignation', policy);
    expect(eos.serviceYears).toBe(7);
    expect(eos.firstYearsAmount).toBe(250_000);
    expect(eos.beyondYearsAmount).toBe(200_000);
    expect(eos.eosAmount).toBe(450_000);
  });

  it('returns zeros for invalid date order', () => {
    const eos = computeEos('2026-08-01', '2023-08-01', 100_000, 'resignation', policy);
    expect(eos.serviceYears).toBe(0);
    expect(eos.eosAmount).toBe(0);
  });

  it('honours custom multipliers from policy', () => {
    const custom = { ...policy, eosFirstYearsMultiplier: 1, eosBeyondYearsMultiplier: 1.5 };
    // 3 years full month: 300k; and 7 years: 500k + 300k
    const eos3 = computeEos('2023-08-01', '2026-08-01', 100_000, 'resignation', custom);
    expect(eos3.eosAmount).toBe(300_000);
    const eos7 = computeEos('2019-08-01', '2026-08-01', 100_000, 'resignation', custom);
    expect(eos7.eosAmount).toBe(800_000);
  });

  it('uses exact 365.25-day year (leap-safe)', () => {
    const eos = computeEos('2020-01-01', '2025-01-01', 100_000, 'resignation', policy);
    // 5 years incl. leap days → exactly 5.0 (within rounding)
    expect(eos.serviceYears).toBeCloseTo(5, 1);
  });
});

describe('deriveAttendance', () => {
  it('derives late from official start + grace', () => {
    expect(deriveAttendance('08:00', '17:00', policy, '08:00').isLate).toBe(false);
    expect(deriveAttendance('08:15', '17:00', policy, '08:00').isLate).toBe(false); // exactly at grace
    expect(deriveAttendance('08:16', '17:00', policy, '08:00').isLate).toBe(true);
  });

  it('derives overtime = worked − standard hours', () => {
    expect(deriveAttendance('08:00', '17:00', policy, '08:00').overtimeHours).toBe(1); // 9h − 8h
    expect(deriveAttendance('08:00', '16:00', policy, '08:00').overtimeHours).toBe(0);
    expect(deriveAttendance('08:00', '20:30', policy, '08:00').overtimeHours).toBe(4.5);
  });

  it('handles missing or invalid punches safely', () => {
    expect(deriveAttendance('', '17:00', policy)).toEqual({ isLate: false, overtimeHours: 0, workedHours: 0 });
    expect(deriveAttendance('bad', '17:00', policy)).toEqual({ isLate: false, overtimeHours: 0, workedHours: 0 });
    // checkout before checkin → zero
    expect(deriveAttendance('18:00', '08:00', policy).workedHours).toBe(0);
  });

  it('respects custom grace and work hours from policy', () => {
    const custom = { ...policy, lateGraceMinutes: 30, standardWorkHours: 9 };
    expect(deriveAttendance('08:30', '17:00', custom, '08:00').isLate).toBe(false);
    expect(deriveAttendance('08:00', '17:00', custom, '08:00').overtimeHours).toBe(0); // 9h − 9h
  });

  it('accepts FULL datetime punches ("2026-08-31 08:00") — the AI-tool format', () => {
    // Regression: the old ^(\d{1,2}):(\d{2}) anchor never matched a datetime
    // prefix, so AI-issued attendance derived 0 overtime silently.
    const res = deriveAttendance('2026-08-31 08:00', '2026-08-31 17:00', policy, '08:00');
    expect(res.workedHours).toBe(9);
    expect(res.overtimeHours).toBe(1);
    expect(res.isLate).toBe(false);

    const late = deriveAttendance('2026-08-31T09:30:00', '2026-08-31T17:00:00', policy, '08:00');
    expect(late.isLate).toBe(true);
    expect(late.overtimeHours).toBe(0); // 7.5h − 8h → 0
  });

  it('still accepts time-only punches ("08:00") — the UI format', () => {
    expect(deriveAttendance('08:00', '17:00', policy, '08:00').workedHours).toBe(9);
    expect(deriveAttendance('08:00:00', '17:00:00', policy, '08:00:00').workedHours).toBe(9);
  });

  it('rejects impossible times out of the 24h clock', () => {
    expect(deriveAttendance('25:00', '26:00', policy).workedHours).toBe(0);
    expect(deriveAttendance('08:99', '17:00', policy).workedHours).toBe(0);
  });
});

describe('computeLeaveDaysInYear / computePayableDaysInPeriod', () => {
  it('splits a New-Year leave across both years', () => {
    // 2026-12-30 .. 2027-01-05 inclusive = 7 days: 2 in 2026, 5 in 2027
    expect(computeLeaveDaysInYear('2026-12-30', '2027-01-05', 2026)).toBe(2);
    expect(computeLeaveDaysInYear('2026-12-30', '2027-01-05', 2027)).toBe(5);
    expect(computeLeaveDaysInYear('2026-12-30', '2027-01-05', 2025)).toBe(0);
    expect(computeLeaveDaysInYear('2026-08-01', '2026-08-10', 2026)).toBe(10);
  });

  it('intersects the service window with the period month', () => {
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2024, 2)).toBe(29);
    // Full month when the window covers it (and for legacy missing hireDate)
    expect(computePayableDaysInPeriod('2020-01-01', null, 2026, 8)).toBe(31);
    expect(computePayableDaysInPeriod(null, null, 2026, 8)).toBe(31);
    // Hired mid-month: Aug 16..31 = 16 payable days
    expect(computePayableDaysInPeriod('2026-08-16', null, 2026, 8)).toBe(16);
    // Left mid-month: Aug 1..15 = 15
    expect(computePayableDaysInPeriod('2020-01-01', '2026-08-15', 2026, 8)).toBe(15);
    // No intersection → 0 (must not appear on this payroll)
    expect(computePayableDaysInPeriod('2026-09-01', null, 2026, 8)).toBe(0);
    expect(computePayableDaysInPeriod('2020-01-01', '2026-07-31', 2026, 8)).toBe(0);
  });
});

describe('computePayrollLine — proration, absence deduction, caps', () => {
  it('prorates base + fixed components for a mid-month hire; OT rate stays full', () => {
    const line = computePayrollLine(
      { employeeId: 'e1', baseSalary: 100_000, overtimeHours: 2, payableDays: 15, periodDays: 30 },
      components,
      policy,
    );
    expect(line.baseSalary).toBe(50_000);
    // Fixed earnings halved: (150k + 50k) / 2
    expect(line.allowances).toBe(100_000);
    // Insurance 9% applies to the PRORATED base
    expect(line.deductions).toBe(4_500);
    // Hourly rate from the FULL base: 100000/30/8 × 2h × 1.5 = 1250
    expect(line.overtime).toBe(1250);
    expect(line.payableDays).toBe(15);
    expect(line.netSalary).toBe(50_000 + 100_000 + 1250 - 4_500);
  });

  it('deducts unpaid/absent days at base/30 when the policy is on', () => {
    const line = computePayrollLine(
      { employeeId: 'e1', baseSalary: 300_000, overtimeHours: 0, unpaidDays: 3 },
      [],
      policy,
    );
    expect(line.deductions).toBe(30_000); // 3 × 10,000
    expect(line.unpaidDays).toBe(3);
    expect(line.netSalary).toBe(270_000);
  });

  it('skips the absence deduction when the policy is off, and caps days at payableDays', () => {
    const off = { ...policy, deductUnpaidAndAbsent: false };
    const lineOff = computePayrollLine(
      { employeeId: 'e1', baseSalary: 300_000, overtimeHours: 0, unpaidDays: 3 },
      [],
      off,
    );
    expect(lineOff.deductions).toBe(0);
    expect(lineOff.unpaidDays).toBe(0);

    const capped = computePayrollLine(
      { employeeId: 'e1', baseSalary: 300_000, overtimeHours: 0, payableDays: 2, periodDays: 30, unpaidDays: 99 },
      [],
      policy,
    );
    expect(capped.unpaidDays).toBe(2);
  });

  it('caps deductions at gross (net never negative) and reports the excess', () => {
    const heavy = [{ code: 'BIG', nameAr: 'استقطاع ضخم', type: 'deduction' as const, calculationMethod: 'percentage' as const, defaultAmount: 150 }];
    const line = computePayrollLine({ employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 }, heavy, policy);
    expect(line.gross).toBe(100_000);
    expect(line.deductions).toBe(100_000);
    expect(line.netSalary).toBe(0);
    expect(line.excessDeductions).toBe(50_000);
  });

  it('treats negative component amounts as zero', () => {
    const neg = [{ code: 'NEG', nameAr: 'سالب', type: 'earning' as const, calculationMethod: 'fixed' as const, defaultAmount: -50_000 }];
    const line = computePayrollLine({ employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 }, neg, policy);
    expect(line.allowances).toBe(0);
    expect(line.netSalary).toBe(100_000);
  });

  it('applies SIGNED adjustments and clamps the totals at zero', () => {
    // The PayrollPage flow: user lowers total allowances below the
    // component total → negative delta, never below zero overall.
    const lowered = computePayrollLine(
      { employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 },
      components,
      policy,
      { employeeId: 'e1', extraAllowances: -50_000, extraDeductions: -5000 },
    );
    expect(lowered.allowances).toBe(150_000); // 200k components − 50k
    expect(lowered.deductions).toBe(4_000); // 9% of 100k − 5k

    const floored = computePayrollLine(
      { employeeId: 'e1', baseSalary: 100_000, overtimeHours: 0 },
      components,
      policy,
      { employeeId: 'e1', extraAllowances: -999_999 },
    );
    expect(floored.allowances).toBe(0);
    expect(floored.netSalary).toBeGreaterThanOrEqual(0);
  });
});
