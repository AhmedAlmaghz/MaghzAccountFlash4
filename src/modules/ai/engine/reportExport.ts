import type { ReportBranding, ReportColumnDef, ReportSpec } from '@/core/reports';
import type { ChatReportData } from '../types';

/**
 * reportExport — bridge from chat payloads to the universal ReportSpec the
 * app already prints/exports everywhere (Excel/PDF/HTML/print via
 * core/reports). Two sources:
 *  - structured tool results (ChatReportData from engine/reportData.ts)
 *  - assistant text replies that contain markdown pipe tables
 *
 * Per-REPLY by design: every builder scopes to ONE message's payload —
 * never the whole session — so "اطبع هذا التقرير" prints exactly the report
 * the user asked for. Pure except the best-effort SVG→PNG chart capture.
 */

function slugify(text: string): string {
  const s = text
    .replace(/[^\p{L}\p{N}_\s-]/gu, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return s || 'report';
}

function dateStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

export interface BuildSpecOptions {
  branding?: ReportBranding;
  /** PNG data URL snapshot of the rendered chart (best-effort). */
  chartPngDataUrl?: string | null;
  chartCaption?: string;
  /** Override title (e.g. the user's phrasing). */
  title?: string;
  periodLabel?: string;
}

/** ReportSpec from a structured chat report (tool result card). */
export function buildSpecFromChatReport(
  data: ChatReportData,
  opts: BuildSpecOptions = {},
): ReportSpec {
  const title = opts.title?.trim() || data.title;
  const columns: ReportColumnDef[] = data.columns.map((c) => ({
    key: c.key,
    header: c.label,
    format: (c.format as ReportColumnDef['format']) ?? 'text',
    width: 20,
  }));
  const totals = data.totals
    ? { label: data.totals.label, values: data.totals.values }
    : undefined;
  return {
    columns,
    rows: data.rows,
    meta: {
      title,
      direction: 'rtl',
      ...(opts.periodLabel ? { periodLabel: opts.periodLabel } : {}),
    },
    branding: opts.branding,
    filename: `chat-report-${slugify(title)}-${dateStamp()}`,
    totals,
    summaryLines: data.summary,
    images: opts.chartPngDataUrl
      ? [{ dataUrl: opts.chartPngDataUrl, caption: opts.chartCaption ?? data.chart?.title ?? title }]
      : undefined,
    landscape: columns.length > 6,
  };
}

// ─── Markdown-table extraction (assistant text replies) ─────────────────────

const splitCells = (line: string): string[] => {
  const parts = line.split('|').map((c) => c.trim());
  if (parts.length > 0 && parts[0] === '') parts.shift();
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
};

export interface ExtractedTable {
  headers: string[];
  rows: string[][];
}

/** All pipe-table blocks in the text (header + ≥1 data row each). */
export function extractMarkdownTables(text: string): ExtractedTable[] {
  const lines = (text ?? '').split('\n');
  const tables: ExtractedTable[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trimStart().startsWith('|')) {
      i++;
      continue;
    }
    const block: string[] = [];
    while (i < lines.length && lines[i].trimStart().startsWith('|')) {
      block.push(lines[i]);
      i++;
    }
    const dataLines = block.filter((l) => !/^\|[\s\-:|]+\|$/.test(l.trim()));
    if (dataLines.length < 2) continue;
    const headers = splitCells(dataLines[0]);
    if (headers.length === 0) continue;
    const rows = dataLines.slice(1).map((l) => {
      const cells = splitCells(l);
      while (cells.length < headers.length) cells.push('');
      return cells.slice(0, headers.length);
    });
    tables.push({ headers, rows });
  }
  return tables;
}

/** True when an assistant reply carries a printable table. */
export function hasReportTable(text: string | null | undefined): boolean {
  return !!text && extractMarkdownTables(text).length > 0;
}

function cleanInline(s: string): string {
  return s
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim();
}

/**
 * ReportSpec from an assistant text reply — uses the LARGEST table in that
 * single reply (the report the user asked for), title from its first
 * heading/line. Returns null when the reply has no table.
 */
export function buildSpecFromAssistantText(
  text: string,
  opts: BuildSpecOptions = {},
): ReportSpec | null {
  const tables = extractMarkdownTables(text);
  if (tables.length === 0) return null;
  const table = [...tables].sort((a, b) => b.rows.length - a.rows.length)[0];

  const firstLine = (text ?? '')
    .split('\n')
    .map(cleanInline)
    .find((l) => l.length >= 3 && !l.startsWith('|'));
  const title = opts.title?.trim() || firstLine || 'تقرير الدردشة';

  const columns: ReportColumnDef[] = table.headers.map((h, idx) => ({
    key: `c${idx}`,
    header: cleanInline(h) || `عمود ${idx + 1}`,
    format: 'text',
    width: 20,
  }));
  const rows = table.rows.map((cells) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((c, idx) => {
      obj[c.key] = cells[idx] ?? '';
    });
    return obj;
  });

  // KPI-ish lines: short bullet lines before the table read as summary.
  const summaryLines = (text ?? '')
    .split('\n')
    .filter((l) => /^\s*[-•*]\s+/.test(l))
    .map((l) => cleanInline(l.replace(/^\s*[-•*]\s+/, '')))
    .filter((l) => l.length > 0 && l.length <= 160)
    .slice(0, 6);

  return {
    columns,
    rows,
    meta: {
      title,
      direction: 'rtl',
      ...(opts.periodLabel ? { periodLabel: opts.periodLabel } : {}),
    },
    branding: opts.branding,
    filename: `chat-report-${slugify(title)}-${dateStamp()}`,
    summaryLines: summaryLines.length > 0 ? summaryLines : undefined,
    landscape: columns.length > 6,
  };
}

// ─── Chart snapshot (best-effort SVG → PNG) ─────────────────────────────────

/**
 * Rasterize an inline SVG element (Recharts renders SVG) to a PNG data URL
 * so the chart travels inside printed/PDF reports. Best-effort: any failure
 * (no DOM, tainted canvas, exotic SVG) returns null and the export proceeds
 * table-only instead of failing.
 */
export async function svgElementToPngDataUrl(svg: SVGSVGElement | null): Promise<string | null> {
  try {
    if (!svg || typeof document === 'undefined') return null;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const width = Number(svg.getAttribute('width')) || svg.clientWidth || 640;
    const height = Number(svg.getAttribute('height')) || svg.clientHeight || 300;
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    // Standalone SVG-as-image cannot inherit page fonts — pin the app font
    // stack so Arabic axis labels render with a proper Arabic fallback.
    clone.setAttribute('style', "font-family:'IBM Plex Sans Arabic','Cairo','Segoe UI',Tahoma,sans-serif");
    // Light background so dark-theme charts stay legible on paper.
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', '0');
    bg.setAttribute('width', String(width));
    bg.setAttribute('height', String(height));
    bg.setAttribute('fill', '#ffffff');
    clone.insertBefore(bg, clone.firstChild);
    const serialized = new XMLSerializer().serializeToString(clone);
    const svgBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('svg-load-failed'));
        img.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return canvas.toDataURL('image/png');
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

/** Find the first rendered SVG inside a chart container (non-null in DOM only). */
export function findChartSvg(container: HTMLElement | null): SVGSVGElement | null {
  return (container?.querySelector('svg') as SVGSVGElement | null) ?? null;
}
