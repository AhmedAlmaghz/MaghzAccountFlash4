import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/database/adapters', () => ({
  getDbAdapter: vi.fn(),
  isElectronPg: vi.fn(() => false),
}));

vi.mock('@/core/utils/validation', () => {
  const mockSchema = () => ({});
  mockSchema.optional = () => mockSchema;
  mockSchema.min = () => mockSchema;
  mockSchema.uuid = () => mockSchema;
  return {
    validateInput: vi.fn(() => ({ success: true })),
    idCompanySchema: mockSchema,
    companyIdSchema: mockSchema,
    createEmployeeSchema: mockSchema,
  };
});

vi.mock('@/core/utils/pagination', () => ({
  clampPageArgs: vi.fn((page: number, pageSize: number) => ({
    page,
    pageSize,
    offset: (page - 1) * pageSize,
  })),
  paginatedResult: vi.fn((items: unknown[], total: number, page: number, pageSize: number) => ({
    items,
    total,
    page,
    pageSize,
    totalPages: Math.ceil(total / pageSize),
  })),
}));

vi.mock('@/core/api', () => ({
  getNextDocumentNumber: vi.fn(async () => ({ success: true, number: 'PR-0001' })),
}));

// tx helpers run through the adapter under test — pass through to the mocked
// adapter's transaction so guard tests can capture statements.
vi.mock('@/core/database/tx', async () => {
  const actual = await vi.importActual<typeof import('@/core/database/tx')>('@/core/database/tx');
  return {
    ...actual,
    runTransaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      const adapter = await (await vi.importMock('@/core/database/adapters')).getDbAdapter();
      return adapter.transaction(queries);
    }),
  };
});

import { hrApi } from './api';
import { getDbAdapter, isElectronPg } from '@/core/database/adapters';

function makeMockAdapter(queryImpl: (sql: string, params: unknown[]) => Promise<{ success: boolean; rows?: unknown[]; error?: string }>) {
  return {
    query: vi.fn(queryImpl),
    transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      const results = [];
      for (const q of queries) {
        results.push(await queryImpl(q.sql, q.params || []));
      }
      return { success: true, results };
    }),
  };
}

const COMPANY_ID = '00000000-0000-0000-0000-000000000001';
const EMP_ID = '00000000-0000-0000-0000-000000000010';
const EMP_NUM = 'EMP-001';

