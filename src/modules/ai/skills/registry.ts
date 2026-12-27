import type { Skill } from './types';
import type { ToolDefinition } from '../types';
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { foldSearchText } from '../engine/entityMatching';

/**
 * Skill Registry — central catalogue of skills.
 * Prompt contents are English canonical reference; triggers are multilingual
 * (Arabic + English + French + Spanish + common dialect forms) and matched on
 * diacritic/orthography-folded text with word boundaries for Latin keywords.
 */

const skills = new Map<string, Skill>();

export function registerSkill(def: Skill): void {
  if (skills.has(def.id)) return; // dev hot-reload idempotent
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

export function getAlwaysOnSkills(): Skill[] {
  return getAllSkills().filter((s) => s.loadingMode === 'always');
}

/** True when a trigger is pure ASCII Latin (use whole-word + simple plural matching). */
function isAsciiLatinToken(s: string): boolean {
  return /^[a-z0-9]+$/.test(s);
}

export function skillTriggerMatches(userMessage: string, rawTrigger: string): boolean {
  const msg = foldSearchText(userMessage);
  if (!msg) return false;
  const rawNorm = foldSearchText(rawTrigger);
  const t = rawNorm || normalizeArabic(rawTrigger.toLowerCase());
  if (!t) return false;

  if (isAsciiLatinToken(t)) {
    // Whole Latin word match (+ simple plural) so 'view' never fires on 'review'
    // and 'sa' never fires on 'sales'. Also accept accented-folded multiword below.
    const tokens = msg.split(/\s+/).filter(Boolean);
    return tokens.some((tok) => tok === t || tok === `${t}s` || (t.length >= 4 && tok === `${t}es`));
  }
  if (/^[a-z0-9 ]+$/.test(t) && t.includes(' ')) {
    return ` ${msg} `.includes(` ${t} `) || msg.includes(t);
  }
  // Short tokens (≤3 chars, e.g. 'pos', 'كم', 'sa') match whole tokens only.
  if (t.length <= 3) {
    const tokens = new Set(msg.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    return tokens.has(t);
  }
  return msg.includes(t);
}

/**
 * Filter trigger-based skills against a user message.
 * Normalizes Arabic variants AND Latin accents (French/Spanish triggers written
 * with or without accents both fire).
 */
export function getTriggeredSkills(
  userMessage: string,
  visibleTools: ToolDefinition[]
): Skill[] {
  return getAllSkills()
    .filter((s) => s.loadingMode === 'trigger')
    .filter((s) => (s.triggers || []).some((tr) => skillTriggerMatches(userMessage, tr)))
    .filter((s) => (s.appliesWithTools ? s.appliesWithTools(visibleTools) : true));
}

/**
 * Skills budget: rendered skills block is capped so trigger pile-ups cannot
 * blow the system prompt. Priority order wins; dropped whole, never mid-skill.
 */
export const SKILLS_BUDGET_CHARS = 24_000;

function renderedSkillChars(s: Skill): number {
  const examplesChars = (s.examples ?? []).reduce((n, ex) => n + ex.user.length + ex.assistant.length + 24, 0);
  return s.content.length + examplesChars + 160;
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

/** Render active skills with English canonical headers (Arabic fallback for custom skills). */
export function renderSkillsBlock(skills: Skill[]): string {
  if (skills.length === 0) return '';
  const blocks = skills.map((s, i) => {
    const title = s.nameEn || s.nameAr || s.id;
    const desc = s.descriptionEn || s.descriptionAr;
    const header = `### Skill ${i + 1}: ${title}\n*${desc}*`;
    const examples = s.examples && s.examples.length > 0
      ? '\n\n**Example final response (user language matched):**\n' + s.examples
          .map((ex) => `> User: ${ex.user}\n> Assistant (final text after real tool execution): ${ex.assistant}`)
          .join('\n\n')
      : '';
    return `${header}\n\n${s.content}${examples}`;
  });
  return `\n\n## Active Domain Skills (canonical reference)\n\n${blocks.join('\n\n---\n\n')}\n`;
}

/** Test helper — clears the registry between test runs. */
export function clearSkillRegistry(): void {
  skills.clear();
}

/**
 * True when a message is a short continuation/acknowledgement with no new
 * domain topic ("استمر", "تابع", "نعم", "continue", "oui", "sí", "ok").
 */
export function isShortFollowUp(text: string): boolean {
  const t = foldSearchText(text ?? '').trim();
  if (!t) return true;
  if (t.length <= 14 && /^(?:نعم|لا|تمام|طيب|موافق|حاضر|اوكي|أكمل|اكمل|أكملها|تابع|استمر|واصل|yes|ok|okay|sure|go\s*ahead|continue|go\s*on|keep\s*going|oui|sí|si|continuer|continuez|sigue|adelante|d'accord|تم)$/i.test(t)) return true;
  return false;
}

/**
 * Sticky-turn skill selection:
 * - Always evaluate the CURRENT message on its own first (no stale domain
 *   skills carried from three turns ago).
 * - ONLY when the current message is a short continuation/acknowledgement,
 *   carry trigger skills from the immediately preceding user message so a
 *   workflow like "أهلِّل العميل" → "تابع" keeps its CRM skill.
 */
export function selectSkillsForStickyTurns(
  recentUserTextsNewestFirst: string[],
  currentText: string,
  visibleTools: ToolDefinition[],
): Skill[] {
  const currentActive = selectActiveSkills({ userMessage: currentText, visibleTools });
  if (!isShortFollowUp(currentText)) return currentActive;

  const prevText = recentUserTextsNewestFirst[0];
  if (!prevText) return currentActive;
  const prevActive = selectSkillsForStickyTurns(
    recentUserTextsNewestFirst.slice(1),
    prevText,
    visibleTools,
  ).filter((s) => s.loadingMode === 'trigger');

  const map = new Map<string, Skill>();
  for (const s of currentActive) map.set(s.id, s);
  for (const s of prevActive) if (!map.has(s.id)) map.set(s.id, s);
  const merged = [...map.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  // Re-apply the skills budget after merging carried trigger skills.
  let used = 0;
  return merged.filter((s) => {
    const cost = renderedSkillChars(s);
    if (used + cost > SKILLS_BUDGET_CHARS) return false;
    used += cost;
    return true;
  });
}
