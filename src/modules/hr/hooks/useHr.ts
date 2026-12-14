import { useState, useEffect, useCallback } from 'react';
import { hrApi } from '../api';
import { usePaginatedList } from '@/core/hooks/usePaginatedList';
import { useAuthStore } from '@/modules/auth/store';
import type { Employee, AttendanceRecord, PayrollRun, Leave, EndOfService } from '../types';

export function useEmployees(companyId: string) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!companyId) return;
    async function load() {
      setIsLoading(true);
      const res = await hrApi.getEmployees(companyId);
      if (res.success && res.data) setEmployees(res.data);
      setIsLoading(false);
    }
    load();
  }, [companyId]);

  const refresh = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getEmployees(companyId);
    if (res.success && res.data) setEmployees(res.data);
    setIsLoading(false);
  }, [companyId]);

  const create = useCallback(async (data: Omit<Employee, 'id'>) => {
    const res = await hrApi.createEmployee(data, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, user?.id]);

  const update = useCallback(async (id: string, data: Partial<Omit<Employee, 'id' | 'companyId'>>) => {
    const res = await hrApi.updateEmployee(id, companyId, data, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteEmployee(id, companyId);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId]);

  return { employees, isLoading, refresh, create, update, remove };
}

export function useAttendance(companyId: string, month: number, year: number) {
  const [records, setRecords] = useState<AttendanceRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  const load = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getAttendance(companyId, month, year);
    if (res.success && res.data) setRecords(res.data);
    setIsLoading(false);
  }, [companyId, month, year]);

  useEffect(() => {
    load();
  }, [load]);

  const save = useCallback(async (data: Omit<AttendanceRecord, 'id'>[]) => {
    const res = await hrApi.saveAttendance(data, user?.id);
    if (res.success) await load();
    return res;
  }, [load, user?.id]);

  return { records, isLoading, save, refresh: load };
}

