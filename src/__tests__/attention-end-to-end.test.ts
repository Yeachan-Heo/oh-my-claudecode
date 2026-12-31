/**
 * `omc attention --hosts --json` and the team commands on one computer with two repositories, and a second computer behind a
 * fake ssh. The waiting session is a host row of a fake `claude`; the Codex team is read from its real state files and closed by
 * the real `omc team shutdown`; the question is asked through ask_later. No real ssh runs, no real Claude or Codex program
 * starts, and no tmux pane is touched.
 */
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { hostname, tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attentionCommand } from '../cli/commands/attention.js';
import { teamCommand } from '../cli/commands/team.js';
import type { MachineOverview } from '../features/attention/machines.js';
import type { Overview, OverviewRow } from '../features/attention/overview.js';
import { registerLocalTeam } from '../team/local-teams.js';
import { absPath, TeamPaths, teamStateRoot } from '../team/state-paths.js';
import { reserveTeamInstance } from '../team/team-instance.js';
import { askLaterTool } from '../tools/wish-tools.js';

// No tmux pane exists in this test: the pane readers and the liveness readers answer as an unknown pane, and the
// shutdown's tmux calls are inert.
const tmux = vi.hoisted(() => ({
  readOwnedTeamPane: vi.fn(async () => null as string | null),
  getOwnedWorkerLiveness: vi.fn(async () => 'unknown' as const),
  killTeamSession: vi.fn(async () => true),
  killWorkerPanes: vi.fn(async () => undefined),
  killOwnedWorkerPane: vi.fn(async () => undefined),
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  verifyTeamTargetOwnership: vi.fn(async () => ({ kind: 'owned' as const })),
  observeTeamSessionTargetPresence: vi.fn(async () => ({ kind: 'owned' as const })),
}));

vi.mock('../team/tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team/tmux-session.js')>()),
  ...tmux,
}));

vi.mock('../team/worker-provider-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team/worker-provider-liveness.js')>()),
  getWorkerProviderLiveness: async () => 'unknown' as const,
}));

const NOW = '2026-12-18T10:00:00.000Z';
const TEAM = 'team-a';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '0123456789abcdef';
const SESSION = 'session-waiting';
const QUESTION = 'Keep the old login API?';
const TMUX_IDENTITY = {
  socket_path: '/tmp/omc-test-tmux.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin' ? 'darwin:1700000000:123456' : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};
const KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_WISHLIST',
  'OMC_TEAM_HISTORY',
  'OMC_JEV_LOG_DIR',
  'CLAUDE_CONFIG_DIR',
  'FIXTURE_DIR',
  'CLAUDECODE',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
] as const;

// The target is the last argument of ssh. Every target answers with its fixture file.
const FAKE_SSH = `#!/bin/sh
for arg in "$@"; do target="$arg"; done
read -r _request
cat "$FIXTURE_DIR/$target.ndjson"
`;

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

let root: string;
let repoSession: string;
let repoTeam: string;
let bin: string;
let home: string;
let fixtures: string;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;
let savedExitCode: typeof process.exitCode;

