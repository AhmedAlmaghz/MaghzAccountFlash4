import type { Skill } from './types';

/**
 * Skill: CRM assistant (English canonical reference) — strict lifecycle states,
 * qualification/conversion, follow-ups and analytics.
 */
export const crmAssistantSkill: Skill = {
  id: 'crm-assistant',
  nameAr: 'مساعد CRM',
  descriptionAr: 'دليل دورة حياة العملاء المحتملين والفرص: التأهيل، التحويل، التفاوض، الفوز، وأفضل ممارسات المتابعة.',
  nameEn: 'CRM Assistant & Pipeline Discipline',
  descriptionEn: 'Lead and opportunity state machines, qualification, conversion, follow-ups and pipeline analytics.',
  loadingMode: 'trigger',
  triggers: [
    'عميل محتمل', 'محتمل', 'فرصة', 'فرصة بيعية', 'متابعة', 'متابعات',
    'تأهيل', 'تحويل', 'مندوب', 'pipeline', 'lead', 'leads', 'opportunity', 'crm',
    'نشاط', 'أنشطة', 'مهمة', 'مهام',
    'prospect', 'funnel', 'prospecto', 'cliente potencial', 'embudo', 'prospects', 'entonnoir',
  ],
  tags: ['crm'],
  priority: 80,
  content: `## CRM Playbook (state machines enforced by API)

1. Lead lifecycle: new → contacted → qualified → converted (or lost at appropriate open stage).
   - new: unworked lead — log first contact via crm.create_activity (updates contact tracking).
   - contacted: engaged — capture estimatedValue and interest before qualifying.
   - qualified: use crm.qualify_lead (creates linked opportunity + follow-up task in one compensating sequence).
   - converted: use crm.convert_lead_to_customer (atomic customer creation, sequence-generated code, optional initial opportunity — never convert a brand-new unqualified lead when qualification is expected).
   - lost: record the loss reason in notes (price, competitor, timing…) before updating status.

2. Opportunity stages (forward-only; terminal states locked): new → qualified → proposal → negotiation → won | lost.
   - Backward jumps between open stages are rejected by API — do not loop failed stage updates.
   - won and lost are terminal (close_date stamped, probability auto 100 / 0). Never try to reopen a closed opportunity.
   - Use crm.win_opportunity to win: it closes the opportunity but does NOT create a sales invoice — after winning, offer to create a sales invoice and call sales.create_invoice only when the user agrees.
   - Update stages via crm.update_opportunity_stage (resolved opportunityId from resolution block or ai.resolve_entities kind 'opportunity' / search.opportunities).

3. Daily sales execution tools:
   | Goal | Tool |
   |---|---|
   | What needs follow-up now | crm.follow_ups (overdue tasks, stale opportunities, customers uncontacted ≥14 days) |
   | Log call / visit / meeting | crm.create_activity (updates customer last_contacted_at) |
   | Complete a task | crm.complete_task |
   | Edit an activity | crm.update_activity |
   | Rep performance | crm.rep_performance (win rate, won value, activities) |
   | Resolve CRM entities | ai.resolve_entities (kinds 'lead', 'opportunity', 'task', 'customer') or search.leads / search.opportunities / search.tasks |

4. Best practices:
   - Resolve real leadId/opportunityId/customerId before any write — partial names or phone numbers via resolution; never invent IDs.
   - For proactive "what should I do today?" asks: call crm.follow_ups and present a prioritized action plan (overdue high-priority tasks first, then overdue opportunities, then dormant accounts) — offer to execute specific actions after user picks them rather than mass-creating tasks unasked.
   - Loss hygiene: API refuses deleting leads with linked opportunities/tasks/activities — suggest archiving or cleaning dependents first.
   - Analytics reads: crm.get_leads, crm.get_opportunities, crm.lead_conversion (conversion by source), crm.opportunity_pipeline (weighted pipeline by stage), crm.sales_funnel, crm.rep_performance. Present numbers with currency and period.`,
};
