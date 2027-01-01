import { describe, expect, it } from 'vitest';

import type { ResourceSources, WorkerProviderProcess } from '../../../features/resources/collect.js';
import type { ListedSession } from '../../../features/session-diagnosis/collect.js';
import type { ProcessRow } from '../../../platform/process-table.js';
import type { LocalTeam } from '../../../team/local-teams.js';
import type { TeamTask, WorkerInfo } from '../../../team/types.js';
import type { WorkerLaunchAttempt } from '../../../team/worker-launch-ack.js';
import { formatResources, resourcesCommandEnabled, runResourcesCommand } from '../resources.js';

const INSTANCE = '11111111-2222-4333-8444-555555555555';
const NOTE_SESSIONS = 'note: Claude sessions could not be listed';
const FOOTER = 'Memory is resident size; pages shared by processes are counted more than once. CPU is percent of one core. Detached programs are not listed.';

const MB = 1024;

function proc(pid: number, ppid: number, rssMb: number): ProcessRow {
  return { pid, ppid, rssKb: rssMb * MB, cpuSeconds: 0, childCpuSeconds: null, ageSeconds: 60, command: 'node' };
}

function workerAttempt(worker: string): WorkerLaunchAttempt {
  return {
    schema_version: 1,
    attempt_id: `attempt-${worker}`,
    nonce: 'nonce',
    instance_id: INSTANCE,
    team_name: 'orca',
    worker_name: worker,
    pane_id: '%1',
    provider: 'codex',
    created_at: '2026-12-31T00:00:00.000Z',
    currentPath: '/repo/current',
    expectedPath: '/repo/expected',
    ackPath: '/repo/ack',
    decisionPath: '/repo/decision',
    startedPath: '/repo/started',
    transportOwnerPath: '/repo/owner',
    bootstrapDescriptorPath: '/repo/bootstrap',
    wrapperPath: '/repo/wrapper',
    transportCleanupCompletePath: '/repo/cleanup',
    runtimeCliPath: '/repo/cli.js',
  };
}

function worker(name: string, overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name,
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'codex',
    pane_id: '%1',
    launch_attempt_id: `attempt-${name}`,
    ...overrides,
  };
}

function team(workers: WorkerInfo[]): LocalTeam {
  return {
    instance_id: INSTANCE,
    team_name: 'orca',
    cwd: '/repo',
    team_state_root: '/repo/.omc/state',
    created_at: '2026-12-31T00:00:00.000Z',
    config: {
      name: 'orca',
      task: 'ship',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: workers.length,
      max_workers: 4,
      workers,
      created_at: '2026-12-31T00:00:00.000Z',
      tmux_session: 'orca',
      next_task_id: 2,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    },
  };
}

function task(owner: string, subject: string): TeamTask {
  return {
    id: '1',
    subject,
    description: '',
    status: 'in_progress',
    owner,
    created_at: '2026-12-31T00:00:00.000Z',
  };
}

interface Fixture {
  teams?: LocalTeam[];
  tasks?: TeamTask[];
  /** Provider process recorded per worker name; a worker missing here has no recorded process. */
  recorded?: Record<string, WorkerProviderProcess>;
  /** The start identity each live pid has now. */
  identities?: Record<number, string>;
  table: ProcessRow[];
  sessions?: { sessions: ListedSession[] } | { error: string };
  /** Set to true to make the process table unreadable. */
  tableUnreadable?: boolean;
}

function sourcesFor(fixture: Fixture): ResourceSources {
  const table = new Map(fixture.table.map((row): [number, ProcessRow] => [row.pid, row]));
  return {
    listTeams: async () => fixture.teams ?? [],
    listTasks: async () => fixture.tasks ?? [],
    loadAttempt: async (lookup) => workerAttempt(lookup.workerName),
    readProviderProcess: async (attempt) => fixture.recorded?.[attempt.worker_name] ?? null,
    listSessions: () => fixture.sessions ?? { sessions: [] },
    readTable: async () => (fixture.tableUnreadable ? null : table),
    startIdentityOf: (pid) => fixture.identities?.[pid] ?? null,
    sleep: async () => undefined,
  };
}

