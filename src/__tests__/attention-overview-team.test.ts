import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdCommand } from '../../scripts/lib/wishlist.mjs';
import { collectOverview, renderOverviewText, type Overview } from '../features/attention/overview.js';
import { getWorktreeRoot, resolveSessionStatePaths } from '../lib/worktree-paths.js';
import type { WorkerPaneLiveness } from '../team/tmux-session.js';
import type { WorkerProviderLiveness } from '../team/worker-provider-liveness.js';
import { registerLocalTeam } from '../team/local-teams.js';
import type { TeamSnapshotV2 } from '../team/runtime-v2.js';
import { absPath, TeamPaths, teamStateRoot } from '../team/state-paths.js';
import { deriveWorkerAttention } from '../team/worker-attention.js';
import type { TeamTask } from '../team/types.js';
import { ultragoalGoalsPath } from '../ultragoal/artifacts.js';

// The pane and liveness readers are replaced the way the team tests replace them; the team state itself is real files.
const panel = vi.hoisted(() => ({
  text: new Map<string, string | null>(),
  paneLiveness: new Map<string, string>(),
  providerLiveness: new Map<string, string>(),
}));

vi.mock('../team/tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team/tmux-session.js')>()),
  readOwnedTeamPane: async (ownership: { paneId: string }): Promise<string | null> => panel.text.get(ownership.paneId) ?? null,
  getOwnedWorkerLiveness: async (ownership: { paneId: string }): Promise<WorkerPaneLiveness> =>
    (panel.paneLiveness.get(ownership.paneId) ?? 'unknown') as WorkerPaneLiveness,
}));

vi.mock('../team/worker-provider-liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team/worker-provider-liveness.js')>()),
  getWorkerProviderLiveness: async (_team: string, _cwd: string, _instance: unknown, worker: { name: string }): Promise<WorkerProviderLiveness> =>
    (panel.providerLiveness.get(worker.name) ?? 'unknown') as WorkerProviderLiveness,
}));

const NOW = '2026-12-18T10:00:00.000Z';
const TEAM = 'team-a';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '0123456789abcdef';
const KEYS = ['PATH', 'OMC_HOME', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'OMC_JEV_LOG_DIR'] as const;
const saved = new Map<string, string | undefined>(KEYS.map((key) => [key, process.env[key]]));
const TMUX_IDENTITY = {
  socket_path: '/tmp/omc-test-tmux.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin' ? 'darwin:1700000000:123456' : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};
const FRAMES = fileURLToPath(new URL('../team/__tests__/fixtures/pane-frames/claude/2.1.328/', import.meta.url));
const BUSY_CLAUDE = '✻ Thinking… (3s · esc to interrupt)\n❯ \n';
const BUSY_CODEX = '• Working (2s • esc to interrupt)\n›\n';
const CODEX_CHOICE = '› 1. Yes\n  2. No\n';

let root: string;
let repo: string;
let home: string;
let bin: string;
let configDir: string;
let env: NodeJS.ProcessEnv;

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function frame(name: string): string {
  return readFileSync(join(FRAMES, name), 'utf8');
}

function writeAt(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeFakeClaude(body: string): void {
  const path = join(bin, 'claude');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A fake `claude` that prints the given rows as `claude agents --json --all` does. */
function hostRows(rows: unknown[]): void {
  const file = join(root, 'rows.json');
  writeFileSync(file, JSON.stringify(rows));
  writeFakeClaude(`cat "${file}"`);
}

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
}

/** A team worker entry of the team config; its pane is `%<index>` unless `extra` says otherwise. */
function workerEntry(name: string, index: number, cli: 'claude' | 'codex', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    index,
    role: 'executor',
    assigned_tasks: [],
    worker_cli: cli,
    launch_attempt_id: ATTEMPT,
    pane_id: `%${index}`,
    ...extra,
  };
}