describe('hrApi.getEmployeesPaginated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('searches by employee_number (not legacy code column)', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      if (sql.includes('SELECT COUNT(*)')) {
        return { success: true, rows: [{ total: 1 }] };
      }
      return {
        success: true,
        rows: [{
          id: EMP_ID,
          company_id: COMPANY_ID,
          employee_number: EMP_NUM,
          full_name: 'Ahmed Ali',
          is_active: true,
          photo_url: 'data:image/png;base64,...',
          attachments: '["doc1.pdf"]',
        }],
      };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getEmployeesPaginated(COMPANY_ID, 1, 25, { search: 'Ahmed' });
    expect(res.success).toBe(true);
    expect(capturedSql).toContain('e.employee_number');
    expect(capturedSql).not.toContain('e.code');
    expect(capturedParams).toContain('%Ahmed%');
    const data = res.data;
    expect(data).toBeDefined();
    expect(data?.items[0]).toMatchObject({
      id: EMP_ID,
      fullName: 'Ahmed Ali',
      employeeNumber: EMP_NUM,
      isActive: true,
    });
    expect((data?.items[0] as { photoUrl?: string }).photoUrl).toBe('data:image/png;base64,...');
    expect((data?.items[0] as { attachments?: string[] }).attachments).toEqual(['doc1.pdf']);
  });

  it('handles isActive boolean filter', async () => {
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedParams = params;
      if (sql.includes('SELECT COUNT(*)')) {
        return { success: true, rows: [{ total: 5 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.getEmployeesPaginated(COMPANY_ID, 1, 25, { isActive: true });
    expect(capturedParams).toContain(true);
  });

  it('omits optional filters when undefined', async () => {
    let capturedSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      capturedSql = sql;
      return { success: true, rows: [{ total: 0 }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.getEmployeesPaginated(COMPANY_ID, 1, 25);
    expect(capturedSql).not.toContain('ILIKE');
    expect(capturedSql).not.toContain('e.is_active');
  });
});

describe('hrApi.createEmployee', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('inserts with photo_url and attachments as JSON', async () => {
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      capturedSql = sql;
      capturedParams = params;
      return { success: true, rows: [{ id: EMP_ID }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.createEmployee({
      companyId: COMPANY_ID,
      employeeNumber: EMP_NUM,
      fullName: 'Sara Ali',
      hireDate: '2026-01-15',
      isActive: true,
      photoUrl: 'data:image/jpeg;base64,...',
      attachments: ['a.pdf', 'b.pdf'],
    } as never);
    expect(res.success).toBe(true);
    expect(capturedSql).toContain('photo_url');
    expect(capturedSql).toContain('attachments');
    expect(capturedParams).toContain('data:image/jpeg;base64,...');
    expect(capturedParams).toContain('["a.pdf","b.pdf"]');
  });
});

describe('hrApi.updateEmployee', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('always updates updated_at via NOW()', async () => {
    let capturedSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      capturedSql = sql;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.updateEmployee(EMP_ID, COMPANY_ID, { fullName: 'Updated Name' });
    expect(res.success).toBe(true);
    expect(capturedSql).toContain('updated_at = NOW()');
    expect(capturedSql).toContain('full_name = $1');
    expect(capturedSql).toContain('WHERE id = $2 AND company_id = $3');
  });

  it('stringifies attachments to JSON', async () => {
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (_sql, params) => {
      capturedParams = params;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.updateEmployee(EMP_ID, COMPANY_ID, { attachments: ['x.pdf', 'y.pdf'] });
    expect(capturedParams).toContain('["x.pdf","y.pdf"]');
  });

  it('returns success when no fields changed (only updated_at applied)', async () => {
    let queryCalled = false;
    const adapter = makeMockAdapter(async () => {
      queryCalled = true;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.updateEmployee(EMP_ID, COMPANY_ID, {});
    expect(res.success).toBe(true);
    // No business fields → only updated_at → no query needed
    expect(queryCalled).toBe(false);
  });
});

describe('hrApi.getPayrollRunsPaginated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries with company_id filter and joins payroll_lines + employees', async () => {
    let countSql = '';
    let dataSql = '';
    const adapter = makeMockAdapter(async (sql, _params) => {
      if (sql.includes('SELECT COUNT(*)')) {
        countSql = sql;
        return { success: true, rows: [{ total: 1 }] };
      }
      if (sql.startsWith('SELECT pr.* FROM payroll_runs pr')) {
        dataSql = sql;
        return {
          success: true,
          rows: [{
            id: 'r1',
            company_id: COMPANY_ID,
            month: 6,
            year: 2026,
            total_amount: 1100,
            status: 'draft',
          }],
        };
      }
      if (sql.includes('payroll_lines pl')) {
        return { success: true, rows: [{ payroll_run_id: 'r1', employee_id: 'e1', employee_name: 'Sara', base_salary: 1000, allowances: 100, deductions: 0, overtime: 0, net_salary: 1100 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getPayrollRunsPaginated(COMPANY_ID, 1, 25, { status: 'draft' });
    expect(res.success).toBe(true);
    expect(countSql).toContain('pr.company_id = $1');
    expect(countSql).toContain('pr.status = $2');
    expect(dataSql).toContain('LIMIT $3 OFFSET $4');
    expect(dataSql).not.toContain('notes');
    const data = res.data;
    expect(data?.items[0]).toMatchObject({ id: 'r1', month: 6, year: 2026, totalAmount: 1100, status: 'draft' });
    expect((data?.items[0] as { lines: unknown[] }).lines).toHaveLength(1);
  });
});

describe('hrApi.getLeavesPaginated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns leaves with status filter and joined employee name', async () => {
    let countSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT COUNT(*)')) {
        countSql = sql;
        return { success: true, rows: [{ total: 0 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.getLeavesPaginated(COMPANY_ID, 1, 25, { status: 'pending' });
    expect(countSql).toContain('l.company_id = $1');
    expect(countSql).toContain('l.status = $2');
  });
});

describe('hrApi.getEndOfServicesPaginated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns end-of-service records with company_id filter', async () => {
    let countSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT COUNT(*)')) {
        countSql = sql;
        return { success: true, rows: [{ total: 0 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.getEndOfServicesPaginated(COMPANY_ID, 1, 25, { status: 'draft' });
    expect(countSql).toContain('e.company_id = $1');
    expect(countSql).toContain('e.status = $2');
  });
});

describe('hrApi.getHrKpis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('applies company_id filter to payroll_lines JOIN for multi-tenancy', async () => {
    let payrollSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('payroll_lines pl')) {
        payrollSql = sql;
        return { success: true, rows: [{ total: 50000 }] };
      }
      return { success: true, rows: [{ cnt: 0 }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getHrKpis(COMPANY_ID);
    expect(res.success).toBe(true);
    expect(payrollSql).toContain('pr.company_id = $1');
    expect(payrollSql).toContain('e.company_id = $1');
    expect(payrollSql).toContain("pr.status = 'posted'");
    expect(res.data).toMatchObject({
      totalEmployees: 0,
      activeEmployees: 0,
      pendingLeaves: 0,
      totalPayrollAmount: 50000,
    });
  });
});

describe('hrApi.getEmployees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps photoUrl and attachments from snake_case response', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{
        id: EMP_ID,
        company_id: COMPANY_ID,
        employee_number: EMP_NUM,
        full_name: 'Khalid',
        is_active: true,
        photo_url: 'data:image/png;base64,abc',
        attachments: ['a.pdf', 'b.pdf'],
      }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getEmployees(COMPANY_ID);
    expect(res.success).toBe(true);
    expect(res.data?.[0]).toMatchObject({
      id: EMP_ID,
      fullName: 'Khalid',
      isActive: true,
      photoUrl: 'data:image/png;base64,abc',
      attachments: ['a.pdf', 'b.pdf'],
    });
  });

  it('handles null photoUrl and attachments gracefully', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{
        id: EMP_ID,
        company_id: COMPANY_ID,
        employee_number: EMP_NUM,
        full_name: 'Mona',
        is_active: true,
        photo_url: null,
        attachments: null,
      }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getEmployees(COMPANY_ID);
    expect(res.success).toBe(true);
    const first = res.data?.[0];
    expect(first?.photoUrl).toBeUndefined();
    expect(first?.attachments).toBeUndefined();
  });
});

// ─── Phase B guards (server-side single source of truth) ─────────────────────

describe('hrApi.deleteEmployee — history guard', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses to delete an employee with payroll/leave/attendance/EOS history', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes("FROM payroll_lines pl JOIN employees")) {
        return { success: true, rows: [{ rel: 'payroll_lines' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.deleteEmployee(EMP_ID, COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('لا يمكن حذف الموظف');
    expect(res.error).toContain('مسيرات رواتب');
  });

  it('allows deletion when no history exists (falls through to DELETE)', async () => {
    let deleted = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.startsWith('DELETE FROM employees')) deleted = true;
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.deleteEmployee(EMP_ID, COMPANY_ID);
    expect(res.success).toBe(true);
    expect(deleted).toBe(true);
  });

  it('Phase-71: desktop history probe via getEmployeeHistoryRel RPC refuses before any delete', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEmployeeHistoryRel = vi.fn(async () => ({ success: true, rows: [{ rel: 'leaves' }] }));
    const deleteEmployee = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEmployeeHistoryRel, deleteEmployee } },
    });
    try {
      const res = await hrApi.deleteEmployee(EMP_ID, COMPANY_ID);
      expect(res.success).toBe(false);
      expect(res.error).toContain('إجازات');
      expect(getEmployeeHistoryRel).toHaveBeenCalledWith({ id: EMP_ID });
      expect(deleteEmployee).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-71: desktop no-history employee deletes via RPC only', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEmployeeHistoryRel = vi.fn(async () => ({ success: true, rows: [] }));
    const deleteEmployee = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEmployeeHistoryRel, deleteEmployee } },
    });
    try {
      const res = await hrApi.deleteEmployee(EMP_ID, COMPANY_ID);
      expect(res.success).toBe(true);
      expect(deleteEmployee).toHaveBeenCalledWith({ id: EMP_ID });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.createLeave — server-side computation + overlap guard', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('rejects reversed date ranges', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.createLeave({
      companyId: COMPANY_ID, employeeId: EMP_ID, leaveType: 'annual',
      startDate: '2026-08-10', endDate: '2026-08-01', days: 99, status: 'pending', reason: '',
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('نطاق التواريخ غير صالح');
  });

  it('computes days server-side and rejects overlapping leaves', async () => {
    let insertSql = '';
    let insertParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.includes('FROM employees')) {
        return { success: true, rows: [{ id: EMP_ID }] };
      }
      if (sql.includes('daterange')) {
        // Overlapping pending leave found
        return { success: true, rows: [{ id: 'l0', start_date: '2026-08-05', end_date: '2026-08-08' }] };
      }
      if (sql.startsWith('INSERT INTO leaves')) {
        insertSql = sql; insertParams = params;
        return { success: true, rows: [{ id: 'l1' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    // Overlapping request (2026-08-05..08-08 exists; request 08-07..08-12)
    const res = await hrApi.createLeave({
      companyId: COMPANY_ID, employeeId: EMP_ID, leaveType: 'annual',
      startDate: '2026-08-07', endDate: '2026-08-12', days: 999, status: 'pending', reason: 'x',
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('متداخل');

    // Non-overlapping passes with SERVER-computed days (2026-08-01..08-03 → 3, not 999)
    const res2 = await hrApi.createLeave({
      companyId: COMPANY_ID, employeeId: EMP_ID, leaveType: 'annual',
      startDate: '2026-08-01', endDate: '2026-08-03', days: 999, status: 'pending', reason: 'x',
    } as never);
    expect(res2.success).toBe(true);
    expect(res2.days).toBe(3);
    expect(insertParams).toContain(3);
    expect(insertSql).toContain('INSERT INTO leaves');
  });
});

describe('hrApi.createLeave — desktop probes (Phase-72)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('desktop: existence via getEmployeeById + overlap via getOverlappingLeave RPCs refuses overlap', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEmployeeById = vi.fn(async () => ({ success: true, rows: [{ id: EMP_ID }] }));
    const getOverlappingLeave = vi.fn(async () => ({
      success: true,
      rows: [{ id: 'l0', start_date: '2026-08-05', end_date: '2026-08-08' }],
    }));
    const createLeave = vi.fn(async () => ({ success: true, rows: [{ id: 'l1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEmployeeById, getOverlappingLeave, createLeave } },
    });
    try {
      const res = await hrApi.createLeave({
        companyId: COMPANY_ID, employeeId: EMP_ID, leaveType: 'annual',
        startDate: '2026-08-07', endDate: '2026-08-12', days: 999, status: 'pending', reason: 'x',
      } as never);
      expect(res.success).toBe(false);
      expect(res.error).toContain('متداخل');
      expect(getEmployeeById).toHaveBeenCalledWith({ id: EMP_ID });
      expect(getOverlappingLeave).toHaveBeenCalledWith({ employeeId: EMP_ID, start: '2026-08-07', end: '2026-08-12' });
      expect(createLeave).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.updateLeaveStatus — state machine + strict balance', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function leaveAdapter(leaveStatus: string, usedDays: number) {
    return makeMockAdapter(async (sql) => {
      if (sql.includes('FROM leaves') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ employee_id: EMP_ID, type: 'annual', start_date: '2026-08-01', end_date: '2026-08-10', status: leaveStatus }] };
      }
      if (sql.includes("status IN ('pending', 'approved')")) {
        return { success: true, rows: [{ total: String(usedDays) }] };
      }
      if (sql.startsWith('UPDATE leaves')) {
        return { success: true, rows: [] };
      }
      return { success: true, rows: [] };
    });
  }

  it('rejects invalid transitions (approved → rejected)', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(leaveAdapter('approved', 0) as never);
    const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'rejected');
    expect(res.success).toBe(false);
    expect(res.error).toContain('لا يمكن الانتقال');
  });

  it('enforces the balance strictly when approving (10 days > 5 remaining)', async () => {
    // 10-day annual leave; entitlement 21; already used 16 others → remaining 5
    vi.mocked(getDbAdapter).mockResolvedValue(leaveAdapter('pending', 10 + 16) as never);
    const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'approved');
    expect(res.success).toBe(false);
    expect(res.error).toContain('رصيد الإجازة غير كافٍ');
    expect(res.error).toContain('المتبقي 5');
  });

  it('approves when the balance covers the request', async () => {
    let updateCalled = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM leaves') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ employee_id: EMP_ID, type: 'annual', start_date: '2026-08-01', end_date: '2026-08-05', status: 'pending' }] };
      }
      if (sql.includes("status IN ('pending', 'approved')")) {
        return { success: true, rows: [{ total: '5' }] };
      }
      if (sql.startsWith('UPDATE leaves')) { updateCalled = true; return { success: true, rows: [] }; }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'approved');
    expect(res.success).toBe(true);
    expect(updateCalled).toBe(true);
  });

  it('uncapped unpaid leaves bypass the balance check', async () => {
    let updateCalled = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM leaves') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ employee_id: EMP_ID, type: 'unpaid', start_date: '2026-08-01', end_date: '2026-12-31', status: 'pending' }] };
      }
      if (sql.startsWith('UPDATE leaves')) { updateCalled = true; return { success: true, rows: [] }; }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'approved');
    expect(res.success).toBe(true);
    expect(updateCalled).toBe(true);
  });

  it('Phase-69: desktop path reads the leave via getLeaveById RPC and writes via updateLeaveStatus RPC', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes("status IN ('pending', 'approved')")) {
        return { success: true, rows: [{ total: '5' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getLeaveById = vi.fn(async () => ({
      success: true,
      rows: [{ employee_id: EMP_ID, type: 'annual', start_date: '2026-08-01', end_date: '2026-08-05', status: 'pending' }],
    }));
    const updateLeaveStatus = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getLeaveById, updateLeaveStatus } },
    });
    try {
      const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'approved');
      expect(res.success, res.error || '').toBe(true);
      expect(getLeaveById).toHaveBeenCalledWith({ id: 'l1' });
      expect(updateLeaveStatus).toHaveBeenCalledWith({ id: 'l1', status: 'approved' });
      // The leave PRE-READ must NOT go through the raw adapter anymore
      // (the used-days helper still reads leaves by employee/year).
      const rawCalls = (adapter.query.mock.calls as unknown[][]).map((c) => String(c[0]));
      expect(rawCalls.some((s) => s.includes('approved_at FROM leaves'))).toBe(false);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-69: desktop invalid transition is refused from the RPC snapshot before any write RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getLeaveById = vi.fn(async () => ({
      success: true,
      rows: [{ employee_id: EMP_ID, type: 'annual', start_date: '2026-08-01', end_date: '2026-08-10', status: 'approved' }],
    }));
    const updateLeaveStatus = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getLeaveById, updateLeaveStatus } },
    });
    try {
      const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'rejected');
      expect(res.success).toBe(false);
      expect(res.error).toContain('لا يمكن الانتقال');
      expect(updateLeaveStatus).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-70: desktop balance check reads used-days + policy via typed RPCs (26 used → 5 remaining refuses 10)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getLeaveById = vi.fn(async () => ({
      success: true,
      rows: [{ employee_id: EMP_ID, type: 'annual', start_date: '2026-08-01', end_date: '2026-08-10', status: 'pending' }],
    }));
    const getHrPolicySettings = vi.fn(async () => ({ success: true, rows: [] }));
    const getUsedLeaveDays = vi.fn(async () => ({ success: true, rows: [{ total: '26' }] }));
    const updateLeaveStatus = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getLeaveById, getHrPolicySettings, getUsedLeaveDays, updateLeaveStatus } },
    });
    try {
      const res = await hrApi.updateLeaveStatus('l1', COMPANY_ID, 'approved');
      expect(res.success).toBe(false);
      expect(res.error).toContain('المتبقي 5');
      expect(getHrPolicySettings).toHaveBeenCalled();
      expect(getUsedLeaveDays).toHaveBeenCalledWith({ employeeId: EMP_ID, leaveType: 'annual', year: 2026 });
      expect(updateLeaveStatus).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.deleteLeave — approved-leave protection', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses to delete an approved leave (must cancel)', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [{ status: 'approved' }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deleteLeave('l1', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('إجازة معتمدة');
  });

  it('allows deleting a pending leave', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [{ status: 'pending' }] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deleteLeave('l1', COMPANY_ID);
    expect(res.success).toBe(true);
  });

  it('Phase-69: desktop path reads status via getLeaveById RPC and refuses approved leaves without the delete RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getLeaveById = vi.fn(async () => ({ success: true, rows: [{ status: 'approved' }] }));
    const deleteLeave = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getLeaveById, deleteLeave } },
    });
    try {
      const res = await hrApi.deleteLeave('l1', COMPANY_ID);
      expect(res.success).toBe(false);
      expect(res.error).toContain('إجازة معتمدة');
      expect(getLeaveById).toHaveBeenCalledWith({ id: 'l1' });
      expect(deleteLeave).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-69: desktop pending leave deletes via RPC only', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getLeaveById = vi.fn(async () => ({ success: true, rows: [{ status: 'pending' }] }));
    const deleteLeave = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getLeaveById, deleteLeave } },
    });
    try {
      const res = await hrApi.deleteLeave('l1', COMPANY_ID);
      expect(res.success).toBe(true);
      expect(deleteLeave).toHaveBeenCalledWith({ id: 'l1' });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.createPayrollRun — server-side recomputation + period guard', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function payrollAdapter(opts: { dupe?: boolean; employee?: Record<string, unknown> } = {}) {
    const employees = opts.employee
      ? [opts.employee]
      : [
          { id: 'e1', full_name: 'Ahmed', base_salary: 300000 },
          { id: 'e2', full_name: 'Sara', base_salary: 200000 },
        ];
    return makeMockAdapter(async (sql) => {
      if (sql.includes('FROM payroll_runs') && sql.includes("IN ('draft', 'posted')") && sql.includes('LIMIT 1')) {
        return { success: true, rows: opts.dupe ? [{ id: 'dupe' }] : [] };
      }
      if (sql.includes('FROM employees') && sql.includes('ANY($2')) {
        return { success: true, rows: employees as unknown[] };
      }
      if (sql.includes('FROM attendance') && sql.includes('GROUP BY employee_id')) {
        return { success: true, rows: [{ employee_id: 'e1', total: '4' }] };
      }
      if (sql.includes('FROM settings') && sql.includes("LIKE 'hr.%'")) {
        return { success: true, rows: [] };
      }
      if (sql.includes('FROM payroll_components')) {
        return { success: true, rows: [] };
      }
      if (sql.startsWith('INSERT INTO payroll_runs')) {
        return { success: true, rows: [{ id: 'run1' }] };
      }
      if (sql.startsWith('INSERT INTO payroll_lines')) {
        return { success: true, rows: [] };
      }
      return { success: true, rows: [] };
    });
  }

  it('rejects duplicate active runs for the same month/year', async () => {
    vi.mocked(getDbAdapter).mockResolvedValue(payrollAdapter({ dupe: true }) as never);
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, totalAmount: 999, status: 'draft',
      lines: [{ employeeId: 'e1', employeeName: 'A', baseSalary: 300000, allowances: 0, deductions: 0, overtime: 0, netSalary: 1 }],
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('بالفعل');
  });

  it('recomputes every line server-side (client netSalary ignored)', async () => {
    let lineParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.startsWith('INSERT INTO payroll_lines')) lineParams = params;
      if (sql.includes('FROM payroll_runs') && sql.includes("IN ('draft', 'posted')") && sql.includes('LIMIT 1')) {
        return { success: true, rows: [] };
      }
      if (sql.includes('FROM employees') && sql.includes('ANY($2')) {
        return { success: true, rows: [{ id: 'e1', full_name: 'Ahmed', base_salary: 300000 }, { id: 'e2', full_name: 'Sara', base_salary: 200000 }] };
      }
      if (sql.includes('FROM attendance') && sql.includes('GROUP BY employee_id')) {
        return { success: true, rows: [{ employee_id: 'e1', total: '4' }] };
      }
      if (sql.includes("LIKE 'hr.%'") || sql.includes('FROM payroll_components')) {
        return { success: true, rows: [] };
      }
      if (sql.startsWith('INSERT INTO payroll_runs')) return { success: true, rows: [{ id: 'run1' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, totalAmount: 999, status: 'draft',
      lines: [
        { employeeId: 'e1', employeeName: 'Ahmed', baseSalary: 1, allowances: 0, deductions: 0, overtime: 0, netSalary: 999 },
        { employeeId: 'e2', employeeName: 'Sara', baseSalary: 1, allowances: 0, deductions: 0, overtime: 0, netSalary: 999 },
      ],
    } as never);
    expect(res.success).toBe(true);
    // Server recomputed from employee cards: e1 = 300000 base (+ overtime from
    // attendance) and e2 = 200000 — NOT the client's 999/1.
    expect(lineParams).toContain(300000);
    expect(lineParams).toContain(200000);
    expect(lineParams).not.toContain(999);
  });

  it('ships the run header and its lines in ONE transaction (no orphan run)', async () => {
    const adapter = payrollAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 9, year: 2026, totalAmount: 0, status: 'draft',
      lines: [{ employeeId: 'e1', employeeName: 'Ahmed', baseSalary: 1, allowances: 0, deductions: 0, overtime: 0, netSalary: 1 }],
    } as never);
    expect(res.success).toBe(true);
    const batch = adapter.transaction.mock.calls[0][0] as Array<{ sql: string }>;
    expect(batch).toHaveLength(2);
    expect(batch[0].sql).toMatch(/INSERT INTO payroll_runs/);
    expect(batch[1].sql).toMatch(/INSERT INTO payroll_lines/);
    // A header-only commit would leave a run whose total_amount is set with no
    // employees behind it — and it would hold the period (partial unique index),
    // so the next payroll for the same month would be rejected outright.
    expect(res.id).toBeTruthy();
  });

  it('rejects empty lines', async () => {
    const adapter = payrollAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, totalAmount: 0, status: 'draft', lines: [],
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('بدون موظفين');
  });

  it('Phase-72: desktop period-dupe probe via getPayrollRunByPeriod RPC refuses before any write', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getPayrollRunByPeriod = vi.fn(async () => ({ success: true, rows: [{ id: 'r0' }] }));
    const createPayrollRun = vi.fn(async () => ({ success: true, rows: [{ id: 'r1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getPayrollRunByPeriod, createPayrollRun } },
    });
    try {
      const res = await hrApi.createPayrollRun({
        companyId: COMPANY_ID, month: 8, year: 2026, totalAmount: 0, status: 'draft',
        lines: [{ employeeId: 'e1', employeeName: 'Ahmed', baseSalary: 1, allowances: 0, deductions: 0, overtime: 0, netSalary: 1 }],
      } as never);
      expect(res.success).toBe(false);
      expect(res.error).toContain('يوجد مسير رواتب للفترة 8/2026');
      expect(getPayrollRunByPeriod).toHaveBeenCalledWith({ month: 8, year: 2026 });
      expect(createPayrollRun).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('Phase-72: desktop preview reads the active list via getActiveEmployeesForPayroll RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getActiveEmployeesForPayroll = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getActiveEmployeesForPayroll } },
    });
    try {
      const res = await hrApi.previewPayrollRun(COMPANY_ID, 8, 2026);
      expect(res.success).toBe(true);
      expect(res.data?.lines).toHaveLength(0);
      expect(getActiveEmployeesForPayroll).toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.postPayrollRun — atomic gross-up journal entry', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function postAdapter(run: { run_number?: string; status: string; gross: number; deductions: number; net: number } | null) {
    const txStatements: Array<{ sql: string; params?: unknown[] }> = [];
    return {
      adapter: {
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          // default_accounts lookups pass the function key as the 2nd param
          if (sql.includes('FROM default_accounts')) {
            const key = String(params[1] || '');
            const id = key.includes('payable') ? 'acc-payable' : key.includes('deductions') ? 'acc-ded' : 'acc-salaries';
            return { success: true, rows: [{ account_id: id }] };
          }
          if (sql.includes('FROM accounts') && sql.includes('LIMIT 1')) {
            return { success: true, rows: [{ id: 'acc-fallback' }] };
          }
          if (sql.includes('FROM payroll_runs pr') && sql.includes('JOIN payroll_lines pl')) {
            return run
              ? { success: true, rows: [{ run_number: run.run_number, status: run.status, gross: String(run.gross), deductions: String(run.deductions), net: String(run.net) }] }
              : { success: true, rows: [] };
          }
          return { success: true, rows: [] };
        }),
        transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
          txStatements.push(...queries);
          return { success: true, results: queries.map(() => ({ rows: [] })) };
        }),
      },
      txStatements,
    };
  }

  it('Phase-74: desktop posting reads totals + books JE/flip via typed RPCs with the gross-up spec', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const ACC: Record<string, string> = {
      default_salaries: 'acc-salaries', default_salaries_payable: 'acc-payable', default_payroll_deductions: 'acc-ded',
    };
    const resolveHrAccount = vi.fn(async (p: { functionKey: string }) => ({
      success: true, rows: [{ id: ACC[p.functionKey] }],
    }));
    const getPayrollRunTotals = vi.fn(async () => ({
      success: true,
      rows: [{ run_number: 'PR-0001', status: 'draft', month: 8, year: 2026, gross: 507500, deductions: 27000, net: 480500 }],
    }));
    const postPayrollRun = vi.fn(async () => ({ success: true, rows: [{ id: 'run1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { resolveHrAccount, getPayrollRunTotals, postPayrollRun } },
    });
    try {
      const res = await hrApi.postPayrollRun('run1', COMPANY_ID, 'user1');
      expect(res.success, res.error || '').toBe(true);
      expect(res.runNumber).toBe('PR-0001');
      expect(getPayrollRunTotals).toHaveBeenCalledWith({ id: 'run1' });
      expect(postPayrollRun).toHaveBeenCalledTimes(1);
      const sent = (postPayrollRun.mock.calls[0][0] as { id: string; je: { reference: string; date: string; totalAmount: number; entries: Array<{ accountId: string; debit: number; credit: number }> } });
      expect(sent.id).toBe('run1');
      expect(sent.je.reference).toBe('PR-0001');
      expect(sent.je.date).toBe('2026-08-31');
      expect(sent.je.totalAmount).toBe(507500);
      expect(sent.je.entries[0]).toEqual(expect.objectContaining({ accountId: 'acc-salaries', debit: 507500, credit: 0 }));
      expect(sent.je.entries[1]).toEqual(expect.objectContaining({ accountId: 'acc-payable', debit: 0, credit: 480500 }));
      expect(sent.je.entries[2]).toEqual(expect.objectContaining({ accountId: 'acc-ded', debit: 0, credit: 27000 }));
      // The totals read must not hit the raw adapter (period gates may).
      const rawCalls = (adapter.query.mock.calls as unknown[][]).map((c) => String(c[0]));
      expect(rawCalls.some((s) => s.includes('FROM payroll_runs pr'))).toBe(false);
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('books the gross-up JE and flips status in ONE transaction', async () => {
    const { adapter, txStatements } = postAdapter({ run_number: 'PR-0001', status: 'draft', gross: 507500, deductions: 27000, net: 480500 });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.postPayrollRun('run1', COMPANY_ID, 'user1');
    expect(res.success).toBe(true);
    expect(res.runNumber).toBe('PR-0001');

    // ONE atomic batch: JE statement + status flip
    expect(txStatements).toHaveLength(2);
    const jeSql = txStatements[0].sql;
    expect(jeSql).toMatch(/WITH new_tx AS \(\s*INSERT INTO transactions/);
    expect(jeSql).toContain("VALUES ($1::uuid, $2::timestamptz, $3, $4, $5::numeric, 'posted', $7, $8::uuid)");
    // Gross-up entries: Dr salaries (gross) / Cr payable (net) / Cr deductions
    const jeParams = txStatements[0].params as unknown[];
    expect(jeParams).toContain(507500);   // totalAmount = gross
    expect(jeParams).toContain(480500);   // credit net
    expect(jeParams).toContain(27000);    // credit deductions
    const flipSql = txStatements[1].sql;
    expect(flipSql).toContain("SET status = 'posted'");
    expect(flipSql).toContain("AND status = 'draft'");
  });

  it('omits the deductions credit line when deductions are zero', async () => {
    const { adapter, txStatements } = postAdapter({ run_number: 'PR-0002', status: 'draft', gross: 100, deductions: 0, net: 100 });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.postPayrollRun('run2', COMPANY_ID);
    expect(res.success).toBe(true);
    // 2 entries only (Dr gross / Cr net) — the zero-deductions line is omitted
    const jeSql = txStatements[0].sql;
    expect((jeSql.match(/\(\(SELECT id FROM new_tx\)/g) || []).length).toBe(2);
  });

  it('refuses to re-post a posted run', async () => {
    const { adapter } = postAdapter({ run_number: 'PR-0003', status: 'posted', gross: 1, deductions: 0, net: 1 });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.postPayrollRun('run3', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('غير مسودة');
  });

  it('refuses when accounts are not configured', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM default_accounts') || (sql.includes('FROM accounts') && sql.includes('LIMIT 1'))) {
        return { success: true, rows: [] };
      }
      if (sql.includes('JOIN payroll_lines pl')) {
        return { success: true, rows: [{ run_number: 'PR-9', status: 'draft', gross: '10', deductions: '0', net: '10' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.postPayrollRun('runX', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('غير مهيأة');
  });
});

describe('hrApi.deletePayrollRun — draft-only', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses to delete a posted run', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT status FROM payroll_runs')) return { success: true, rows: [{ status: 'posted' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deletePayrollRun('r1', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('مرحَّل');
  });

  it('deletes a draft run', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT status FROM payroll_runs')) return { success: true, rows: [{ status: 'draft' }] };
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deletePayrollRun('r1', COMPANY_ID);
    expect(res.success).toBe(true);
  });

  it('Phase-71: desktop status via getPayrollRunById RPC refuses posted runs without the delete RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getPayrollRunById = vi.fn(async () => ({ success: true, rows: [{ status: 'posted' }] }));
    const deletePayrollRun = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getPayrollRunById, deletePayrollRun } },
    });
    try {
      const res = await hrApi.deletePayrollRun('r1', COMPANY_ID);
      expect(res.success).toBe(false);
      expect(res.error).toContain('مرحَّل');
      expect(getPayrollRunById).toHaveBeenCalledWith({ id: 'r1' });
      expect(deletePayrollRun).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.deleteEndOfService — approved/paid protection', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('Phase-71: desktop status via getEndOfServiceById RPC refuses approved records; draft deletes via RPC', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEndOfServiceById = vi.fn(async () => ({ success: true, rows: [{ status: 'approved' }] }));
    const deleteEndOfService = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEndOfServiceById, deleteEndOfService } },
    });
    try {
      const refused = await hrApi.deleteEndOfService('eos1', COMPANY_ID);
      expect(refused.success).toBe(false);
      expect(refused.error).toContain('معتمد');
      expect(deleteEndOfService).not.toHaveBeenCalled();
      getEndOfServiceById.mockResolvedValue({ success: true, rows: [{ status: 'draft' }] } as never);
      const ok = await hrApi.deleteEndOfService('eos1', COMPANY_ID);
      expect(ok.success).toBe(true);
      expect(deleteEndOfService).toHaveBeenCalledWith({ id: 'eos1' });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi EOS + leave-provision desktop probes (Phase-73)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('createEndOfService: live-EOS probe via RPC refuses a second active record', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEmployeeById = vi.fn(async () => ({
      success: true,
      rows: [{ hire_date: '2021-08-01', base_salary: 100000, full_name: 'Ahmed' }],
    }));
    const getLiveEndOfService = vi.fn(async () => ({ success: true, rows: [{ status: 'approved' }] }));
    const createEndOfService = vi.fn(async () => ({ success: true, rows: [{ id: 'eos1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEmployeeById, getLiveEndOfService, createEndOfService } },
    });
    try {
      const res = await hrApi.createEndOfService({
        companyId: COMPANY_ID, employeeId: EMP_ID, terminationDate: '2026-08-01', reason: 'resignation',
      } as never);
      expect(res.success).toBe(false);
      expect(res.error).toContain('قيد الاستحقاق محجوز');
      expect(getLiveEndOfService).toHaveBeenCalledWith({ employeeId: EMP_ID });
      expect(createEndOfService).not.toHaveBeenCalled();
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('updateEndOfServiceStatus: desktop cancel writes via the status RPC after the RPC read', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEndOfServiceById = vi.fn(async () => ({
      success: true,
      rows: [{ status: 'approved', eos_amount: 100, employee_id: EMP_ID, termination_date: '2026-08-01' }],
    }));
    const updateEndOfServiceStatus = vi.fn(async () => ({ success: true, rows: [] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEndOfServiceById, updateEndOfServiceStatus } },
    });
    try {
      const res = await hrApi.updateEndOfServiceStatus('eos1', COMPANY_ID, 'cancelled');
      expect(res.success).toBe(true);
      expect(updateEndOfServiceStatus).toHaveBeenCalledWith({ id: 'eos1', status: 'cancelled' });
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('payEndOfService: desktop draft record is refused from the RPC snapshot', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const getEndOfServiceById = vi.fn(async () => ({
      success: true,
      rows: [{ status: 'draft', eos_amount: 100 }],
    }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { hr: { getEndOfServiceById } },
    });
    try {
      const res = await hrApi.payEndOfService('eos1', COMPANY_ID, 'box1');
      expect(res.success).toBe(false);
      expect(res.error).toContain('لا يمكن الدفع قبل اعتماد الاستحقاق');
      expect(adapter.query).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });

  it('postLeaveProvision: duplicate reference probe via accounting.txByReference refuses the rerun', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const txByReference = vi.fn(async () => ({ success: true, rows: [{ id: 'tx1' }] }));
    vi.mocked(isElectronPg).mockReturnValue(true);
    Object.defineProperty(window, 'electronDB', {
      configurable: true,
      value: { accounting: { txByReference } },
    });
    try {
      const res = await hrApi.postLeaveProvision(COMPANY_ID, 2025);
      expect(res.success).toBe(false);
      expect(res.error).toContain('already posted');
      expect(txByReference).toHaveBeenCalledWith({ reference: 'LEAVE-2025' });
    } finally {
      Reflect.deleteProperty(window, 'electronDB');
      vi.mocked(isElectronPg).mockReturnValue(false);
    }
  });
});

describe('hrApi.createEndOfService — server-side computation', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('computes serviceYears/lastSalary/eosAmount from the employee card (client zeros ignored)', async () => {
    let insertParams: unknown[] = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.includes('FROM employees') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ hire_date: '2021-08-01', base_salary: 100000, full_name: 'Ahmed' }] };
      }
      if (sql.includes("LIKE 'hr.%'")) return { success: true, rows: [] };
      if (sql.startsWith('INSERT INTO end_of_service')) {
        insertParams = params;
        return { success: true, rows: [{ id: 'eos1' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    // Client passes garbage zeros (the AI-tool bug this fixes)
    const res = await hrApi.createEndOfService({
      companyId: COMPANY_ID, employeeId: EMP_ID, terminationDate: '2026-08-01',
      serviceYears: 0, lastSalary: 0, eosAmount: 0, reason: 'resignation', status: 'draft',
    } as never);
    expect(res.success).toBe(true);
    // 5 years × 0.5 × 100000 = 250000
    expect(res.eosAmount).toBe(250000);
    expect(res.serviceYears).toBe(5);
    expect(insertParams).toContain(250000);
    expect(insertParams).toContain(5);
  });

  it('rejects termination before hire date', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM employees') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ hire_date: '2026-08-01', base_salary: 100000, full_name: 'X' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createEndOfService({
      companyId: COMPANY_ID, employeeId: EMP_ID, terminationDate: '2020-01-01',
      serviceYears: 9, lastSalary: 9, eosAmount: 9, reason: 'resignation', status: 'draft',
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('قبل التعيين');
  });
});

describe('hrApi.updateEndOfServiceStatus — state machine + accrual JE', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('books the accrual JE atomically on draft → approved', async () => {
    const txStatements: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM end_of_service') && sql.includes('LIMIT 1')) {
          return { success: true, rows: [{ status: 'draft', eos_amount: '250000', employee_id: EMP_ID }] };
        }
        if (sql.includes('FROM default_accounts')) {
          const key = String(params[1] || '');
          return { success: true, rows: [{ account_id: key.includes('eos_payable') ? 'acc-payable' : 'acc-expense' }] };
        }
        if (sql.includes('FROM accounts') && sql.includes('LIMIT 1')) return { success: true, rows: [{ id: 'acc-fb' }] };
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        txStatements.push(...queries);
        return { success: true, results: queries.map(() => ({ rows: [] })) };
      }),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.updateEndOfServiceStatus('eos1', COMPANY_ID, 'approved', 'u1');
    expect(res.success).toBe(true);
    // JE + EOS flip + employee lifecycle stamp (termination date + deactivate)
    expect(txStatements).toHaveLength(3);
    expect(txStatements[0].sql).toMatch(/WITH new_tx AS \(\s*INSERT INTO transactions/);
    expect(txStatements[0].params).toContain(250000);
    expect(txStatements[1].sql).toContain("SET status = 'approved'");
    expect(txStatements[2].sql).toContain('UPDATE employees');
    expect(txStatements[2].sql).toContain('is_active = false');
    expect(txStatements[2].sql).toContain('termination_date = $3::date');
  });

  it('refuses direct approved → paid (must use payEndOfService with a cash box)', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM end_of_service') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ status: 'approved', eos_amount: '1000', employee_id: EMP_ID }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.updateEndOfServiceStatus('eos1', COMPANY_ID, 'paid');
    expect(res.success).toBe(false);
    expect(res.error).toContain('الخزنة');
  });
});

describe('hrApi.payEndOfService — settlement JE against the cash box', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('books Dr payable / Cr cash-box account atomically', async () => {
    const txStatements: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM end_of_service') && sql.includes('LIMIT 1')) {
          return { success: true, rows: [{ status: 'approved', eos_amount: '250000' }] };
        }
        if (sql.includes('FROM default_accounts')) {
          const key = String(params[1] || '');
          return { success: true, rows: [{ account_id: key.includes('eos_payable') ? 'acc-payable' : 'acc-other' }] };
        }
        if (sql.includes('FROM cash_boxes')) return { success: true, rows: [{ account_id: 'acc-cash' }] };
        return { success: true, rows: [] };
      }),
      transaction: vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
        txStatements.push(...queries);
        return { success: true, results: queries.map(() => ({ rows: [] })) };
      }),
    };
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.payEndOfService('eos1', COMPANY_ID, 'box1', 'u1');
    expect(res.success).toBe(true);
    expect(txStatements).toHaveLength(2);
    const jeParams = txStatements[0].params as unknown[];
    expect(jeParams).toContain(250000);
    expect(jeParams).toContain('acc-payable');
    expect(jeParams).toContain('acc-cash');
    expect(txStatements[1].sql).toContain("SET status = 'paid'");
    expect(txStatements[1].sql).toContain('cash_box_id = $3::uuid');
    expect(txStatements[1].sql).toContain('paid_at = NOW()');
  });

  it('refuses payment before approval', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM end_of_service') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ status: 'draft', eos_amount: '100' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.payEndOfService('eos1', COMPANY_ID, 'box1');
    expect(res.success).toBe(false);
    expect(res.error).toContain('قبل اعتماد');
  });
});

