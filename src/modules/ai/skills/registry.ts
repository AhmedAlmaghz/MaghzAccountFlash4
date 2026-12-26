import type { Skill } from './types';
import type { ToolDefinition } from '../types';
import { normalizeArabic } from '@/core/utils/normalizeArabic';

/**
 * Skill Registry — central catalogue of all available skills.
 *
 * Mirrors the design of the tool registry (see `tools/registry.ts`):
 *  - Register once at app startup
 *  - Query at chat time to filter relevant skills
 */

const skills = new Map<string, Skill>();

export function registerSkill(def: Skill): void {
  if (skills.has(def.id)) {
    // Idempotent re-registration: skip silently (dev hot-reload safe).
    return;
  }
  skills.set(def.id, def);
}

export function registerSkills(defs: Skill[]): void {
  for (const def of defs) registerSkill(def);
}

export function getSkill(id: string): Skill | undefined {
  return skills.get(id);
}

export function getAllSkills(): Skill[] {
  return [...skills.values()];
}

/** Skills with loadingMode === 'always' — applied to every chat. */
export function getAlwaysOnSkills(): Skill[] {
  return getAllSkills().filter((s) => s.loadingMode === 'always');
}

/**
 * Filter trigger-based skills against a user message.
 *
 * Matches case-insensitively on any keyword in `triggers[]`.
 * Excludes skills whose `appliesWithTools` returns false for the current
 * tool visibility.
 */
export function getTriggeredSkills(
  userMessage: string,
  visibleTools: ToolDefinition[]
): Skill[] {
  // Arabic-fold + lowercase: triggers written "شركة"/"الأمان" match user
  // "شركه"/"الامان"; no toLowerCase-only matching that misses Arabic variants.
  const msg = normalizeArabic(userMessage.toLowerCase());
  // Phase-4: short triggers (≤3 normalized chars — 'sa','ae','pos','كم')
  // match as WHOLE TOKENS only. Substring matching fired the tax skill on
  // the English word "sales" (contains 'sa') and similar noise.
  const tokens = new Set(msg.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const triggerMatches = (raw: string): boolean => {
    const t = normalizeArabic(raw.toLowerCase());
    if (!t) return false;
    return t.length <= 3 ? tokens.has(t) : msg.includes(t);
  };
  return getAllSkills()
    .filter((s) => s.loadingMode === 'trigger')
    .filter((s) => (s.triggers || []).some(triggerMatches))
    .filter((s) => (s.appliesWithTools ? s.appliesWithTools(visibleTools) : true));
}

/**
 * Compose the final skills block to inject into the system prompt.
 *
 * Order:
 *  1. always-on skills (sorted by priority desc)
 *  2. matched trigger skills (sorted by priority desc)
 *  3. explicitly-enabled manual skills (passed as `manualIds`)
 *
 * De-duplicates by id.
 */
/**
 * Phase-4 skills budget: rendered skills block is capped so a trigger pile-up
 * cannot blow the system-prompt ceiling (worst case was ~15–25K extra tokens
 * per request). Priority order wins; skills beyond the budget are dropped
 * whole (never truncated mid-skill). ~20K chars ≈ 5–6K tokens.
 * 2026-12-26: raised to 24K — the report-visualization skill (priority 85)
 * must survive alongside report-smart-assistant on report turns; dropping
 * it silently removed chart/export behavior from exactly those turns.
 */
export const SKILLS_BUDGET_CHARS = 24000;

function renderedSkillChars(s: Skill): number {
  const examplesChars = (s.examples ?? []).reduce((n, ex) => n + ex.user.length + ex.assistant.length + 24, 0);
  return s.content.length + examplesChars + 160; // header/description/separators estimate
}

export function selectActiveSkills(opts: {
  userMessage: string;
  visibleTools: ToolDefinition[];
  manualIds?: string[];
  budgetChars?: number;
}): Skill[] {
  const { userMessage, visibleTools, manualIds = [], budgetChars = SKILLS_BUDGET_CHARS } = opts;
  const map = new Map<string, Skill>();

  for (const s of getAlwaysOnSkills()) {
    if (!s.appliesWithTools || s.appliesWithTools(visibleTools)) {
      map.set(s.id, s);
    }
  }

  for (const s of getTriggeredSkills(userMessage, visibleTools)) {
    map.set(s.id, s);
  }

  for (const id of manualIds) {
    const s = getSkill(id);
    if (s) map.set(id, s);
  }

  const sorted = [...map.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  if (!(budgetChars > 0)) return sorted;
  let used = 0;
  return sorted.filter((s) => {
    const cost = renderedSkillChars(s);
    if (used + cost > budgetChars) return false;
    used += cost;
    return true;
  });
}

/** Render a list of skills as a Markdown block ready for the system prompt. */
export function renderSkillsBlock(skills: Skill[]): string {
  if (skills.length === 0) return '';
  const blocks = skills.map((s, i) => {
    const header = `### مهارة ${i + 1}: ${s.nameAr}\n*${s.descriptionAr}*`;
    const examples = s.examples && s.examples.length > 0
      ? '\n\n**أمثلة:**\n' + s.examples
          .map((ex) => `> **مستخدم:** ${ex.user}\n> **مساعد:** ${ex.assistant}`)
          .join('\n\n')
      : '';
    return `${header}\n\n${s.content}${examples}`;
  });
  return `\n\n---\n\n## مهارات متخصصة (Skills)\n\n${blocks.join('\n\n---\n\n')}\n`;
}

/** Test helper — clears the registry between test runs. */
export function clearSkillRegistry(): void {
  skills.clear();
}

/**
 * Sticky-turn skill selection (Phase-6 extraction from chatEngine):
 * recent user texts (newest-first, as collected from history) plus the
 * current text keep domain skills alive across "استمر / تابع" follow-ups.
 */
export function selectSkillsForStickyTurns(
  recentUserTextsNewestFirst: string[],
  currentText: string,
  visibleTools: ToolDefinition[],
): Skill[] {
  const combined = [...recentUserTextsNewestFirst].reverse().concat(currentText).join(' ');
  return selectActiveSkills({ userMessage: combined, visibleTools });
}
