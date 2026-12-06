/**
 * Golden evaluation runner (Phase-3) — scores the DETERMINISTIC layers of
 * the agent (planner / router / entity decision / claims guard) against
 * eval/goldenData.ts. No LLM calls: every case is answered by pure code
 * paths, so the set runs in CI in milliseconds and can gate merges.
 *
 * The live-LLM part of eval (does the MODEL pick the right tool and fill
 * slots correctly given these routed sets?) belongs to a keyed CI job —
 * this harness gates the deterministic 90% the system itself controls,
 * and gives a JEV-on/JEV-off comparison point: router cases can be scored
 * through the legacy keyword router today; scoring them through the JEV
 * router (same phrases, calibrated Choice) is the measurement that
 * decides whether JEV earns promotion from advisory.
 */
import { planRequest } from '../engine/requestPlanner';
import { claimsBusinessAction, claimsGlobalCompletion } from '../engine/claims';
import { decideEntityStatus } from '../engine/entityService';
import type { EntityMatch } from '../entityResolver';
import {
  PLANNER_CASES,
  ROUTER_CASES,
  ENTITY_CASES,
  CLAIMS_CASES,
} from './goldenData';

export interface GoldenFailure {
  category: string;
  id: string;
  detail: string;
}

export interface GoldenCategoryScore {
  total: number;
  passed: number;
}

export interface GoldenReport {
  at: string;
  total: number;
  passed: number;
  accuracy: number;
  byCategory: Record<string, GoldenCategoryScore>;
  failures: GoldenFailure[];
}

export type RouteNamesForPhrase = (phrase: string) => string[];

function toMatches(candidates: Array<{ id: string; name: string; confidence: number }>): EntityMatch[] {
  return candidates.map((c) => ({
    type: 'customer' as EntityMatch['type'],
    id: c.id,
    name: c.name,
    labelAr: 'عميل',
    confidence: c.confidence,
  }));
}

export function runGoldenEval(routeNamesForPhrase?: RouteNamesForPhrase): GoldenReport {
  const byCategory: Record<string, GoldenCategoryScore> = {};
  const failures: GoldenFailure[] = [];
  const bump = (category: string, ok: boolean, id: string, detail: string) => {
    const slot = (byCategory[category] ??= { total: 0, passed: 0 });
    slot.total++;
    if (ok) slot.passed++;
    else failures.push({ category, id, detail });
  };

  // ── Planner ──────────────────────────────────────────────────────────
  for (const c of PLANNER_CASES) {
    const p = planRequest(c.text);
    const problems: string[] = [];
    if (p.intent !== c.intent) problems.push(`intent=${p.intent} (want ${c.intent})`);
    if (c.writeTool !== undefined && p.writeTool !== c.writeTool) problems.push(`writeTool=${p.writeTool} (want ${c.writeTool})`);
    if (c.plan && p.plan !== c.plan) problems.push(`plan=${p.plan} (want ${c.plan})`);
    if (c.paymentType && p.slots.paymentType !== c.paymentType) problems.push(`paymentType=${p.slots.paymentType} (want ${c.paymentType})`);
    if (c.fiscalYear && p.slots.fiscalYear !== c.fiscalYear) problems.push(`fiscalYear=${p.slots.fiscalYear} (want ${c.fiscalYear})`);
    if (c.workOrderStatus && p.slots.workOrderStatus !== c.workOrderStatus) problems.push(`workOrderStatus=${p.slots.workOrderStatus} (want ${c.workOrderStatus})`);
    if (c.lines) {
      const got = p.slots.lines.map((l) => ({ q: l.quantity, p: l.unitPrice }));
      if (JSON.stringify(got) !== JSON.stringify(c.lines)) {
        problems.push(`lines=${JSON.stringify(got)} (want ${JSON.stringify(c.lines)})`);
      }
    }
    bump('planner', problems.length === 0, c.id, problems.join('; ') || 'ok');
  }

  // ── Router (only when a routing function is injected) ────────────────
  if (routeNamesForPhrase) {
    for (const c of ROUTER_CASES) {
      const names = routeNamesForPhrase(c.text);
      const ok = c.expectTool
        ? names.includes(c.expectTool)
        : names.some((n) => n.startsWith(c.expectPrefix ?? ''));
      bump(
        'router',
        ok,
        c.id,
        ok ? 'ok' : `advertised ${names.length} tools without ${c.expectTool ?? `prefix ${c.expectPrefix}`}`,
      );
    }
  }

  // ── Entity decision (pure thresholds; JEV promotion excluded) ───────
  for (const c of ENTITY_CASES) {
    const d = decideEntityStatus(toMatches(c.candidates));
    const problems: string[] = [];
    if (d.status !== c.expectedStatus) problems.push(`status=${d.status} (want ${c.expectedStatus})`);
    if (c.expectedWinnerId && d.winner?.id !== c.expectedWinnerId) problems.push(`winner=${d.winner?.id} (want ${c.expectedWinnerId})`);
    bump('entity', problems.length === 0, c.id, problems.join('; ') || 'ok');
  }

  // ── Claims guard ─────────────────────────────────────────────────────
  for (const c of CLAIMS_CASES) {
    const problems: string[] = [];
    if (c.business !== undefined && claimsBusinessAction(c.text) !== c.business) {
      problems.push(`business=${claimsBusinessAction(c.text)} (want ${c.business})`);
    }
    if (c.global !== undefined && claimsGlobalCompletion(c.text) !== c.global) {
      problems.push(`global=${claimsGlobalCompletion(c.text)} (want ${c.global})`);
    }
    bump('claims', problems.length === 0, c.id, problems.join('; ') || 'ok');
  }

  const total = Object.values(byCategory).reduce((s, v) => s + v.total, 0);
  const passed = Object.values(byCategory).reduce((s, v) => s + v.passed, 0);
  return {
    at: new Date().toISOString(),
    total,
    passed,
    accuracy: total ? passed / total : 1,
    byCategory,
    failures,
  };
}