// ─── Departments CRUD (v0.8.1) ───────────────────────────────────────────────

describe('hrApi.createDepartment', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('rejects an empty department name', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createDepartment({ companyId: COMPANY_ID, name: '  ' });
    expect(res.success).toBe(false);
    expect(res.error).toContain('اسم القسم مطلوب');
  });

  it('inserts with manager and audit columns', async () => {
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (_sql, params) => {
      capturedParams = params;
      return { success: true, rows: [{ id: 'dep-1' }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createDepartment({ companyId: COMPANY_ID, name: 'المبيعات', managerId: 'u-1' }, 'u-1');
    expect(res.success).toBe(true);
    expect(res.id).toBe('dep-1');
    expect(capturedParams).toContain('المبيعات');
  });
});

describe('hrApi.deleteDepartment — linked-employees guard', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses deletion when employees are linked (count in the message)', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM employees WHERE department_id')) {
        return { success: true, rows: [{ cnt: 3 }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deleteDepartment('dep-1', COMPANY_ID);
    expect(res.success).toBe(false);
    expect(res.error).toContain('لا يمكن حذف القسم');
    expect(res.error).toContain('3');
  });

  it('deletes when no employees are linked', async () => {
    let deleted = false;
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT COUNT(*)::int AS cnt FROM employees WHERE department_id')) {
        return { success: true, rows: [{ cnt: 0 }] };
      }
      if (sql.startsWith('DELETE FROM departments')) deleted = true;
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deleteDepartment('dep-1', COMPANY_ID);
    expect(res.success).toBe(true);
    expect(deleted).toBe(true);
  });
});

