/**
 * Types for providerPolicy.js — the plain-JS shared transport policy core
 * (single source for Electron main + renderer). Node ignores this file;
 * TypeScript resolves it for `import ... from '<path>/providerPolicy.js'`.
 * Lives in api/_lib/ with the implementation so the Electron packager
 * (package.json build.files) ships it into the asar.
 */

export const REQUEST_TIMEOUT_MS: number;
export const STREAM_TIMEOUT_MS: number;
export const TEST_TIMEOUT_MS: number;
export const AI_RATE_LIMIT_DEFAULT_HOUR: number;
export const MAX_TOOLS_PER_CALL: number;
export const MAX_TOKEN_BUDGET: number;
export const MAX_MESSAGES_PER_CALL: number;
export const TRANSIENT_TEXT_RE: RegExp;

export function isTransientProviderError(message: string | null | undefined): boolean;
export function isTransientProviderStatus(status: number): boolean;
export function providerCallCap(rawValue: string | number | null | undefined, fallback?: number): number;

export interface TripConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  label: string;
}

export interface FailoverPlan {
  primary: TripConfig;
  fallback: TripConfig;
}

export function buildFailoverPlan(
  primary: TripConfig | null,
  fallback: { baseUrl?: string; model?: string; apiKey?: string } | null,
): FailoverPlan | null;

export function isReasoningModel(model: string | null | undefined): boolean;

export interface ChatCompletionBodyOptions {
  model: string;
  messages: unknown[];
  tools?: unknown[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  stream?: boolean;
  supportsStreamOptions?: boolean;
  /** Endpoint used to resolve the prompt-caching dialect (Phase-1). */
  baseUrl?: string;
  /** false disables caching fields; a mode string forces one; true/auto resolves by endpoint. */
  promptCache?: boolean | 'anthropic-control' | 'openai-key';
  /** Explicit OpenAI cache-routing key; derived from the static prefix when omitted. */
  promptCacheKey?: string;
}

/** Boundary between the stable system-prompt prefix and its dynamic tail. */
export const PROMPT_CACHE_BOUNDARY: string;
/** Minimum system-prefix size worth an explicit cache breakpoint. */
export const PROMPT_CACHE_MIN_CHARS: number;

/**
 * Explicit prompt-caching dialect for an endpoint, or null for the plain
 * body. Known hosts only — custom gateways never receive cache fields.
 */
export function resolvePromptCacheMode(opts?: {
  baseUrl?: string;
  promptCache?: boolean | 'anthropic-control' | 'openai-key';
}): 'anthropic-control' | 'openai-key' | null;

export function buildChatCompletionBody(opts: ChatCompletionBodyOptions): Record<string, unknown>;

/**
 * The shared request-payload gate (Phase-0): tools ≤128, temperature ∈
 * [0,2], maxTokens ∈ [1,10240], 1..100 messages. Returns an Arabic error
 * string, or null when acceptable. Called by BOTH transports so the desktop
 * and browser surfaces can never ship different limits again.
 */
export function validateCallPayload(payload: {
  messages: unknown;
  tools?: unknown;
  temperature?: number | null;
  maxTokens?: number | null;
}): string | null;

export function transientStatusMessage(status: number): string | null;

export const SAME_HOST_RETRY_DELAY_MS: number;
export const SAME_HOST_RETRY_MAX_DELAY_MS: number;
export const SAME_HOST_RETRY_FAST_FAIL_MS: number;
export function parseRetryAfterMs(value: string | null | undefined, nowMs?: number): number | null;
export function sameHostRetryDelayMs(opts?: { elapsedMs?: number; retryAfterMs?: number | null }): number | null;
export function isTransientProviderFailure(result: { status?: unknown; error?: unknown } | null | undefined): boolean;

export function extractModelIds(payload: unknown): string[];

export function resolveDefaultModel(opts: {
  model?: string | null;
  baseUrl?: string | null;
  presetDefaults?: Record<string, string>;
  globalDefault?: string;
}): string;
