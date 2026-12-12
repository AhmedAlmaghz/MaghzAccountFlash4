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
}

export function buildChatCompletionBody(opts: ChatCompletionBodyOptions): Record<string, unknown>;

export function ghostModelFamily(model: string | null | undefined): string | null;

export function transientStatusMessage(status: number): string | null;

export function extractModelIds(payload: unknown): string[];

export function resolveDefaultModel(opts: {
  model?: string | null;
  baseUrl?: string | null;
  presetDefaults?: Record<string, string>;
  globalDefault?: string;
}): string;