// ─── Payroll components CRUD (v0.8.1) ───────────────────────────────────────

describe('hrApi.createPayrollComponent', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('rejects an empty Arabic name', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createPayrollComponent({ companyId: COMPANY_ID, nameAr: '', type: 'earning' } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('مطلوب');
  });

  it('rejects an invalid type', async () => {
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createPayrollComponent({ companyId: COMPANY_ID, nameAr: 'بدل', type: 'bonus' as never } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('نوع المكوّن غير صالح');
  });

  it('inserts a valid earning with sensible flags (affectsGross=true)', async () => {
    let capturedParams: unknown[] = [];
    const adapter = makeMockAdapter(async (_sql, params) => {
      capturedParams = params;
      return { success: true, rows: [{ id: 'pc-1' }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.createPayrollComponent({
      companyId: COMPANY_ID, nameAr: 'بدل سكن', type: 'earning',
      calculationMethod: 'fixed', defaultAmount: 150000,
    } as never);
    expect(res.success).toBe(true);
    expect(capturedParams).toContain('بدل سكن');
    expect(capturedParams).toContain(150000);
  });
});

describe('hrApi.updatePayrollComponent', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('builds a dynamic SET from provided fields only', async () => {
    let capturedSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      capturedSql = sql;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.updatePayrollComponent('pc-1', COMPANY_ID, { defaultAmount: 200000, isActive: false });
    expect(res.success).toBe(true);
    expect(capturedSql).toContain('default_amount = $1');
    expect(capturedSql).toContain('is_active = $2');
    expect(capturedSql).not.toContain('name_ar');
    expect(capturedSql).toContain('updated_at = NOW()');
  });
});

describe('hrApi.deactivatePayrollComponent — soft delete only', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('sets is_active=false and never hard-deletes', async () => {
    let capturedSql = '';
    const adapter = makeMockAdapter(async (sql) => {
      capturedSql = sql;
      return { success: true };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.deactivatePayrollComponent('pc-1', COMPANY_ID);
    expect(res.success).toBe(true);
    expect(capturedSql).toContain('is_active = false');
    expect(capturedSql).not.toContain('DELETE FROM payroll_components');
  });
});

// ─── Attendance normalization (v0.8.1 — the "08:00" timestamptz bug) ────────

describe('hrApi.saveAttendance — server-side punch normalization', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function attendanceAdapter() {
    const txQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    adapter.transaction = vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      txQueries.push(...queries);
      return { success: true, results: queries.map(() => ({ rows: [] })) };
    });
    return { adapter, txQueries };
  }

  it('combines time-only punches with the record date ("08:00" → "YYYY-MM-DD 08:00:00")', async () => {
    const { adapter, txQueries } = attendanceAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '08:00', checkOut: '17:00', overtimeHours: 0, status: 'present',
    } as never]);
    expect(res.success).toBe(true);
    const insert = txQueries.find((q) => q.sql.includes('INSERT INTO attendance'));
    expect(insert).toBeDefined();
    // The exact bug fix: NO bare "08:00" ever reaches a timestamptz column
    expect(insert?.params).not.toContain('08:00');
    expect(insert?.params).toContain('2026-08-31 08:00:00');
    expect(insert?.params).toContain('2026-08-31 17:00:00');
    expect(insert?.sql).toContain('::timestamptz');
  });

  it('keeps full datetimes from the AI tool and derives overtime server-side', async () => {
    const { adapter, txQueries } = attendanceAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '2026-08-31 08:00', checkOut: '2026-08-31 18:30', overtimeHours: 0, status: 'present',
    } as never]);
    const insert = txQueries.find((q) => q.sql.includes('INSERT INTO attendance'));
    expect(insert?.params).toContain('2026-08-31 08:00:00');
    expect(insert?.params).toContain('2026-08-31 18:30:00');
    // 10.5h worked − 8h standard = 2.5h overtime (server-derived, not client)
    expect(insert?.params).toContain(2.5);
  });

  it('stores NULL punches for absent records (check_in nullable since 0016)', async () => {
    const { adapter, txQueries } = attendanceAdapter();
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '', checkOut: undefined, overtimeHours: 0, status: 'absent',
    } as never]);
    const insert = txQueries.find((q) => q.sql.includes('INSERT INTO attendance'));
    expect(insert?.params).toContain(null);
    expect(insert?.params).not.toContain('');
  });

  it('UPSERTS (UPDATE branch) when the record already exists — pg Date objects must not break the lookup key (uq_attendance_emp_date regression)', async () => {
    // Regression: the pre-fetch returned `date` as a pg Date object; building
    // the map key with the raw value produced locale text ("Mon Aug 31...")
    // that never matched "2026-08-31" → the upsert ALWAYS inserted →
    // duplicate key on uq_attendance_emp_date.
    const txQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('SELECT employee_id, date, id FROM attendance')) {
        // Simulate pg: `date` column comes back as a REAL Date object.
        return { success: true, rows: [{ employee_id: EMP_ID, date: new Date('2026-08-31T00:00:00'), id: 'att-existing' }] };
      }
      return { success: true, rows: [] };
    });
    adapter.transaction = vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      txQueries.push(...queries);
      return { success: true, results: queries.map(() => ({ rows: [] })) };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '08:00', checkOut: '17:00', overtimeHours: 0, status: 'present',
    } as never]);

    // The EXISTING record must be UPDATED — never re-inserted (which would
    // blow the unique constraint in production).
    expect(txQueries).toHaveLength(1);
    expect(txQueries[0].sql).toContain('UPDATE attendance');
    expect(txQueries[0].sql).not.toContain('INSERT INTO attendance');
  });
});

