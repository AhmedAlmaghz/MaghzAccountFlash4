import { memo, useMemo } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { getChartColors, getChartTheme } from '@/core/ui/components/patterns/chartTheme';
import type { ChatReportData } from '../types';

/**
 * ChatChart — Recharts renderer for a ChatReportData payload. Kept in its
 * own module so ChatPanel can lazy-load it (recharts is heavy; the chat
 * widget must not pay for it until a report actually appears).
 *
 * Data hygiene mirrors the spec heuristics in engine/reportData.ts:
 * non-temporal categories are capped to the top 15 by the first series so a
 * 200-row table never becomes an unreadable axis.
 */

const MAX_CHART_POINTS = 15;

function compactTick(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v ?? '');
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n * 100) / 100);
}

export const ChatChart = memo(function ChatChart({ data }: { data: ChatReportData }) {
  const chart = data.chart;
  const colors = useMemo(() => getChartColors(), []);
  const theme = useMemo(() => getChartTheme(), []);

  const chartRows = useMemo(() => {
    if (!chart) return data.rows;
    const temporalTypes = chart.type === 'line' || chart.type === 'area';
    if (temporalTypes || data.rows.length <= MAX_CHART_POINTS) return data.rows;
    const first = chart.series[0]?.key;
    if (!first) return data.rows.slice(0, MAX_CHART_POINTS);
    return [...data.rows]
      .sort((a, b) => Number(b[first] ?? 0) - Number(a[first] ?? 0))
      .slice(0, MAX_CHART_POINTS);
  }, [chart, data.rows]);

  if (!chart || chart.series.length === 0) return null;

  const tooltipStyle = {
    borderRadius: '12px',
    border: `1px solid ${theme.grid}`,
    background: '#ffffff',
    color: '#18181b',
    fontSize: '12px',
  } as const;

  const axisTick = { fontSize: 11, fill: theme.text } as const;

  return (
    <div dir="ltr" className="w-full" style={{ height: 260 }}>
      <ResponsiveContainer width="100%" height="100%">
        {chart.type === 'pie' ? (
          <PieChart>
            <Tooltip contentStyle={tooltipStyle} formatter={(v: unknown) => [compactTick(v), chart.series[0]?.label ?? '']} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Pie
              data={chartRows}
              dataKey={chart.series[0].key}
              nameKey={chart.categoryKey}
              outerRadius={88}
              innerRadius={34}
              paddingAngle={2}
            >
              {chartRows.map((_, i) => (
                <Cell key={i} fill={colors[i % colors.length]} />
              ))}
            </Pie>
          </PieChart>
        ) : chart.type === 'line' ? (
          <LineChart data={chartRows} margin={{ top: 8, right: 12, bottom: 0, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={theme.grid} />
            <XAxis dataKey={chart.categoryKey} tick={axisTick} interval="preserveStartEnd" />
            <YAxis tick={axisTick} tickFormatter={compactTick} width={52} />
            <Tooltip contentStyle={tooltipStyle} formatter={(v: unknown, name: string | number | undefined) => [compactTick(v), String(name ?? '')]} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            {chart.series.map((s, i) => (
              <Line
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.label}
                stroke={colors[i % colors.length]}
                strokeWidth={2}
                dot={{ r: 3 }}
              />
            ))}
          </LineChart>
        ) : chart.type === 'area' ? (
          <AreaChart data={chartRows} margin={{ top: 8, right: 12, bottom: 0, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={theme.grid} />
            <XAxis dataKey={chart.categoryKey} tick={axisTick} interval="preserveStartEnd" />
            <YAxis tick={axisTick} tickFormatter={compactTick} width={52} />
            <Tooltip contentStyle={tooltipStyle} formatter={(v: unknown, name: string | number | undefined) => [compactTick(v), String(name ?? '')]} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            {chart.series.map((s, i) => (
              <Area
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.label}
                stroke={colors[i % colors.length]}
                fill={colors[i % colors.length]}
                fillOpacity={0.25}
                strokeWidth={2}
              />
            ))}
          </AreaChart>
        ) : (
          <BarChart data={chartRows} margin={{ top: 8, right: 12, bottom: 0, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={theme.grid} />
            <XAxis dataKey={chart.categoryKey} tick={axisTick} interval={0} angle={chartRows.length > 6 ? -28 : 0} textAnchor={chartRows.length > 6 ? 'end' : 'middle'} height={chartRows.length > 6 ? 52 : 30} />
            <YAxis tick={axisTick} tickFormatter={compactTick} width={52} />
            <Tooltip contentStyle={tooltipStyle} formatter={(v: unknown, name: string | number | undefined) => [compactTick(v), String(name ?? '')]} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            {chart.series.map((s, i) => (
              <Bar key={s.key} dataKey={s.key} name={s.label} fill={colors[i % colors.length]} radius={[6, 6, 0, 0]} />
            ))}
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
});
