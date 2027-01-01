/**
 * `omc resources`: the memory and CPU of the Claude Code sessions and team workers on this computer. Read-only: nothing is
 * signalled. Registered only when OMC_RESOURCES=1. It reads /proc-style process tables, so it runs on Linux and macOS only.
 */

import { Command } from 'commander';
import { collectResources, type ResourceReport, type ResourceRow, type ResourceSources } from '../../features/resources/collect.js';
import { defaultSessionRunner, listSessions } from '../../features/session-diagnosis/collect.js';
import { readProcessTable } from '../../platform/process-table.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { listLocalTeams } from '../../team/local-teams.js';
import { resolveRuntimeCliPath } from '../../team/runtime-owner-client.js';
import { teamListTasks } from '../../team/team-ops.js';
import { loadWorkerLaunchAttempt, readWorkerLaunchProviderProcess } from '../../team/worker-launch-ack.js';

const HEADER = ['MEMORY', 'CPU', 'PROCESSES', 'AGENT', 'TASK', 'DIRECTORY'];
const SESSIONS_NOTE = 'note: Claude sessions could not be listed';
const FOOTER = 'Memory is resident size; pages shared by processes are counted more than once. CPU is percent of one core. Detached programs are not listed.';

export interface ResourcesOptions {
  json?: boolean;
}

export interface ResourcesDeps {
  platform?: NodeJS.Platform;
  sources?: ResourceSources;
  write?: (line: string) => void;
}

/** `omc resources` is registered only when OMC_RESOURCES=1. */
export function resourcesCommandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_RESOURCES === '1';
}

/** The sources read from this computer. A failed launch-attempt lookup rejects, so collection treats it as no data. */
function liveResourceSources(): ResourceSources {
  return {
    listTeams: () => listLocalTeams(),
    listTasks: teamListTasks,
    loadAttempt: async (lookup) => loadWorkerLaunchAttempt({ ...lookup, runtimeCliPath: resolveRuntimeCliPath() }),
    readProviderProcess: readWorkerLaunchProviderProcess,
    listSessions: () => listSessions(defaultSessionRunner),
    readTable: () => readProcessTable(),
    startIdentityOf: getProcessStartIdentitySync,
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

/** Control characters become spaces: a name, a path or a task subject must not drive the terminal. */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, ' ');
}

function printableText(text: string | null): string | null {
  return text === null ? null : printable(text);
}

function printableRow(row: ResourceRow): ResourceRow {
  const { agent } = row;
  return {
    ...row,
    agent: agent.kind === 'session'
      ? { kind: 'session', name: printableText(agent.name), sessionId: printableText(agent.sessionId) }
      : { kind: 'worker', team: printable(agent.team), worker: printable(agent.worker), provider: printableText(agent.provider) },
    task: printableText(row.task),
    directory: printableText(row.directory),
  };
}

/** The report with every text that comes from a file or a process made printable. Both outputs read this copy. */
function printableReport(report: ResourceReport): ResourceReport {
  return { ...report, rows: report.rows.map(printableRow) };
}

function agentText(row: ResourceRow): string {
  const { agent } = row;
  const text = agent.kind === 'session'
    ? `session ${agent.name ?? agent.sessionId ?? 'unnamed'}`
    : `${agent.team}/${agent.worker} (${agent.provider ?? 'unknown'})`;
  return row.reason ? `${text} [${row.reason}]` : text;
}

/** Columns padded to the widest cell; the last column is left as it is. */
function alignColumns(cells: string[][]): string[] {
  const widths = HEADER.map((_, column) => Math.max(...cells.map((line) => line[column].length)));
  return cells.map((line) => line
    .map((cell, column) => (column === HEADER.length - 1 ? cell : cell.padEnd(widths[column])))
    .join('  ')
    .trimEnd());
}

/** The table, then the note about the sessions and the footer. */
export function formatResources(report: ResourceReport): string[] {
  const lines = report.rows.length === 0
    ? ['no Claude sessions or team workers found']
    : alignColumns([
      HEADER,
      ...report.rows.map((row) => [
        row.rssKb === null ? 'unknown' : `${Math.round(row.rssKb / 1024)} MB`,
        row.cpuPercent === null ? 'unknown' : `${row.cpuPercent.toFixed(1)}%`,
        row.processes === null ? 'unknown' : String(row.processes),
        agentText(row),
        row.task ?? '-',
        row.directory ?? '-',
      ]),
    ]);
  if (report.sessionsError !== null) lines.push(SESSIONS_NOTE);
  lines.push(FOOTER);
  return lines;
}

/** Resolves to the process exit code: 0 done, 1 the process table cannot be read, 2 unsupported platform. */
export async function runResourcesCommand(options: ResourcesOptions, deps: ResourcesDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => console.log(line));
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    write('omc resources needs Linux or macOS');
    return 2;
  }
  const report = printableReport(await collectResources(deps.sources ?? liveResourceSources()));
  if (options.json) {
    write(JSON.stringify(report, null, 2));
    return report.processTableAvailable ? 0 : 1;
  }
  if (!report.processTableAvailable) {
    write('omc resources: cannot read the process table');
    return 1;
  }
  for (const line of formatResources(report)) write(line);
  return 0;
}

export function resourcesCommand(): Command {
  return new Command('resources')
    .description('Show the memory and CPU of the Claude sessions and team workers on this computer (read-only)')
    .option('--json', 'print the rows as JSON')
    .action(async (options: ResourcesOptions) => {
      const exitCode = await runResourcesCommand(options);
      if (exitCode !== 0) process.exit(exitCode);
    });
}