describe('hrApi Phase 5 fiscal lock (closed year refuses postings)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('postPayrollRun refuses inside a closed fiscal year', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const year = Number(today.slice(0, 4));
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM payroll_runs pr')) {
        return {
          success: true,
          rows: [{ run_number: 'PR-1', status: 'draft', gross: 1000, deductions: 100, net: 900 }],
        };
      }
      if (sql.includes('FROM accounting_periods')) {
        return {
          success: true,
          rows: [{
            id: 'p1', company_id: COMPANY_ID, year,
            start_date: `${year}-01-01`, end_date: `${year}-12-31`,
            status: 'closed', closed_at: 'x',
          }],
        };
      }
      // Payroll accounts resolve before the gates run.
      if (sql.includes('FROM default_accounts') || sql.includes('FROM accounts')) {
        return { success: true, rows: [{ account_id: 'acc-1', id: 'acc-1' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.postPayrollRun('run1', COMPANY_ID, 'user1');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/مقفلة/);
  });
});

describe('hrApi.mapAttendanceRow — date/time mapping (Phase 45 guard)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns YYYY-MM-DD dates and HH:mm punches from raw pg Date values', async () => {
    // pg returns Date objects for date/timestamptz columns — String(date) is
    // locale text ("Mon Aug 31 2026...") that never matches a date filter.
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM attendance a JOIN employees')) {
        return {
          success: true,
          rows: [{
            id: 'att-1', company_id: COMPANY_ID, employee_id: EMP_ID, employee_name: 'Ahmed',
            date: new Date('2026-08-31T00:00:00'),           // local midnight
            check_in: new Date('2026-08-31T08:05:00'),        // 08:05 local
            check_out: new Date('2026-08-31T17:00:00'),       // 17:00 local
            overtime_hours: '2.5', status: 'present',
          }],
        };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.getAttendance(COMPANY_ID, 8, 2026);
    expect(res.success).toBe(true);
    const rec = res.data?.[0];
    expect(rec?.date).toBe('2026-08-31');
    expect(rec?.checkIn).toMatch(/^\d{2}:\d{2}$/);
    expect(rec?.overtimeHours).toBe(2.5);
  });
});

