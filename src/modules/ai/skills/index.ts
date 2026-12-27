import { getAllSkills, registerSkills } from './registry';
import { arabicBusinessWriterSkill } from './arabicBusinessWriter';
import { accountingExpertiseSkill } from './accountingExpertise';
import { reportSmartAssistantSkill } from './reportSmartAssistant';
import { businessAnalystSkill } from './businessAnalyst';
import { searchExpertiseSkill } from './searchExpertise';
import { crmAssistantSkill } from './crmAssistant';
import { inventoryUnitsSkill } from './inventoryUnits';
import { posAssistantSkill } from './posAssistant';
import { taxComplianceSkill } from './taxCompliance';
import { fixedAssetsSkill } from './fixedAssets';
import { regionalFluencySkill } from './regionalFluency';
import { themeDesignerSkill } from './themeDesigner';
import { analyticsViewsExpertSkill } from './analyticsViewsExpert';
import { reportVisualizationSkill } from './reportVisualization';
import { documentLifecycleWorkflowsSkill } from './documentLifecycleWorkflows';
import { batchWorkflowsSkill } from './batchWorkflows';

/**
 * All built-in skills. Import this module once (side effect) before the chat
 * engine composes the system prompt — the chat engine calls
 * `ensureSkillsRegistered()` in its constructor.
 */

let registered = false;

export function ensureSkillsRegistered(): void {
  // Mirror of ensureToolsRegistered: clearSkillRegistry() must not leave the
  // registry permanently empty behind a stale `registered` flag.
  if (registered && getAllSkills().length > 0) return;
  registerSkills([
    arabicBusinessWriterSkill,
    accountingExpertiseSkill,
    reportSmartAssistantSkill,
    businessAnalystSkill,
    searchExpertiseSkill,
    crmAssistantSkill,
    inventoryUnitsSkill,
    posAssistantSkill,
    taxComplianceSkill,
    fixedAssetsSkill,
    regionalFluencySkill,
    themeDesignerSkill,
    analyticsViewsExpertSkill,
    reportVisualizationSkill,
    documentLifecycleWorkflowsSkill,
    batchWorkflowsSkill,
  ]);
  registered = true;
}

export { selectActiveSkills, selectSkillsForStickyTurns, renderSkillsBlock, getSkill, getAllSkills, clearSkillRegistry } from './registry';
export type { Skill, SkillExample, SkillLoadingMode } from './types';
