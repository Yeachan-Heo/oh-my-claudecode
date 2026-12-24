export interface MetricRow {
  label: string;
  value: number;
}

export interface MetricChartShape {
  title: string;
  rows: MetricRow[];
}

export interface AgentMetricRecord {
  agent: string;
  updated_at: number;
  charts: MetricChartShape[];
}

export const REPORT_METRIC_TITLE_MAX: number;
export const REPORT_METRIC_LABEL_MAX: number;
export const REPORT_METRIC_ROWS_MAX: number;
export const REPORT_METRIC_CHARTS_MAX: number;
export const REPORT_METRIC_AGENT_TTL_MS: number;
export const REPORT_METRIC_MAIN_TTL_MS: number;
export const REPORT_METRIC_RETENTION_MS: number;

export function checkChart(input: unknown): MetricChartShape | null;
export function sanitizeChart(chart: MetricChartShape): MetricChartShape | null;
export function recordReportMetric(data: unknown, now?: number): Promise<boolean>;
export function readReportMetricCharts(omcRoot: string, sessionId: string): AgentMetricRecord[];
export function selectVisibleCharts(
  agents: AgentMetricRecord[],
  now: number,
  completedAtOf: (agent: string) => number | null | undefined,
): AgentMetricRecord[];
export function removeSessionReportMetrics(sessionDir: string): void;
export function pruneReportMetricFiles(sessionDir: string, now?: number, maxAgeMs?: number): number;