function writeTeam(workers: Record<string, unknown>[]): void {
  const config = {
    name: TEAM,
    instance_id: INSTANCE,
    task: 'overview team test',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    tmux_server_identity: TMUX_IDENTITY,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
  };
  writeAt(absPath(repo, TeamPaths.config(TEAM)), JSON.stringify(config));
}

function workerFile(name: string, file: string, content: unknown): void {
  writeAt(absPath(repo, `${TeamPaths.workerDir(TEAM, name)}/${file}`), JSON.stringify(content));
}

function writeStatus(name: string, status: Record<string, unknown>): void {
  writeAt(absPath(repo, TeamPaths.workerStatus(TEAM, name)), JSON.stringify(status));
}

/** The conversation record of a worker's current launch attempt. */
function conversation(name: string, provider: 'claude' | 'codex', sessionId: string, transcriptPath: string | null = null): void {
  workerFile(name, 'provider-session.json', {
    schema_version: 1,
    provider,
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: repo,
    launch_attempt_id: ATTEMPT,
    host_pid: null,
    source: 'hook',
    recorded_at: ago(60_000),
  });
}

/** A Codex rollout file; its name keeps the `rollout-` prefix the reader requires. */
function rollout(name: string, records: Array<Record<string, unknown>>): string {
  const path = join(root, `rollout-${name}.jsonl`);
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  return path;
}

/** The pane of a worker shows this screen, and the pane is alive. */
function screen(paneId: string, text: string): void {
  panel.text.set(paneId, text);
  panel.paneLiveness.set(paneId, 'alive');
}

function writeUltragoalPlan(goals: Record<string, unknown>[]): void {
  const path = ultragoalGoalsPath(repo);
  writeAt(
    path,
    JSON.stringify({ version: 1, createdAt: NOW, updatedAt: NOW, briefPath: 'brief.md', goalsPath: path, ledgerPath: 'ledger.jsonl', goals }),
  );
}

/** Writes one blocked mission of a session in the state file the mission board reads, under the repository's state root. */
function writeBlockedMission(sessionId: string, name: string): void {
  const path = resolveSessionStatePaths('mission-state', sessionId, repo).sessionScoped;
  writeAt(
    path,
    JSON.stringify({
      updatedAt: NOW,
      missions: [
        {
          id: `session:${sessionId}:ultrawork:0`,
          source: 'session',
          name,
          objective: 'Ship the login',
          createdAt: NOW,
          updatedAt: NOW,
          status: 'blocked',
          workerCount: 1,
          taskCounts: { total: 1, pending: 0, blocked: 1, inProgress: 0, completed: 0, failed: 0 },
          agents: [],
          timeline: [],
        },
      ],
    }),
  );
}

