import chalk from 'chalk';
import {
  generateSessionFrictionReportWithMatchCount,
  type SessionFrictionHygiene,
  type SessionFrictionReport,
  type SessionFrictionSession,
} from '../../features/session-friction-report/index.js';

export interface SessionFrictionReportCommandOptions {
  limit?: number;
  session?: string;
  since?: string;
  project?: string;
  json?: boolean;
  hygiene?: boolean;
  workingDirectory?: string;
}

interface LoggerLike {
  log: (message?: unknown) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatTimestamp(timestamp?: string): string {
  if (!timestamp) return 'unknown time';
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toISOString();
}

function percent(value: number | null): string {
  return value === null ? 'n/a' : `${Math.round(value * 100)}%`;
}

function formatHygiene(hygiene: SessionFrictionHygiene): string[] {
  const lines = [
    `   Hygiene: hook events ${percent(hygiene.hookEventDensity)} (${hygiene.hookRecords} of ${hygiene.records}), `
      + `hook text ${percent(hygiene.hookCharDensity)} of transcript bytes, `
      + `immaterial results ${percent(hygiene.immaterialDensity)}, `
      + `tool uses with a result ${percent(hygiene.attributionCoverage)} (${hygiene.toolUsesWithResult} of ${hygiene.toolUses})`,
  ];
  if (hygiene.repeatedActionLabels.length > 0) {
    lines.push(`   Repeated actions: ${hygiene.repeatedActionLabels.map(({ label, count }) => `${label} x${count}`).join('; ')}`);
  }
  return lines;
}

function topSignal(session: SessionFrictionSession): string {
  const signal = session.signals.find((candidate) => candidate.severity !== 'info') ?? session.signals[0];
  return signal ? `${signal.code}: ${signal.message}` : 'no-obvious-friction';
}

export function formatSessionFrictionReport(report: SessionFrictionReport, matchingSessions = report.sessions.length): string {
  const lines: string[] = [
    chalk.blue('Local session friction report'),
    chalk.gray(`Scope: ${report.scope.mode}${report.scope.since ? ` since ${report.scope.since}` : ''}`),
    chalk.gray(report.privacy.summary),
    '',
    `Showing ${report.sessions.length} of ${matchingSessions} matching sessions`,
    'Totals cover only the displayed sessions.',
    `Transcript volume: ${formatBytes(report.totals.transcriptBytes)} across ${report.totals.transcriptLines} local JSON/JSONL entries`,
    `Tool/error signals: ${report.totals.toolCalls} tool events, ${report.totals.errorResults} error/failure markers`,
    `Warnings: ${report.totals.warningSignals}, Critical: ${report.totals.criticalSignals}`,
  ];

  if (report.sessions.length === 0) {
    lines.push('', chalk.yellow('No local session artifacts found for this scope.'));
    return lines.join('\n');
  }

  lines.push('', chalk.bold('Highest-friction sessions:'));
  report.sessions.forEach((session, index) => {
    const context = session.estimatedContextPercent === null ? 'unknown' : `${session.estimatedContextPercent}%`;
    lines.push(`${index + 1}. ${chalk.bold(session.sessionId)} — score ${session.frictionScore}/100`);
    lines.push(`   Last activity: ${formatTimestamp(session.lastTimestamp)}`);
    if (session.projectPath) lines.push(`   Project: ${session.projectPath}`);
    lines.push(`   Size/turns: ${formatBytes(session.transcriptBytes)}, ${session.userTurns} user turns, ${session.assistantTurns} assistant turns`);
    lines.push(`   Tools/errors: ${Math.max(session.toolCalls, session.replayToolCalls)} tool events, ${session.errorResults + session.replayAgentsFailed} error/failure markers`);
    lines.push(`   Context estimate: ${context}; largest message: ${formatBytes(session.largestMessageBytes)}`);
    if (session.hygiene) lines.push(...formatHygiene(session.hygiene));
    lines.push(`   Main signal: ${topSignal(session)}`);
  });

  return lines.join('\n');
}

export async function sessionFrictionReportCommand(
  options: SessionFrictionReportCommandOptions,
  logger: LoggerLike = console,
): Promise<SessionFrictionReport> {
  const { report, matchingSessions } = await generateSessionFrictionReportWithMatchCount({
    limit: options.limit,
    sessionId: options.session,
    since: options.since,
    project: options.project,
    hygiene: options.hygiene,
    workingDirectory: options.workingDirectory,
  });

  logger.log(options.json ? JSON.stringify(report, null, 2) : formatSessionFrictionReport(report, matchingSessions));
  return report;
}
