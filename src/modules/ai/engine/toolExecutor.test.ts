import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/core/utils/auditLogger', () => ({
  logAudit: vi.fn(() => Promise.resolve()),
}));

import { executeToolCall, canExecute, resolveTool } from './toolExecutor';
import { registerTool, clearToolRegistry } from '../tools/registry';
import { useAuthStore } from '@/modules/auth/store';
import { logAudit } from '@/core/utils/auditLogger';
import type { ToolDefinition, ToolContext } from '../types';
import type { User } from '@/modules/auth/types';

const ctx: ToolContext = { companyId: 'c1', userId: 'u1' };

const adminUser: User = { id: '1', username: 'admin', email: 'a@b.com', role: 'admin', isActive: true };
const viewerUser: User = { id: '2', username: 'viewer', email: 'v@b.com', role: 'viewer', isActive: true };

function makeTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'test.tool',
    labelAr: 'أداة اختبار',
    descriptionAr: 'وصف',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ data: 'result' }),
    ...overrides,
  };
}

describe('toolExecutor', () => {
  beforeEach(() => {
    clearToolRegistry();
    useAuthStore.getState().logout();
    vi.clearAllMocks();
  });

  describe('resolveTool', () => {
    it('resolves a registered tool', () => {
      registerTool(makeTool());
      expect(resolveTool('test.tool')).toBeDefined();
    });

    it('returns undefined for unknown tool', () => {
      expect(resolveTool('unknown')).toBeUndefined();
    });
  });

  describe('canExecute', () => {
    it('returns true when user has permission', () => {
      useAuthStore.getState().login(adminUser);
      expect(canExecute(makeTool())).toBe(true);
    });

    it('returns false when user lacks permission', () => {
      useAuthStore.getState().login(viewerUser); // viewer fallback lacks some
      const tool = makeTool({ permission: 'hr.delete' as ToolDefinition['permission'] });
      expect(canExecute(tool)).toBe(false);
    });

    it('returns false when not authenticated', () => {
      expect(canExecute(makeTool())).toBe(false);
    });
  });

  describe('executeToolCall', () => {
    it('executes tool and returns result', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({ execute: async (args) => ({ got: args.x }) }));
      const outcome = await executeToolCall('test.tool', { x: 42 }, ctx);
      expect(outcome.ok).toBe(true);
      expect(outcome.result).toEqual({ got: 42 });
    });

    it('returns error for unknown tool', async () => {
      useAuthStore.getState().login(adminUser);
      const outcome = await executeToolCall('missing', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('غير معروفة');
    });

    it('suggests the closest registered tool for near-miss names (live 2026-10-02)', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({ name: 'hr.get_employees', permission: 'hr.view' }));
      const outcome = await executeToolCall('hr.get_ employees', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('hr.get_employees');
    });

    it('rejects when user lacks permission', async () => {
      useAuthStore.getState().login(viewerUser);
      registerTool(makeTool({ permission: 'hr.delete' as ToolDefinition['permission'] }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('صلاحية');
    });

    it('catches execution exceptions and returns error message', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({
        execute: async () => { throw new Error('DB exploded'); },
      }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toBe('DB exploded');
    });

    it('treats a returned { error } as FAILURE, never success (silent-batch regression)', async () => {
      // 2026-09-08: batch-create returned { error: 'cannot cast…' } and the
      // card rendered green with an error payload — the worker never started.
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({
        dangerLevel: 'write',
        execute: async () => ({ error: 'cannot cast type integer to jsonb' }),
      }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toBe('cannot cast type integer to jsonb');
      expect(outcome.errorClass).toBeDefined();
    });

    it('forwards a tool-returned errorCode to the taxonomy, skipping the regex', async () => {
      // The adapters classify at their boundary; a tool that preserves the
      // key must not be re-guessed from prose. The sentence here is chosen to
      // match NOTHING in the regex table — only the key can land the code.
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({
        dangerLevel: 'write',
        execute: async () => ({ error: 'مرجع زائف لا يطابق أي نمط', errorCode: 'FK_VIOLATION' }),
      }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.errorClass?.code).toBe('INVALID_REFERENCE');
    });

    it('does not audit-log tools that return { error }', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({
        dangerLevel: 'write',
        execute: async () => ({ error: 'nope' }),
      }));
      await executeToolCall('test.tool', {}, ctx);
      expect(logAudit).not.toHaveBeenCalled();
    });

    it('does NOT audit-log read tools', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({ dangerLevel: 'read' }));
      await executeToolCall('test.tool', {}, ctx);
      expect(logAudit).not.toHaveBeenCalled();
    });

    it('audit-logs write tools with args and company context', async () => {
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({ dangerLevel: 'write' }));
      await executeToolCall('test.tool', { amount: 500 }, ctx);
      expect(logAudit).toHaveBeenCalledTimes(1);
      const call = vi.mocked(logAudit).mock.calls[0][0];
      expect(call.companyId).toBe('c1');
      expect(call.userId).toBe('u1');
      expect(call.tableName).toBe('ai_tool_calls');
    });

    it('audit-log failure does not break execution', async () => {
      vi.mocked(logAudit).mockRejectedValueOnce(new Error('audit down'));
      useAuthStore.getState().login(adminUser);
      registerTool(makeTool({ dangerLevel: 'write' }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(true);
    });

    it('sanitizes messy LLM args before the tool sees them (digits, separators, dates)', async () => {
      useAuthStore.getState().login(adminUser);
      let received: Record<string, unknown> = {};
      registerTool(makeTool({
        execute: async (args) => { received = args; return { ok: true }; },
      }));

      await executeToolCall('test.tool', {
        amount: '١٣٢,٥٠٠ ريال',
        dueDate: '12-8',
        quantity: '2 500',
        customerId: 'cust-1',
      }, ctx);

      expect(received.amount).toBe(132500);
      expect(received.dueDate).toBe(`${new Date().getFullYear()}-08-12`);
      expect(received.quantity).toBe(2500);
      expect(received.customerId).toBe('cust-1'); // untouched
    });

    it('post gate: refuses a posting tool without postRequested (execute NOT called)', async () => {
      useAuthStore.getState().login(adminUser);
      const exec = vi.fn(async () => ({ ok: true }));
      registerTool(makeTool({ dangerLevel: 'post', execute: exec }));
      const outcome = await executeToolCall('test.tool', {}, ctx);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('الترحيل ممنوع');
      expect(exec).not.toHaveBeenCalled();
    });

    it('post gate: allows a posting tool with postRequested:true', async () => {
      useAuthStore.getState().login(adminUser);
      const exec = vi.fn(async () => ({ ok: true }));
      registerTool(makeTool({ dangerLevel: 'post', execute: exec }));
      const outcome = await executeToolCall('test.tool', {}, { ...ctx, postRequested: true });
      expect(outcome.ok).toBe(true);
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it('post gate: downgrades status:"posted" creates to draft without intent', async () => {
      useAuthStore.getState().login(adminUser);
      const exec = vi.fn(async (args: Record<string, unknown>) => ({ status: args.status }));
      registerTool(makeTool({
        dangerLevel: 'write',
        parameters: { type: 'object', properties: { status: { type: 'string', enum: ['draft', 'posted'] } } },
        execute: exec,
      }));
      const callerArgs = { status: 'posted' };
      const outcome = await executeToolCall('test.tool', callerArgs, ctx);
      expect(outcome.ok).toBe(true);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0][0].status).toBe('draft');
      // Downgrade mutates only the sanitized copy, never the caller's object.
      expect(callerArgs.status).toBe('posted');
    });

    it('post gate: keeps status:"posted" with explicit intent', async () => {
      useAuthStore.getState().login(adminUser);
      const exec = vi.fn(async (args: Record<string, unknown>) => ({ status: args.status }));
      registerTool(makeTool({
        dangerLevel: 'write',
        parameters: { type: 'object', properties: { status: { type: 'string', enum: ['draft', 'posted'] } } },
        execute: exec,
      }));
      const outcome = await executeToolCall('test.tool', { status: 'posted' }, { ...ctx, postRequested: true });
      expect(outcome.ok).toBe(true);
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0][0].status).toBe('posted');
    });
  });
});