describe('hrApi.postLeaveProvision — IAS 19 unused-leave liability (Phase 5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // One active employee: salary 30000 (daily 1000), 6 annual days used of
  // 21 entitled → remaining 15 → target 15000.
  function provisionDb(provisionBalance: number, dup = false) {
    const tx: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async (sql, params) => {
      if (sql.includes('FROM employees')) {
        return { success: true, rows: [{ id: 'emp-1', base_salary: 30000 }] };
      }
      if (sql.includes('FROM leaves')) return { success: true, rows: [{ total: 6 }] };
      if (sql.includes('FROM settings')) return { success: true, rows: [] };
      if (sql.includes('FROM default_accounts')) {
        return { success: true, rows: [{ account_id: 'acc-' + String(params[1]) }] };
      }
      if (sql.includes(`a.code = '21504'`)) {
        // Signed (debit − credit): a credit balance reads negative.
        return { success: true, rows: [{ bal: -provisionBalance }] };
      }
      if (sql.includes('FROM transactions')) {
        return { success: true, rows: dup ? [{ id: 't-old' }] : [] };
      }
      return { success: true, rows: [] };
    });
    // Capture the atomic batch while still answering reads.
    const innerTx = adapter.transaction;
    adapter.transaction = vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      const r = await (innerTx as (...a: unknown[]) => Promise<{ success: boolean }>)(
        queries as unknown as { sql: string; params?: unknown[] }[]
      );
      for (const q of queries) tx.push(q);
      return r;
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return { adapter, tx };
  }

  it('tops up the provision: Dr salaries / Cr 21504 for target − current', async () => {
    const { tx } = provisionDb(5000);
    const res = await hrApi.postLeaveProvision(COMPANY_ID, 2024, 'user1');
    expect(res.success, res.error || '').toBe(true);
    if (!res.success || !res.data) return;
    expect(res.data.reference).toBe('LEAVE-2024');
    expect(res.data.employees).toBe(1);
    expect(res.data.amount).toBe(10000);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const legs = [0, 1].map((i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'acc-default_salaries')).toMatchObject({ debit: 10000, credit: 0 });
    expect(legs.find((l) => l.acc === 'acc-default_leave_provision')).toMatchObject({ debit: 0, credit: 10000 });
  });

  it('reverses excess provision when the target fell below current', async () => {
    const { tx } = provisionDb(20000);
    const res = await hrApi.postLeaveProvision(COMPANY_ID, 2024, 'user1');
    expect(res.success).toBe(true);
    if (!res.success || !res.data) return;
    expect(res.data.amount).toBe(-5000);
    const je = tx.find((q) => q.sql.includes('WITH new_tx'))!;
    const flat = je.params || [];
    const legs = [0, 1].map((i) => ({
      acc: String(flat[8 + i * 4]),
      debit: Number(flat[8 + i * 4 + 1]),
      credit: Number(flat[8 + i * 4 + 2]),
    }));
    expect(legs.find((l) => l.acc === 'acc-default_leave_provision')).toMatchObject({ debit: 5000, credit: 0 });
  });

  it('posts nothing when already exactly provided', async () => {
    const { tx } = provisionDb(15000);
    const res = await hrApi.postLeaveProvision(COMPANY_ID, 2024, 'user1');
    expect(res.success).toBe(true);
    if (!res.success || !res.data) return;
    expect(res.data.amount).toBe(0);
    expect(tx.some((q) => q.sql.includes('WITH new_tx'))).toBe(false);
  });

  it('refuses reruns and future years', async () => {
    provisionDb(0, true);
    const dup = await hrApi.postLeaveProvision(COMPANY_ID, 2024, 'user1');
    expect(dup.success).toBe(false);
    expect(dup.error).toMatch(/already posted/);

    const future = await hrApi.postLeaveProvision(COMPANY_ID, 2100, 'user1');
    expect(future.success).toBe(false);
  });
});

