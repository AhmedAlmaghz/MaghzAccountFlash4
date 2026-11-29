/**
 * Shared types for modern professional reports.
 * Every report page builds on this engine.
 */
export interface ReportRow {
  [key: string]: unknown;
}

export interface ReportColumnDef {
  key: string;
  header: string;
  width?: number;
  align?: 'start' | 'center' | 'end';
  format?: 'money' | 'number' | 'quantity' | 'date' | 'percent' | 'text';
  currency?: string;
  render?: (value: unknown, row?: ReportRow) => string;
}

export type ReportSection = 'finance' | 'inventory' | 'manufacturing' | 'hr' | 'sales' | 'crm' | 'legal';

export interface ReportCatalogEntry {
  id: string;
  titleKey: string;
  descriptionKey: string;
  icon: React.ComponentType<{ className?: string }>;
  section: ReportSection;
}
