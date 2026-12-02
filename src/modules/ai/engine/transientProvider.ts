/**
 * Transient provider failure policy — one source shared by the engine retry,
 * provider failover and (mirrored verbatim) the Electron main process.
 * Auth / model / validation errors are NOT transient and fail fast.
 */
export function isTransientProviderStatus(status: number): boolean {
  return status === 429 || status === 503 || status === 529;
}

const TRANSIENT_TEXT_RE =
  /\b(429|503|529)\b|انتهت\s+مهلة|انتهت\s+المهلة|مهلة|timeout|timed\s*out|انتهت\s+حصة|انتهت\s+الحصة|overloaded|مهلة\s+الاتصال|مثقل|fetch\s+failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket\s+hang\s+up|network\s+error|Failed\s+to\s+fetch|temporarily\s+unavailable/i;

export function isTransientProviderError(message: string | null | undefined): boolean {
  if (!message) return false;
  return TRANSIENT_TEXT_RE.test(message);
}