// ─── Hardening pass: late derivation, EOS duplicate guard, draft-only runs ───

describe('hrApi.saveAttendance — server-derived late status', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function attAdapter() {
    const txQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async () => ({ success: true, rows: [] }));
    adapter.transaction = vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      txQueries.push(...queries);
      return { success: true, results: queries.map(() => ({ rows: [] })) };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return txQueries;
  }

  it('relables a late punch as late even when the caller sent present', async () => {
    const txQueries = attAdapter();
    const res = await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '09:30', checkOut: '18:30', overtimeHours: 0, status: 'present',
    } as never]);
    expect(res.success).toBe(true);
    const insert = txQueries.find((q) => q.sql.includes('INSERT INTO attendance'));
    expect(insert?.params).toContain('late');
    // 9h worked − 8h standard = 1h overtime, derived (not caller-supplied)
    expect(insert?.params).toContain(1);
  });

  it('derives overtime for records the caller marked late by hand', async () => {
    const txQueries = attAdapter();
    const res = await hrApi.saveAttendance([{
      companyId: COMPANY_ID, employeeId: EMP_ID, date: '2026-08-31',
      checkIn: '08:00', checkOut: '19:00', overtimeHours: 0, status: 'late',
    } as never]);
    expect(res.success).toBe(true);
    const insert = txQueries.find((q) => q.sql.includes('INSERT INTO attendance'));
    expect(insert?.params).toContain(3); // 11h − 8h
  });
});

