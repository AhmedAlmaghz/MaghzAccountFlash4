/**
 * Unified reporting contracts — every report page, printed document, and
 * file export (Excel / PDF / HTML / CSV) speaks this language.
 *
 * Bilingual/bidirectional design: callers pass already-translated strings
 * (titles, headers, labels); the core owns layout direction, number/date
 * formatting via the company's locale settings, and branding.
 */

/** How a cell value is interpreted for formatting. */
export type ReportCellFormat =
  | 'money'
  | 'number'
  | 'quantity'
  | 'date'
  | 'datetime'
  | 'percent'
  | 'text';

export type ReportAlign = 'start' | 'center' | 'end';

export interface ReportColumnDef {
  key: string;
  /** Already-translated header text. */
  header: string;
  /** Excel column width hint (characters). */
  width?: number;
  align?: ReportAlign;
  format?: ReportCellFormat;
  /** Override for the company's decimal places (money/number). */
  decimals?: number;
  /** ISO currency code override (money). Defaults to the company currency. */
  currency?: string;
  /** Full custom renderer (wins over `format`; receives the raw value + row). */
  render?: (value: unknown, row?: Record<string, unknown>) => string;
}

/** Company identity block printed on every branded document/export. */
export interface ReportBranding {
  companyName: string;
  taxNumber?: string;
  address?: string;
  phone?: string;
  email?: string;
  logoUrl?: string;
  currency: string;
}

export interface ReportMeta {
  /** Already-translated report title. */
  title: string;
  /** Already-translated subtitle (company line, filters summary…). */
  subtitle?: string;
  /** Already-translated period label (e.g. "من … إلى …"). */
  periodLabel?: string;
  /** 'rtl' for Arabic, 'ltr' for English. Defaults to 'rtl'. */
  direction?: 'rtl' | 'ltr';
  /** Accent color for headers/footers. Defaults to brand emerald. */
  accent?: string;
  /** Optional localized labels (callers pass already-translated strings). */
  labels?: ReportPrintLabels;
}

/** Printed-document labels; defaults match `direction`. */
export interface ReportPrintLabels {
  taxNumber?: string;
  noData?: string;
  generatedBy?: string;
}

/** Optional totals footer row, keyed by column key. */
export interface ReportTotals {
  /** Already-translated row label (rendered in the first column). */
  label: string;
  values: Record<string, number | string>;
}

/** Embedded raster image (e.g. a chart snapshot) rendered before the table. */
export interface ReportImage {
  /** PNG/JPEG data URL — the HTML renderer embeds it verbatim. */
  dataUrl: string;
  /** Optional caption under the image. */
  caption?: string;
}

export interface ReportSpec {
  columns: ReportColumnDef[];
  rows: object[];
  meta: ReportMeta;
  branding?: ReportBranding;
  /** File base name (without extension). */
  filename: string;
  totals?: ReportTotals;
  /** Landscape orientation for PDF. */
  landscape?: boolean;
  /**
   * Optional executive-summary bullets (KPIs / key findings) rendered
   * directly under the meta band — chat replies and dashboards use this to
   * print the findings with the numbers, not just the raw table.
   */
  summaryLines?: string[];
  /**
   * Optional chart images (PNG data URLs) rendered between the summary and
   * the table. Both universal PDF paths (Electron printToPDF, browser print
   * iframe) render the branded HTML, so images print/export everywhere.
   */
  images?: ReportImage[];
}