/** Every file of a directory with its digest, so a read that writes anything changes the list. */
function stateDigest(dir: string): string[] {
  const entries: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else entries.push(`${relative(dir, path)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(dir);
  return entries.sort();
}

function rowOf(overview: Overview, name: string) {
  return overview.rows.find((row) => row.id === `${TEAM}/${name}`);
}

type SnapshotWorker = TeamSnapshotV2['workers'][number];

const SNAPSHOT_NOW = Date.parse(NOW);
const minutesAgo = (minutes: number): string => new Date(SNAPSHOT_NOW - minutes * 60_000).toISOString();

function snapshotWorker(overrides: Partial<SnapshotWorker> & Pick<SnapshotWorker, 'name'>): SnapshotWorker {
  return {
    alive: true,
    liveness: 'alive',
    providerLiveness: 'alive',
    status: { state: 'working', updated_at: minutesAgo(1) },
    heartbeat: null,
    assignedTasks: [],
    turnsWithoutProgress: 0,
    ...overrides,
  };
}

function snapshotTask(id: string, status: TeamTask['status'], extra: Partial<TeamTask> = {}): TeamTask {
  return { id, subject: `task ${id}`, description: '', status, created_at: minutesAgo(120), ...extra };
}

function snapshotOf(workers: SnapshotWorker[], items: TeamTask[]): Pick<TeamSnapshotV2, 'workers' | 'tasks'> {
  const count = (status: TeamTask['status']) => items.filter((item) => item.status === status).length;
  return {
    workers,
    tasks: {
      total: items.length,
      pending: count('pending'),
      blocked: count('blocked'),
      in_progress: count('in_progress'),
      completed: count('completed'),
      failed: count('failed'),
      items,
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attention-overview-team-'));
  repo = join(root, 'repo');
  home = join(root, 'home');
  bin = join(root, 'bin');
  configDir = join(root, 'claude');
  gitInit(repo);
  for (const dir of [home, bin, configDir]) mkdirSync(dir, { recursive: true });
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_STATE_DIR = join(root, 'global');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_JEV_LOG_DIR = join(root, 'jev');
  env = { ...process.env, PATH: `${bin}:${saved.get('PATH') ?? ''}`, OMC_ATTENTION: '1' };
  panel.text.clear();
  panel.paneLiveness.clear();
  panel.providerLiveness.clear();
  hostRows([]);
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('collectOverview: team workers', () => {
  it('reports a blocked Codex worker as waiting for the reason in its status', async () => {
    writeTeam([workerEntry('codex-blocked', 1, 'codex')]);
    writeStatus('codex-blocked', { state: 'blocked', reason: 'need API key', updated_at: ago(60_000) });

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'codex-blocked')).toMatchObject({ state: 'waiting', waiting_on: 'need API key' });
  });

  it('marks a worker dead when its provider is dead, and a worker whose pane is dead while its provider is unknown', async () => {
    writeTeam([workerEntry('provider-dead', 1, 'codex'), workerEntry('pane-dead', 2, 'claude')]);
    writeStatus('provider-dead', { state: 'working', updated_at: ago(60_000) });
    panel.providerLiveness.set('provider-dead', 'dead');
    panel.paneLiveness.set('%2', 'dead');

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'provider-dead')).toMatchObject({ state: 'dead' });
    expect(rowOf(overview, 'pane-dead')).toMatchObject({ state: 'dead' });
  });

  it('marks a Claude worker waiting on a trust dialog when it has no status file', async () => {
    writeTeam([workerEntry('trusting', 1, 'claude')]);
    screen('%1', frame('trust-yes-focused.txt'));

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'trusting')).toMatchObject({ state: 'waiting', waiting_on: 'trust dialog' });
  });

  it('shows a worker with a stale working status and an idle screen as idle', async () => {
    writeTeam([workerEntry('stale', 1, 'claude')]);
    writeStatus('stale', { state: 'working', updated_at: ago(5 * 60_000) });
    screen('%1', frame('idle-after-fullscreen-renderer.txt'));

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'stale')).toMatchObject({ state: 'idle' });
  });

  it('reads a Codex turn that ended with a usage limit as waiting, with or without the provider state file', async () => {
    writeTeam([workerEntry('codex-turn', 1, 'codex')]);
    const transcript = rollout('usage', [
      { type: 'event_msg', timestamp: ago(120_000), payload: { type: 'task_started', turn_id: 't1' } },
      {
        type: 'event_msg',
        timestamp: ago(60_000),
        payload: { type: 'task_complete', turn_id: 't1', error: { codex_error_info: 'usage_limit_exceeded' } },
      },
    ]);
    conversation('codex-turn', 'codex', 'codex-session-7', transcript);
    workerFile('codex-turn', 'provider-state.json', {
      schema_version: 1,
      provider: 'codex',
      source: 'hook',
      launch_attempt_id: ATTEMPT,
      state: 'working',
      turn_id: 't1',
      updated_at: ago(180_000),
    });
    const stateFile = absPath(repo, `${TeamPaths.workerDir(TEAM, 'codex-turn')}/provider-state.json`);
    const before = readFileSync(stateFile);

    const withState = await collectOverview({ cwd: repo, env });
    expect(rowOf(withState, 'codex-turn')).toMatchObject({ state: 'waiting', waiting_on: 'usage_limit_exceeded' });
    expect(readFileSync(stateFile).equals(before)).toBe(true);

    rmSync(stateFile);
    const withoutState = await collectOverview({ cwd: repo, env });
    expect(rowOf(withoutState, 'codex-turn')).toMatchObject({ state: 'waiting', waiting_on: 'usage_limit_exceeded' });
  });

  it('shows a worker parked by a sleep as idle, and one parked by a restart as waiting for a wake', async () => {
    writeTeam([
      workerEntry('asleep', 1, 'claude', {
        pane_id: undefined,
        parked: { pane_id: '%1', reason: 'sleep', interrupted: false, parked_at: ago(60_000), conversation: null },
      }),
      workerEntry('restarted', 2, 'claude', {
        pane_id: undefined,
        parked: { pane_id: '%2', reason: 'restart', interrupted: false, parked_at: ago(60_000), conversation: null },
      }),
    ]);
    writeStatus('asleep', { state: 'working', updated_at: ago(10_000) });
    writeStatus('restarted', { state: 'working', updated_at: ago(10_000) });

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'asleep')).toMatchObject({ state: 'idle', note: `asleep; omc team wake ${TEAM}` });
    expect(rowOf(overview, 'restarted')).toMatchObject({
      state: 'waiting',
      waiting_on: `omc team wake ${TEAM}`,
      note: 'stopped by a restart',
    });
  });

  it('lists a Claude helper that shares the session id of a host session once', async () => {
    writeTeam([workerEntry('shared', 1, 'claude')]);
    conversation('shared', 'claude', 'shared-9');
    hostRows([{ sessionId: 'shared-9', kind: 'interactive', status: 'busy', name: 'shared-host', cwd: repo }]);

    const overview = await collectOverview({ cwd: repo, env });

    expect(overview.rows).toHaveLength(1);
    expect(overview.rows[0]).toMatchObject({ kind: 'worker', id: `${TEAM}/shared` });
  });

  it('gives a Claude helper its last answer when 30 tool calls follow it', async () => {
    writeTeam([workerEntry('done-worker', 1, 'claude')]);
    conversation('done-worker', 'claude', 'done-worker');
    const timestamp = ago(120_000);
    const records = [
      { type: 'user', timestamp, sessionId: 'done-worker', message: { role: 'user', content: 'Run it' } },
      { type: 'assistant', timestamp, sessionId: 'done-worker', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
      ...Array.from({ length: 30 }, (_, index) => ({
        type: 'assistant',
        timestamp,
        sessionId: 'done-worker',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: `tool-${index}`, name: 'Bash', input: { command: 'ls' } }] },
      })),
    ];
    writeAt(join(configDir, 'projects', 'fixture', 'done-worker.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'done-worker')).toMatchObject({ last_answer: 'Done.', last_answer_source: 'transcript' });
  });

  it('keeps the team worker in the list when claude exits with an error', async () => {
    writeTeam([workerEntry('solo', 1, 'claude')]);
    writeFakeClaude('exit 1');

    const overview = await collectOverview({ cwd: repo, env });

    expect(overview.host).toBe('unavailable');
    expect(overview.rows.map((row) => row.kind)).toEqual(['worker']);
  });

  it('gives a review-blocked goal of a team in another directory the cd command', async () => {
    writeTeam([workerEntry('solo', 1, 'claude')]);
    registerLocalTeam({
      schema_version: 1,
      instance_id: INSTANCE,
      team_name: TEAM,
      cwd: repo,
      team_state_root: teamStateRoot(repo, TEAM),
      created_at: NOW,
    });
    writeUltragoalPlan([
      { id: 'g1', title: 'Ship login', objective: 'ship', status: 'review_blocked', attempt: 1, createdAt: NOW, updatedAt: NOW, reviewBlockedAt: NOW, failureReason: 'tests red' },
    ]);

    const overview = await collectOverview({ cwd: home, env });

    const item = overview.items.find((entry) => entry.summary === 'Ship login');
    expect(item?.recommended_action).toBe(cdCommand(getWorktreeRoot(repo) ?? repo, 'omc ultragoal status'));
  });

  it('agrees with the worker attention on dead and blocked workers, and lists a blocked worker without an open task', async () => {
    writeTeam([
      workerEntry('worker-1', 1, 'codex'),
      workerEntry('worker-2', 2, 'codex'),
      workerEntry('worker-3', 3, 'codex'),
    ]);
    writeStatus('worker-1', { state: 'working', updated_at: ago(60_000) });
    writeStatus('worker-2', { state: 'blocked', reason: 'needs API decision', updated_at: ago(60_000) });
    writeStatus('worker-3', { state: 'blocked', reason: 'waiting for the review', updated_at: ago(60_000) });
    panel.providerLiveness.set('worker-1', 'dead');

    const attention = deriveWorkerAttention(
      snapshotOf(
        [
          snapshotWorker({ name: 'worker-1', liveness: 'dead', providerLiveness: 'dead', assignedTasks: ['1'] }),
          snapshotWorker({
            name: 'worker-2',
            status: { state: 'blocked', reason: 'needs API decision', updated_at: minutesAgo(1) },
            assignedTasks: ['2'],
          }),
          snapshotWorker({
            name: 'worker-3',
            status: { state: 'blocked', reason: 'waiting for the review', updated_at: minutesAgo(1) },
            assignedTasks: [],
          }),
        ],
        [snapshotTask('1', 'in_progress', { owner: 'worker-1' }), snapshotTask('2', 'in_progress', { owner: 'worker-2' })],
      ),
      { now: SNAPSHOT_NOW },
    );
    expect(attention.find((entry) => entry.worker === 'worker-1')?.kind).toBe('dead');
    expect(attention.find((entry) => entry.worker === 'worker-2')?.kind).toBe('blocked');
    expect(attention.some((entry) => entry.worker === 'worker-3')).toBe(false);

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'worker-1')).toMatchObject({ state: 'dead' });
    expect(attention.find((entry) => entry.worker === 'worker-2')?.reason).toBe('needs API decision');
    expect(rowOf(overview, 'worker-2')).toMatchObject({ state: 'waiting', waiting_on: 'needs API decision' });
    expect(rowOf(overview, 'worker-3')).toMatchObject({ state: 'waiting', waiting_on: 'waiting for the review' });
  });

  it('leaves every team state file as it was', async () => {
    writeTeam([workerEntry('digest-a', 1, 'claude'), workerEntry('digest-b', 2, 'codex')]);
    writeStatus('digest-a', { state: 'working', updated_at: ago(60_000) });
    writeStatus('digest-b', { state: 'blocked', reason: 'needs API decision', updated_at: ago(60_000) });
    conversation('digest-a', 'claude', 'digest-session-a');
    workerFile('digest-b', 'provider-failure.json', { schema_version: 1, error: 'rate_limit', at: ago(60_000), launch_attempt_id: ATTEMPT });
    screen('%1', frame('idle-after-fullscreen-renderer.txt'));
    const stateRoot = teamStateRoot(repo, TEAM);
    const before = stateDigest(stateRoot);
    expect(before.length).toBeGreaterThan(0);

    await collectOverview({ cwd: repo, env });

    expect(stateDigest(stateRoot)).toEqual(before);
  });

  it('reads a Codex permission wait from the screen: working while busy, waiting while a choice is open', async () => {
    writeTeam([workerEntry('codex-permission', 1, 'codex')]);
    workerFile('codex-permission', 'provider-state.json', {
      schema_version: 1,
      provider: 'codex',
      source: 'hook',
      launch_attempt_id: ATTEMPT,
      state: 'waiting',
      reason: 'permission',
      updated_at: ago(60_000),
    });

    screen('%1', BUSY_CODEX);
    const busy = await collectOverview({ cwd: repo, env });
    expect(rowOf(busy, 'codex-permission')).toMatchObject({ state: 'working' });

    screen('%1', CODEX_CHOICE);
    const choice = await collectOverview({ cwd: repo, env });
    expect(rowOf(choice, 'codex-permission')).toMatchObject({ state: 'waiting', waiting_on: 'permission' });
  });

  it('reads a provider rate limit as waiting on an idle Claude screen, and as working while the host row is busy', async () => {
    writeTeam([workerEntry('limited', 1, 'claude')]);
    conversation('limited', 'claude', 'claude-19');
    workerFile('limited', 'provider-failure.json', { schema_version: 1, error: 'rate_limit', at: ago(60_000), launch_attempt_id: ATTEMPT });
    hostRows([{ sessionId: 'claude-19', kind: 'interactive', status: 'idle', name: 'limited-host', cwd: repo }]);
    screen('%1', frame('idle-after-fullscreen-renderer.txt'));

    const idle = await collectOverview({ cwd: repo, env });
    expect(rowOf(idle, 'limited')).toMatchObject({ state: 'waiting', waiting_on: 'the provider returned rate_limit' });

    hostRows([{ sessionId: 'claude-19', kind: 'interactive', status: 'busy', name: 'limited-host', cwd: repo }]);
    const hostBusy = await collectOverview({ cwd: repo, env });
    expect(rowOf(hostBusy, 'limited')).toMatchObject({ state: 'working' });

    screen('%1', BUSY_CLAUDE);
    const busy = await collectOverview({ cwd: repo, env });
    expect(rowOf(busy, 'limited')).toMatchObject({ state: 'working' });
  });

  it('lists an idle session with its own blocked mission, and leaves a waiting session out of the also list', async () => {
    writeBlockedMission('idle-20', 'Ship login');
    hostRows([
      { sessionId: 'idle-20', kind: 'interactive', status: 'idle', name: 'a-name', cwd: repo },
      { sessionId: 'wait-20', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'waiting-b', cwd: repo },
    ]);

    const overview = await collectOverview({ cwd: repo, env });
    const text = renderOverviewText(overview, Date.parse(NOW));
    const lines = text.split('\n');
    const also = lines.indexOf('also waiting for you');
    const alsoText = lines.slice(also + 1).join('\n');

    expect(also).toBeGreaterThan(-1);
    expect(lines.some((line) => line.startsWith('  idle') && line.includes('a-name'))).toBe(true);
    expect(overview.items).toContainEqual(expect.objectContaining({ source: 'mission', session_id: 'idle-20', summary: 'Ship login' }));
    expect(alsoText).toContain('      Ship login');
    expect(alsoText).not.toContain('wait-20');
    expect(lines.filter((line) => line.includes('waiting-b'))).toHaveLength(1);
  });

  it('reads a choice on a Claude or Codex screen as waiting in the terminal, and an idle screen as idle', async () => {
    writeTeam([
      workerEntry('claude-choice', 1, 'claude'),
      workerEntry('codex-choice', 2, 'codex'),
      workerEntry('claude-idle', 3, 'claude'),
    ]);
    writeFakeClaude('exit 1');
    screen('%1', frame('fullscreen-renderer.txt'));
    conversation('codex-choice', 'codex', 'codex-choice-21', rollout('task-started', [
      { type: 'event_msg', timestamp: ago(60_000), payload: { type: 'task_started' } },
    ]));
    screen('%2', CODEX_CHOICE);
    screen('%3', frame('idle-after-fullscreen-renderer.txt'));

    const overview = await collectOverview({ cwd: repo, env });

    expect(rowOf(overview, 'claude-choice')).toMatchObject({ state: 'waiting', waiting_on: 'a choice in the terminal' });
    expect(rowOf(overview, 'codex-choice')).toMatchObject({ state: 'waiting', waiting_on: 'a choice in the terminal' });
    expect(rowOf(overview, 'claude-idle')).toMatchObject({ state: 'idle' });
  });
});