describe('hrApi.createEndOfService — one live record per employee', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses a second live EOS for the same employee', async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM employees') && sql.includes('LIMIT 1')) {
        return { success: true, rows: [{ hire_date: '2021-08-01', base_salary: 100000, full_name: 'Ahmed' }] };
      }
      if (sql.includes('FROM end_of_service') && sql.includes("status IN ('draft', 'approved', 'paid')")) {
        return { success: true, rows: [{ status: 'approved' }] };
      }
      return { success: true, rows: [] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);

    const res = await hrApi.createEndOfService({
      companyId: COMPANY_ID, employeeId: EMP_ID, terminationDate: '2026-08-01', reason: 'resignation',
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('قائم');
  });
});

describe('hrApi.createPayrollRun — draft-only birth + period eligibility', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function runAdapter(employee: Record<string, unknown>) {
    const txQueries: Array<{ sql: string; params?: unknown[] }> = [];
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes('FROM payroll_runs') && sql.includes("IN ('draft', 'posted')")) return { success: true, rows: [] };
      if (sql.includes('FROM employees') && sql.includes('ANY($2')) return { success: true, rows: [employee] };
      return { success: true, rows: [] };
    });
    adapter.transaction = vi.fn(async (queries: Array<{ sql: string; params?: unknown[] }>) => {
      txQueries.push(...queries);
      return { success: true, results: queries.map(() => ({ rows: [] })) };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    return txQueries;
  }

  it('forces draft even when the caller asks for posted (no JE-less posting)', async () => {
    const txQueries = runAdapter({ id: 'e1', full_name: 'Ahmed', base_salary: 300000, hire_date: '2020-01-01' });
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, status: 'posted', lines: [{ employeeId: 'e1' }],
    } as never);
    expect(res.success).toBe(true);
    const header = txQueries.find((q) => q.sql.includes('INSERT INTO payroll_runs'));
    expect(header?.params).toContain('draft');
    expect(header?.params).not.toContain('posted');
  });

  it('rejects an employee whose service window misses the period', async () => {
    runAdapter({ id: 'e1', full_name: 'Future Hire', base_salary: 300000, hire_date: '2027-01-01' });
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, status: 'draft', lines: [{ employeeId: 'e1' }],
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('خارج فترة الخدمة');
    expect(res.error).toContain('Future Hire');
  });

  it('rejects duplicate employee lines', async () => {
    runAdapter({ id: 'e1', full_name: 'Ahmed', base_salary: 300000, hire_date: '2020-01-01' });
    const res = await hrApi.createPayrollRun({
      companyId: COMPANY_ID, month: 8, year: 2026, status: 'draft',
      lines: [{ employeeId: 'e1' }, { employeeId: 'e1' }],
    } as never);
    expect(res.success).toBe(false);
    expect(res.error).toContain('مكرر');
  });
});

describe('hrApi date mapping + leave-balance year', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('maps hire_date Date objects to YYYY-MM-DD (never locale text)', async () => {
    const adapter = makeMockAdapter(async () => ({
      success: true,
      rows: [{
        id: EMP_ID, company_id: COMPANY_ID, employee_number: EMP_NUM, full_name: 'Khalid',
        is_active: true,
        hire_date: new Date('2026-08-31T00:00:00'),
        termination_date: new Date('2030-01-15T00:00:00'),
      }],
    }));
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.getEmployees(COMPANY_ID);
    expect(res.data?.[0].hireDate).toBe('2026-08-31');
    expect(res.data?.[0].terminationDate).toBe('2030-01-15');
  });

  it('getLeaveBalances queries the requested year, not always the current one', async () => {
    const seenParams: unknown[][] = [];
    const adapter = makeMockAdapter(async (_sql, params) => {
      seenParams.push(params);
      return { success: true, rows: [{ total: 0 }] };
    });
    vi.mocked(getDbAdapter).mockResolvedValue(adapter as never);
    const res = await hrApi.getLeaveBalances(COMPANY_ID, EMP_ID, 2027);
    expect(res.success).toBe(true);
    expect(seenParams.flat()).toContain('2027-01-01');
    expect(seenParams.flat()).toContain('2027-12-31');
    expect(seenParams.flat()).not.toContain(`${new Date().getFullYear()}-01-01`);
  });
});
