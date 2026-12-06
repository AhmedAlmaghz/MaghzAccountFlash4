/**
 * liveContext — live financial context for the system prompt (Phase-5
 * extraction from chatEngine). VAT rate + display flags from the shared
 * tax config, tax country + session token budget from settings. Cached
 * per company for LIVE_CONTEXT_TTL_MS (the prompt rebuilds every send;
 * one settings round-trip per minute is plenty fresh).
 *
 * vatUnset ⇒ the rate is UNKNOWN, not zero: the field is omitted so the
 * prompt tells the model to ASK instead of booking VAT on a guess (the
 * write layer books 0 in that case).
 */
import type { LiveCompanyContext } from './systemPrompt';
import { getInvoiceTaxConfig } from '../tools/writeTools/shared';

export const LIVE_CONTEXT_TTL_MS = 60_000;

const cacheByCompany = new Map<string, { at: number; data: LiveCompanyContext }>();

/** Drop cached context (session reset / company switch). No arg = all. */
export function clearLiveContextCache(companyId?: string): void {
  if (companyId) cacheByCompany.delete(companyId);
  else cacheByCompany.clear();
}

/** Synchronous peek at a still-fresh cached context (restore paths). */
export function peekLiveContext(companyId: string): LiveCompanyContext | undefined {
  const hit = cacheByCompany.get(companyId);
  return hit && Date.now() - hit.at < LIVE_CONTEXT_TTL_MS ? hit.data : undefined;
}

export async function fetchLiveContext(companyId: string): Promise<LiveCompanyContext> {
  if (!companyId) return {};
  const now = Date.now();
  const hit = cacheByCompany.get(companyId);
  if (hit && now - hit.at < LIVE_CONTEXT_TTL_MS) {
    return hit.data;
  }
  try {
    const tax = await getInvoiceTaxConfig(companyId);
    let countryCode: string | undefined;
    let tokenBudget: number | undefined;
    try {
      const { getDbAdapter } = await import('@/core/database/adapters');
      const adapter = await getDbAdapter();
      const ccRes = await adapter.query<{ key: string; value: string }>(
        `SELECT key, value FROM settings WHERE company_id = $1 AND key IN ('tax.country_code', 'ai.token_budget_per_session')`,
        [companyId],
      );
      if (ccRes.success && ccRes.rows) {
        for (const row of ccRes.rows) {
          if (row.key === 'tax.country_code') {
            const raw = row.value ? String(row.value).trim().toUpperCase() : '';
            if (raw) countryCode = raw;
          } else if (row.key === 'ai.token_budget_per_session') {
            const n = Number(row.value);
            if (Number.isFinite(n) && n > 0) tokenBudget = Math.floor(n);
          }
        }
      }
    } catch {
      /* ignore — the prompt handles an unset country by asking the user;
         an unreadable budget means unlimited */
    }
    const data: LiveCompanyContext = {
      // vatUnset ⇒ settings unreadable: the rate is UNKNOWN, not zero —
      // omit it so the prompt tells the model to ASK the user instead of
      // booking VAT on a guess (the write layer books 0 in that case).
      ...(tax.vatRate > 0 && !tax.vatUnset ? { vatRate: tax.vatRate } : {}),
      vatOnInvoices: tax.showVat,
      ...(countryCode ? { countryCode } : {}),
      ...(tokenBudget ? { tokenBudget } : {}),
    };
  cacheByCompany.set(companyId, { at: now, data });
    return data;
  } catch {
    return {};
  }
}