const ask = (args: Record<string, unknown>) =>
  askLaterTool.handler(args as Parameters<typeof askLaterTool.handler>[0]) as Promise<Reply>;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function writeAt(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

function events(list: Array<Record<string, unknown>>): string {
  return list.map((event) => `${JSON.stringify(event)}\n`).join('');
}

/** The events of a runner that answers with one overview part and then settles. */
function answer(overview: Overview): string {
  return events([
    { event: 'overview', part: 0, parts: 1, text: JSON.stringify(overview) },
    { event: 'settled' },
  ]);
}

/** Writes the ssh registry: one entry per name, the host being the name itself. */
function registry(names: string[]): void {
  writeFileSync(join(home, 'ssh-hosts.json'), JSON.stringify(names.map((name) => ({ name, host: name }))));
}

/** A fake `claude` that prints the given host rows as `claude agents --json --all` does. */
function hostRows(rows: unknown[]): void {
  const file = join(root, 'rows.json');
  writeFileSync(file, JSON.stringify(rows));
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat "${file}"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
}

function overview(rows: OverviewRow[] = []): Overview {
  return {
    schema_version: 1,
    generated_at: NOW,
    host: 'ok',
    rows,
    items: [],
    asks: [],
    unreadable_teams: [],
    hidden_finished: 0,
    hidden_off_record: 0,
    omitted: { rows: 0, items: 0, asks: 0, unreadable_teams: 0 },
  };
}

function row(overrides: Partial<OverviewRow> = {}): OverviewRow {
  return {
    kind: 'session',
    id: 'remote-session',
    name: 'remote-build',
    provider: 'claude',
    team: null,
    directory: 'remote-project',
    group: 'remote-project',
    state: 'working',
    since: NOW,
    waiting_on: null,
    note: null,
    last_answer: null,
    last_answer_source: null,
    refs: [],
    ...overrides,
  };
}

/** The team config of the Codex team: one worker, whose pane is not read. */
function writeTeamConfig(): void {
  const config = {
    name: TEAM,
    instance_id: INSTANCE,
    task: 'login team test',
    worker_count: 1,
    max_workers: 20,
    workers: [
      {
        name: 'codex-worker',
        index: 1,
        role: 'executor',
        assigned_tasks: ['1'],
        worker_cli: 'codex',
        launch_attempt_id: ATTEMPT,
        pane_id: '%1',
      },
    ],
    agent_type: 'codex',
    worker_launch_mode: 'interactive',
    created_at: NOW,
    tmux_session: `${TEAM}:0`,
    tmux_server_identity: TMUX_IDENTITY,
    next_task_id: 2,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
  };
  writeAt(absPath(repoTeam, TeamPaths.config(TEAM)), JSON.stringify(config));
}

/** Registers the team on this computer the way a team start does, so every project's listing finds it. */
function registerTeam(): void {
  registerLocalTeam({
    schema_version: 1,
    instance_id: INSTANCE,
    team_name: TEAM,
    cwd: repoTeam,
    team_state_root: teamStateRoot(repoTeam, TEAM),
    created_at: NOW,
  });
}

/** The text a command prints to the console (and its errors), in the order it was printed. */
async function consoleOf(run: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const collect = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  const logSpy = vi.spyOn(console, 'log').mockImplementation(collect);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(collect);
  try {
    await run();
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
  return lines.join('\n');
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-attention-end-to-end-')));
  repoSession = join(root, 'app');
  repoTeam = join(root, 'service');
  bin = join(root, 'bin');
  home = join(root, 'home');
  fixtures = join(root, 'fixtures');
  const claudeConfig = join(root, 'claude');
  for (const dir of [repoSession, repoTeam, bin, home, fixtures, claudeConfig]) mkdirSync(dir);
  for (const dir of [repoSession, repoTeam]) execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(bin, 'ssh'), FAKE_SSH);
  chmodSync(join(bin, 'ssh'), 0o755);
  savedEnv = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  savedCwd = process.cwd();
  savedExitCode = process.exitCode;
  for (const key of ['CLAUDECODE', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'] as const) {
    delete process.env[key];
  }
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = home;
  process.env.OMC_STATE_DIR = join(root, 'global');
  process.env.OMC_WISHLIST = '1';
  process.env.OMC_TEAM_HISTORY = '1';
  process.env.OMC_JEV_LOG_DIR = join(root, 'jev');
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  process.env.FIXTURE_DIR = fixtures;
  process.chdir(repoSession);
});

afterEach(() => {
  process.chdir(savedCwd);
  process.exitCode = savedExitCode;
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('omc attention --hosts across two repositories and two computers', () => {
  it('lists the waiting session, the Codex team, the question and the other computer in one result, and drops the team once it is closed', async () => {
    // This computer: a Claude session waiting in the session repository.
    hostRows([{ sessionId: SESSION, kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'build', cwd: repoSession }]);

    // The question of the session's project, asked through ask_later.
    const reply = await ask({ question: QUESTION, assumption: 'Keep it; the change is additive', workingDirectory: repoSession });
    expect(reply.isError).toBeUndefined();

    // The Codex team of the other repository, with one finished task, blocked on a key.
    await reserveTeamInstance({ teamName: TEAM, cwd: repoTeam, instanceId: INSTANCE });
    writeTeamConfig();
    writeAt(absPath(repoTeam, TeamPaths.workerStatus(TEAM, 'codex-worker')), JSON.stringify({ state: 'blocked', reason: 'need API key', updated_at: ago(60_000) }));
    writeAt(
      join(teamStateRoot(repoTeam, TEAM), 'tasks', '1.json'),
      JSON.stringify({
        id: '1',
        subject: 'Port the login form',
        description: '',
        status: 'completed',
        created_at: ago(120_000),
        completed_at: ago(60_000),
        owner: 'codex-worker',
        result: 'login form ported',
      }),
    );
    registerTeam();

    // The second computer: its remote runner answers with one working session.
    registry(['office']);
    writeFileSync(join(fixtures, 'office.ndjson'), answer(overview([row({ id: 'office-session' })])));

    const before = await attentionCommand({ hosts: null, json: true }, { cwd: repoSession });
    expect(before.code).toBe(0);
    const listed = JSON.parse(before.stdout) as { schema_version: number; machines: MachineOverview[] };
    expect(listed.schema_version).toBe(1);
    expect(listed.machines.map((machine) => [machine.machine, machine.status])).toEqual([
      [hostname(), 'ok'],
      ['office', 'ok'],
    ]);

    const local = listed.machines[0].overview as Overview;
    expect(local.rows).toContainEqual(expect.objectContaining({ kind: 'session', name: 'build', state: 'waiting', group: repoSession }));
    expect(local.rows).toContainEqual(
      expect.objectContaining({ kind: 'worker', id: `${TEAM}/codex-worker`, provider: 'codex', state: 'waiting', waiting_on: 'need API key', group: repoTeam }),
    );
    expect(local.asks).toContainEqual(expect.objectContaining({ question: QUESTION, project: repoSession }));
    expect(listed.machines[1].overview?.rows).toContainEqual(expect.objectContaining({ id: 'office-session', name: 'remote-build' }));

    // The team is closed by the command a user runs; its worker row goes, and the team's tasks stay in its record.
    const shutdown = await consoleOf(() => {
      process.chdir(repoTeam);
      return teamCommand(['shutdown', TEAM, '--force']);
    });
    expect(shutdown).toContain(`Team shutdown complete: ${TEAM}`);
    expect(process.exitCode).toBeUndefined();

    const after = await attentionCommand({ hosts: null, json: true }, { cwd: repoSession });
    const closed = JSON.parse(after.stdout) as { machines: MachineOverview[] };
    const localAfter = closed.machines[0].overview as Overview;
    expect(localAfter.rows.some((item) => item.id === `${TEAM}/codex-worker`)).toBe(false);
    expect(localAfter.rows).toContainEqual(expect.objectContaining({ kind: 'session', name: 'build' }));
    expect(localAfter.asks).toContainEqual(expect.objectContaining({ question: QUESTION }));

    const shown = await consoleOf(() => {
      process.chdir(repoTeam);
      return teamCommand(['show', TEAM]);
    });
    expect(shown).toContain(`team=${TEAM}`);
    expect(shown).toContain('task=1 status=completed');
    expect(shown).toContain('Port the login form');
    expect(shown).not.toContain('The team is still open');
  });
});