/** Runs the command and returns what it wrote, one entry per line, with its exit code. */
async function run(fixture: Fixture, options: { json?: boolean } = {}): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runResourcesCommand(options, { platform: 'linux', sources: sourcesFor(fixture), write: (line) => lines.push(line) });
  return { code, lines };
}

/** The table rows only: the header, the footer and the notes are left out. */
function dataRows(lines: string[]): string[] {
  return lines.slice(1, lines.indexOf(FOOTER) === -1 ? undefined : lines.indexOf(FOOTER)).filter((line) => line !== NOTE_SESSIONS);
}

describe('omc resources: command gate', () => {
  it('is registered only when OMC_RESOURCES is 1', () => {
    expect(resourcesCommandEnabled({})).toBe(false);
    expect(resourcesCommandEnabled({ OMC_RESOURCES: '0' })).toBe(false);
    expect(resourcesCommandEnabled({ OMC_RESOURCES: '1' })).toBe(true);
  });
});

describe('omc resources: rows', () => {
  it('lists a helper with a 900 MB tree before a 100 MB session, with its task and directory', async () => {
    const { code, lines } = await run({
      teams: [team([worker('codex-1', { worktree_path: '/repo/wt/codex-1' })])],
      tasks: [task('codex-1', 'Fix the parser')],
      recorded: { 'codex-1': { pid: 200, process_start_identity: 'start-200' } },
      identities: { 200: 'start-200' },
      table: [proc(100, 1, 100), proc(200, 1, 900)],
      sessions: { sessions: [{ pid: 100, sessionId: 'sess1', name: 'fix', cwd: '/repo' }] },
    });

    expect(code).toBe(0);
    const rows = dataRows(lines);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('900 MB');
    expect(rows[0]).toContain('orca/codex-1 (codex)');
    expect(rows[0]).toContain('Fix the parser');
    expect(rows[0]).toContain('/repo/wt/codex-1');
    expect(rows[1]).toContain('100 MB');
    expect(rows[1]).toContain('session fix');
  });

  it('gives a helper one row with the memory of its session and the session tests', async () => {
    const { lines } = await run({
      teams: [team([worker('codex-1')])],
      recorded: { 'codex-1': { pid: 10, process_start_identity: 'start-10' } },
      identities: { 10: 'start-10' },
      table: [proc(10, 1, 100), proc(11, 10, 200), proc(12, 11, 300)],
      sessions: { sessions: [{ pid: 11, sessionId: 'sess2' }] },
    });

    const rows = dataRows(lines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('600 MB');
    expect(rows[0]).toContain('orca/codex-1 (codex)');
    expect(rows[0]).toMatch(/0\.0%\s+3\s/);
  });

  it('shows an unconfirmed helper as unknown, without the memory of a process that now has its pid', async () => {
    const { lines } = await run({
      teams: [team([worker('codex-1')])],
      recorded: { 'codex-1': { pid: 300, process_start_identity: 'start-300' } },
      identities: { 300: 'start-other' },
      table: [proc(300, 1, 500)],
    });

    const rows = dataRows(lines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('unknown');
    expect(rows[0]).toContain('[process not confirmed]');
    expect(rows[0]).not.toContain('500 MB');
  });

  it('shows the unknown helper last and the sessions note when the sessions cannot be listed', async () => {
    const { lines } = await run({
      teams: [team([worker('codex-1')]), team([worker('codex-2')])],
      recorded: { 'codex-1': { pid: 300, process_start_identity: 'start-300' } },
      identities: { 300: 'start-300' },
      table: [proc(300, 1, 500)],
      sessions: { error: 'command not runnable' },
    });

    const rows = dataRows(lines);
    expect(rows[0]).toContain('500 MB');
    expect(rows[1]).toContain('unknown');
    expect(lines).toContain(NOTE_SESSIONS);
    expect(lines.indexOf(NOTE_SESSIONS)).toBeLessThan(lines.indexOf(FOOTER));
  });

  it('says nothing is running and prints the footer when no agent has a process', async () => {
    const { code, lines } = await run({ table: [proc(1, 0, 10)] });

    expect(code).toBe(0);
    expect(lines).toEqual(['no Claude sessions or team workers found', FOOTER]);
  });

  it('prints the header with the column names when there are rows', () => {
    const lines = formatResources({
      rows: [{ pid: 5, agent: { kind: 'session', name: null, sessionId: null }, task: null, directory: null, processes: 1, rssKb: MB, cpuPercent: 0 }],
      sessionsError: null,
      processTableAvailable: true,
    });
    expect(lines[0]).toMatch(/^MEMORY\s+CPU\s+PROCESSES\s+AGENT\s+TASK\s+DIRECTORY$/);
    expect(lines[1]).toContain('session unnamed');
  });
});

describe('omc resources: control characters', () => {
  it('removes control characters from names, directories and task subjects before printing', async () => {
    const { lines } = await run({
      teams: [team([worker('codex-1', { worktree_path: '/repo/wt\u001b[2J' })])],
      tasks: [task('codex-1', 'Fix\u0007 it\nnow')],
      recorded: { 'codex-1': { pid: 200, process_start_identity: 'start-200' } },
      identities: { 200: 'start-200' },
      table: [proc(200, 1, 50), proc(300, 1, 10)],
      sessions: { sessions: [{ pid: 300, name: 'a\u0007b\nc' }] },
    });

    for (const line of lines) expect(line).not.toMatch(/\p{Cc}/u);
    expect(lines.join('\n')).toContain('Fix  it now');
    expect(lines.join('\n')).toContain('/repo/wt [2J');
    expect(lines.join('\n')).toContain('session a b c');
  });
});

describe('omc resources: --json', () => {
  it('prints the report as JSON with null for an unconfirmed helper and the reason', async () => {
    const { code, lines } = await run({
      teams: [team([worker('codex-1')])],
      recorded: { 'codex-1': { pid: 300, process_start_identity: 'start-300' } },
      identities: { 300: 'start-other' },
      table: [proc(300, 1, 500)],
      sessions: { error: 'exit 2' },
    }, { json: true });

    expect(code).toBe(0);
    const report = JSON.parse(lines[0]) as {
      rows: Array<{ pid: number | null; rssKb: number | null; reason?: string; agent: { kind: string; team?: string } }>;
      sessionsError: string | null;
      processTableAvailable: boolean;
    };
    expect(report.processTableAvailable).toBe(true);
    expect(report.sessionsError).toBe('exit 2');
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ pid: null, rssKb: null, reason: 'process not confirmed', agent: { kind: 'worker', team: 'orca' } });
  });

  it('exits 1 with the report when the process table cannot be read', async () => {
    const { code, lines } = await run({ table: [], tableUnreadable: true }, { json: true });

    expect(code).toBe(1);
    expect(JSON.parse(lines[0])).toMatchObject({ processTableAvailable: false, rows: [] });
  });

  it('exits 1 without JSON when the process table cannot be read', async () => {
    const { code, lines } = await run({ table: [], tableUnreadable: true });

    expect(code).toBe(1);
    expect(lines).toEqual(['omc resources: cannot read the process table']);
  });
});

describe('omc resources: platform', () => {
  it('says it needs Linux or macOS on Windows, exits 2, and reads nothing', async () => {
    const lines: string[] = [];
    const unreadable: ResourceSources = {
      listTeams: async () => {
        throw new Error('must not be read on Windows');
      },
      listTasks: async () => [],
      loadAttempt: async () => null,
      readProviderProcess: async () => null,
      listSessions: () => ({ sessions: [] }),
      readTable: async () => null,
      startIdentityOf: () => null,
      sleep: async () => undefined,
    };

    const code = await runResourcesCommand({}, { platform: 'win32', sources: unreadable, write: (line) => lines.push(line) });

    expect(code).toBe(2);
    expect(lines).toEqual(['omc resources needs Linux or macOS']);
  });
});