export function usePayrollRuns(companyId: string) {
  const [payrolls, setPayrolls] = useState<PayrollRun[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!companyId) return;
    async function load() {
      setIsLoading(true);
      const res = await hrApi.getPayrollRuns(companyId);
      if (res.success && res.data) setPayrolls(res.data);
      setIsLoading(false);
    }
    load();
  }, [companyId]);

  const refresh = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getPayrollRuns(companyId);
    if (res.success && res.data) setPayrolls(res.data);
    setIsLoading(false);
  }, [companyId]);

  const create = useCallback(async (data: import('../api').CreatePayrollRunInput) => {
    const res = await hrApi.createPayrollRun(data, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, user?.id]);

  const post = useCallback(async (id: string) => {
    const res = await hrApi.postPayrollRun(id, companyId, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId, user?.id]);

  return { payrolls, isLoading, refresh, create, post };
}

export interface PayrollFilters {
  status?: string;
}

export function usePayrollRunsPaginated(companyId: string, filters?: PayrollFilters) {
  const user = useAuthStore((s) => s.user);
  const { reload: reloadList, ...list } = usePaginatedList<PayrollRun>(
    (page, pageSize) => hrApi.getPayrollRunsPaginated(companyId, page, pageSize, filters),
    [companyId, filters?.status]
  );

  const create = useCallback(async (data: import('../api').CreatePayrollRunInput) => {
    const res = await hrApi.createPayrollRun(data, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, user?.id]);

  const post = useCallback(async (id: string) => {
    const res = await hrApi.postPayrollRun(id, companyId, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  const removeDraft = useCallback(async (id: string) => {
    const res = await hrApi.deletePayrollRun(id, companyId, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  return {
    payrolls: list.items,
    total: list.total,
    page: list.page,
    pageSize: list.pageSize,
    isLoading: list.isLoading,
    goToPage: list.goToPage,
    changePageSize: list.changePageSize,
    create,
    post,
    removeDraft,
    reload: reloadList,
  };
}

export function useLeaves(companyId: string) {
  const [leaves, setLeaves] = useState<Leave[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!companyId) return;
    async function load() {
      setIsLoading(true);
      const res = await hrApi.getLeaves(companyId);
      if (res.success && res.data) setLeaves(res.data);
      setIsLoading(false);
    }
    load();
  }, [companyId]);

  const refresh = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getLeaves(companyId);
    if (res.success && res.data) setLeaves(res.data);
    setIsLoading(false);
  }, [companyId]);

  const create = useCallback(async (data: import('../api').CreateLeaveInput) => {
    const res = await hrApi.createLeave(data, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, user?.id]);

  // The approver is the caller — the API takes no approver argument (the
  // Electron channel stamps the session identity, and the local path stamps
  // this user), so a leave can never be approved in someone else's name.
  const updateStatus = useCallback(async (id: string, status: Leave['status']) => {
    const res = await hrApi.updateLeaveStatus(id, companyId, status, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteLeave(id, companyId);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId]);

  return { leaves, isLoading, refresh, create, updateStatus, remove };
}

export interface LeaveFilters {
  status?: string;
}

export function useLeavesPaginated(companyId: string, filters?: LeaveFilters) {
  const user = useAuthStore((s) => s.user);
  const { reload: reloadList, ...list } = usePaginatedList<Leave>(
    (page, pageSize) => hrApi.getLeavesPaginated(companyId, page, pageSize, filters),
    [companyId, filters?.status]
  );

  const create = useCallback(async (data: import('../api').CreateLeaveInput) => {
    const res = await hrApi.createLeave(data, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, user?.id]);

  const updateStatus = useCallback(async (id: string, status: Leave['status']) => {
    const res = await hrApi.updateLeaveStatus(id, companyId, status, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteLeave(id, companyId);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId]);

  return {
    leaves: list.items,
    total: list.total,
    page: list.page,
    pageSize: list.pageSize,
    isLoading: list.isLoading,
    goToPage: list.goToPage,
    changePageSize: list.changePageSize,
    create,
    updateStatus,
    remove,
    reload: reloadList,
  };
}

export function useEndOfServices(companyId: string) {
  const [items, setItems] = useState<EndOfService[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  useEffect(() => {
    if (!companyId) return;
    async function load() {
      setIsLoading(true);
      const res = await hrApi.getEndOfServices(companyId);
      if (res.success && res.data) setItems(res.data);
      setIsLoading(false);
    }
    load();
  }, [companyId]);

  const refresh = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getEndOfServices(companyId);
    if (res.success && res.data) setItems(res.data);
    setIsLoading(false);
  }, [companyId]);

  const create = useCallback(async (data: import('../api').CreateEndOfServiceInput) => {
    const res = await hrApi.createEndOfService(data, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, user?.id]);

  const updateStatus = useCallback(async (id: string, status: EndOfService['status']) => {
    const res = await hrApi.updateEndOfServiceStatus(id, companyId, status, user?.id);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteEndOfService(id, companyId);
    if (res.success) await refresh();
    return res;
  }, [refresh, companyId]);

  return { items, isLoading, refresh, create, updateStatus, remove };
}

export interface EndOfServiceFilters {
  status?: string;
}

export function useEndOfServicesPaginated(companyId: string, filters?: EndOfServiceFilters) {
  const user = useAuthStore((s) => s.user);
  const { reload: reloadList, ...list } = usePaginatedList<EndOfService>(
    (page, pageSize) => hrApi.getEndOfServicesPaginated(companyId, page, pageSize, filters),
    [companyId, filters?.status]
  );

  const create = useCallback(async (data: import('../api').CreateEndOfServiceInput) => {
    const res = await hrApi.createEndOfService(data, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, user?.id]);

  const updateStatus = useCallback(async (id: string, status: EndOfService['status']) => {
    const res = await hrApi.updateEndOfServiceStatus(id, companyId, status, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  const pay = useCallback(async (id: string, cashBoxId: string) => {
    const res = await hrApi.payEndOfService(id, companyId, cashBoxId, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteEndOfService(id, companyId);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId]);

  return {
    items: list.items,
    total: list.total,
    page: list.page,
    pageSize: list.pageSize,
    isLoading: list.isLoading,
    goToPage: list.goToPage,
    changePageSize: list.changePageSize,
    create,
    updateStatus,
    pay,
    remove,
    reload: reloadList,
  };
}

export interface EmployeeFilters {
  isActive?: boolean;
  departmentId?: string;
  search?: string;
}

export function useEmployeesPaginated(companyId: string, filters?: EmployeeFilters) {
  const user = useAuthStore((s) => s.user);
  const { reload: reloadList, ...list } = usePaginatedList<Employee>(
    (page, pageSize) => hrApi.getEmployeesPaginated(companyId, page, pageSize, filters),
    [companyId, filters?.isActive, filters?.departmentId, filters?.search]
  );

  const create = useCallback(async (data: Omit<Employee, 'id'>) => {
    const res = await hrApi.createEmployee(data, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, user?.id]);

  const update = useCallback(async (id: string, data: Partial<Omit<Employee, 'id' | 'companyId'>>) => {
    const res = await hrApi.updateEmployee(id, companyId, data, user?.id);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteEmployee(id, companyId);
    if (res.success) await reloadList();
    return res;
  }, [reloadList, companyId]);

  return {
    employees: list.items,
    total: list.total,
    page: list.page,
    pageSize: list.pageSize,
    isLoading: list.isLoading,
    goToPage: list.goToPage,
    changePageSize: list.changePageSize,
    create,
    update,
    remove,
    reload: reloadList,
  };
}

export type HrKpis = NonNullable<Awaited<ReturnType<typeof hrApi.getHrKpis>>['data']>;

/**
 * Company-wide HR aggregates (full-table counts from getHrKpis). Use this
 * for KPI cards — NEVER derive counts from a paginated page's items.
 */
export function useHrKpis(companyId: string) {
  const [kpis, setKpis] = useState<HrKpis | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const load = useCallback(async () => {
    if (!companyId) {
      setKpis(null);
      return;
    }
    setIsLoading(true);
    const res = await hrApi.getHrKpis(companyId);
    if (res.success && res.data) setKpis(res.data);
    setIsLoading(false);
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  return { kpis, isLoading, reload: load };
}

/** Leave balances per type for one employee (entitlement − used this year). */
export function useLeaveBalances(companyId: string, employeeId: string, year?: number) {
  const [balances, setBalances] = useState<import('../payrollEngine').LeaveBalance[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const load = useCallback(async () => {
    if (!companyId || !employeeId) {
      setBalances([]);
      return;
    }
    setIsLoading(true);
    const res = await hrApi.getLeaveBalances(companyId, employeeId, year);
    if (res.success && res.data) setBalances(res.data);
    setIsLoading(false);
  }, [companyId, employeeId, year]);

  useEffect(() => {
    load();
  }, [load]);

  return { balances, isLoading, reload: load };
}

/** Departments lookup for the employee form select. */
export function useDepartments(companyId: string) {
  const [departments, setDepartments] = useState<Array<{ id: string; name: string }>>([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    async function load() {
      setIsLoading(true);
      const res = await hrApi.getDepartments(companyId);
      if (!cancelled) {
        if (res.success && res.data) setDepartments(res.data);
        setIsLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [companyId]);

  return { departments, isLoading };
}

/** Full departments CRUD (in-memory list + reload-after-mutation). */
export function useDepartmentsCrud(companyId: string) {
  const [items, setItems] = useState<import('../types').Department[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  const load = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getDepartments(companyId);
    if (res.success && res.data) setItems(res.data);
    setIsLoading(false);
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  const create = useCallback(async (data: { companyId: string; name: string; managerId?: string }) => {
    const res = await hrApi.createDepartment(data, user?.id);
    if (res.success) await load();
    return res;
  }, [load, user?.id]);

  const update = useCallback(async (id: string, data: { name?: string; managerId?: string | null }) => {
    const res = await hrApi.updateDepartment(id, companyId, data, user?.id);
    if (res.success) await load();
    return res;
  }, [load, companyId, user?.id]);

  const remove = useCallback(async (id: string) => {
    const res = await hrApi.deleteDepartment(id, companyId);
    if (res.success) await load();
    return res;
  }, [load, companyId]);

  return { items, isLoading, create, update, remove, reload: load };
}

/** Payroll components CRUD (in-memory list + reload-after-mutation). */
export function usePayrollComponentsCrud(companyId: string) {
  const [items, setItems] = useState<import('../types').PayrollComponent[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const user = useAuthStore((s) => s.user);

  const load = useCallback(async () => {
    if (!companyId) return;
    setIsLoading(true);
    const res = await hrApi.getPayrollComponentsList(companyId);
    if (res.success && res.data) setItems(res.data);
    setIsLoading(false);
  }, [companyId]);

  useEffect(() => {
    load();
  }, [load]);

  const create = useCallback(async (data: Parameters<typeof hrApi.createPayrollComponent>[0]) => {
    const res = await hrApi.createPayrollComponent(data, user?.id);
    if (res.success) await load();
    return res;
  }, [load, user?.id]);

  const update = useCallback(async (id: string, data: Parameters<typeof hrApi.updatePayrollComponent>[2]) => {
    const res = await hrApi.updatePayrollComponent(id, companyId, data, user?.id);
    if (res.success) await load();
    return res;
  }, [load, companyId, user?.id]);

  const deactivate = useCallback(async (id: string) => {
    const res = await hrApi.deactivatePayrollComponent(id, companyId, user?.id);
    if (res.success) await load();
    return res;
  }, [load, companyId, user?.id]);

  return { items, isLoading, create, update, deactivate, reload: load };
}
