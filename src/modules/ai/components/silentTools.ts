/**
 * Silent internal steps (2026-12-26 directive) — pure discovery/resolution
 * machinery the user never asked to watch (entity resolution, unified
 * search, tool discovery, document classification, company lookups, view
 * discovery). MessageBubble renders NOTHING for these tool calls unless
 * they errored or carry a report/batch the user must see; read-tool RESULT
 * cards fold by default in ToolCallCard. Kept in its own module so
 * react-refresh stays happy with component files exporting only components.
 */
const SILENT_SEARCH_TOOLS = new Set([
  'ai.resolve_entities',
  'jev.search_all',
  'app.find_tools',
  'ai.classify_document',
  'analytics.list_views',
  'analytics.describe_view',
  'core.get_company_info',
]);

export function isSilentSearchTool(toolName: string): boolean {
  return SILENT_SEARCH_TOOLS.has(toolName) || toolName.startsWith('search.');
}
