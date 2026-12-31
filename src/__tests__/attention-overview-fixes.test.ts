import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { cdCommand } from '../../scripts/lib/wishlist.mjs';
import { collectOverview, renderOverviewText } from '../features/attention/overview.js';
import { readMissionBoardState } from '../hud/mission-board.js';
import { resolveSessionStatePaths } from '../lib/worktree-paths.js';
import { readLocalTeams, type LocalTeam } from '../team/local-teams.js';
import { readWorkerStatus } from '../team/monitor.js';
import type { TeamConfig, WorkerInfo, WorkerParked, WorkerStatus } from '../team/types.js';

const NOW = '2026-12-18T10:00:00.000Z';
const KEYS = ['PATH', 'OMC_HOME', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'OMC_JEV_LOG_DIR', 'OMC_MIGRATE_LEGACY_STATE'] as const;
const saved = new Map<string, string | undefined>(KEYS.map((key) => [key, process.env[key]]));

/**
 * The transcript reads of the overview, counted. `plan` gives what a read does by its call number: `'hang'` never answers,
 * a number waits that many milliseconds and then reads the file.
 */
const transcriptGate = vi.hoisted(() => ({
  plan: (_call: number): 'hang' | number => 0,
  calls: 0,
  active: 0,
  peak: 0,
}));

vi.mock('../../scripts/lib/transcript-reader.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../scripts/lib/transcript-reader.mjs')>();
  return {
    ...actual,
    readTranscriptTail: async (file: string) => {
      transcriptGate.calls += 1;
      const step = transcriptGate.plan(transcriptGate.calls);
      transcriptGate.active += 1;
      transcriptGate.peak = Math.max(transcriptGate.peak, transcriptGate.active);
      try {
        if (step === 'hang') return await new Promise<never>(() => {});
        await new Promise<void>((resolveWait) => setTimeout(resolveWait, step));
        return await actual.readTranscriptTail(file);
      } finally {
        transcriptGate.active -= 1;
      }
    },
  };
});

vi.mock('../team/local-teams.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team/local-teams.js')>();
  return { ...actual, readLocalTeams: vi.fn(actual.readLocalTeams) };
});

vi.mock('../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team/monitor.js')>();
  return { ...actual, readWorkerStatus: vi.fn(actual.readWorkerStatus) };
});

vi.mock('../hud/mission-board.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hud/mission-board.js')>();
  return { ...actual, readMissionBoardState: vi.fn(actual.readMissionBoardState) };
});

let root: string;
let repo: string;
let home: string;
let bin: string;
let configDir: string;
let env: NodeJS.ProcessEnv;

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

/** A Claude transcript the session reader finds: any project directory under the config directory. */
function writeTranscript(sessionId: string, records: Array<Record<string, unknown>>): void {
  const dir = join(configDir, 'projects', 'fixture');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function answerRecord(sessionId: string, timestamp: string, text: string): Record<string, unknown> {
  return { type: 'assistant', timestamp, sessionId, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

/** Writes one blocked mission of a session where the mission board reads it, under the repository's state root. */
function writeBlockedMission(sessionId: string, name: string): void {
  const path = resolveSessionStatePaths('mission-state', sessionId, repo).sessionScoped;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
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

function workerOf(overrides: Partial<WorkerInfo>): WorkerInfo {
  return {
    name: 'helper',
    index: 1,
    role: 'executor',
    worker_cli: 'claude',
    assigned_tasks: [],
    working_dir: repo,
    launch_attempt_id: 'attempt-1',
    ...overrides,
  };
}

/** A team of one worker. Only the fields the overview reads are set; the rest of the team config is not needed here. */
function teamWith(worker: WorkerInfo): LocalTeam {
  const config = { name: 'crew', workers: [worker] } as unknown as TeamConfig;
  return {
    instance_id: null,
    team_name: 'crew',
    cwd: repo,
    team_state_root: join(root, 'crew-state'),
    created_at: NOW,
    config,
  };
}

function parkedAt(sessionId: string): WorkerParked {
  return {
    pane_id: '%9',
    reason: 'sleep',
    interrupted: false,
    parked_at: NOW,
    conversation: { provider: 'claude', session_id: sessionId, transcript_path: null },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attention-overview-fixes-'));
  repo = join(root, 'repo');
  home = join(root, 'home');
  bin = join(root, 'bin');
  configDir = join(root, 'claude');
  gitInit(repo);
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_STATE_DIR = join(root, 'global');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_JEV_LOG_DIR = join(root, 'jev');
  delete process.env.OMC_MIGRATE_LEGACY_STATE;
  env = { ...process.env, PATH: `${bin}:${saved.get('PATH') ?? ''}`, OMC_ATTENTION: '1' };
  delete env.OMC_OFF_RECORD;
  transcriptGate.plan = () => 0;
  transcriptGate.calls = 0;
  transcriptGate.active = 0;
  transcriptGate.peak = 0;
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

// Point 1: a worker's conversation is chosen as conversationOf chooses it, so the off-record check and the answer follow the
// conversation the read takes, which for a parked worker is the one it was parked with.
describe('overview: the conversation of a worker', () => {
  it('leaves out a parked worker whose resumed conversation is off-record, though its recorded one is not', async () => {
    const id = 'parked-off-0001';
    writeTranscript(id, [answerRecord(id, '2026-12-30T09:01:00.000Z', 'Parked secret')]);
    expect(setOffRecord({ sessionId: id, offRecord: true }, { ...env, OMC_OFF_RECORD: '1' })).toBe(true);
    hostRows([]);

    const worker = workerOf({ parked: parkedAt(id) });
    vi.mocked(readLocalTeams).mockResolvedValueOnce({ teams: [teamWith(worker)], unreadable: [] });
    const shown = await collectOverview({ cwd: repo, env });
    expect(shown.rows[0]).toMatchObject({ kind: 'worker', id: 'crew/helper', last_answer: null });

    vi.mocked(readLocalTeams).mockResolvedValueOnce({ teams: [teamWith(worker)], unreadable: [] });
    const hidden = await collectOverview({ cwd: repo, env, excludeOffRecord: true });
    expect(hidden.rows).toHaveLength(0);
    expect(hidden.hidden_off_record).toBe(1);
    expect(renderOverviewText(hidden)).not.toContain('Parked secret');
  });
});

// Point 2: with excludeOffRecord the host items of the host rows left out go as well, the ones without a session id too.
describe('overview: items of host rows left out', () => {
  it('leaves out the host items of rows without a full id or with no id, and keeps the other items', async () => {
    hostRows([
      { id: 'short-1', kind: 'background', status: 'waiting', waitingFor: 'input needed', name: 'short-secret', cwd: repo },
      { status: 'waiting', waitingFor: 'input needed', name: 'nameless-secret', cwd: repo },
      { sessionId: 'visible-1', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'visible', cwd: repo },
    ]);

    const shown = await collectOverview({ cwd: repo, env });
    expect(shown.items.map((item) => item.summary).sort()).toEqual(['nameless-secret', 'short-secret', 'visible']);

    const hidden = await collectOverview({ cwd: repo, env, excludeOffRecord: true });
    expect(hidden.items.map((item) => item.summary)).toEqual(['visible']);
    const text = renderOverviewText(hidden);
    expect(text).not.toContain('short-secret');
    expect(text).not.toContain('nameless-secret');
  });
});

// Point 3: at most six reads at once, and the 1500 ms limit runs from the start of each read.
describe('overview: reads', () => {
  it('runs at most six transcript reads at once', async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `busy-${index}-0001`);
    ids.forEach((id, index) => writeTranscript(id, [answerRecord(id, '2026-12-30T09:01:00.000Z', `Answer ${index}`)]));
    hostRows(ids.map((id, index) => ({ sessionId: id, kind: 'interactive', status: 'idle', name: `row-${index}`, cwd: repo })));
    transcriptGate.plan = () => 30;

    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows).toHaveLength(8);
    expect(overview.rows.every((row) => row.last_answer !== null)).toBe(true);
    expect(transcriptGate.calls).toBe(8);
    expect(transcriptGate.peak).toBe(6);
  });

  it('gives a read that waited for a slot its own 1500 ms, counted from its start', async () => {
    const ids = Array.from({ length: 7 }, (_, index) => `lim-${index}-0001`);
    ids.forEach((id, index) => writeTranscript(id, [answerRecord(id, '2026-12-30T09:01:00.000Z', `Answer ${index}`)]));
    hostRows(ids.map((id, index) => ({ sessionId: id, kind: 'interactive', status: 'idle', name: `row-${index}`, cwd: repo })));
    // The first six reads never answer and give up at 1500 ms; the seventh starts then and answers after 1000 ms, which is
    // inside its own limit but past the 1500 ms counted from when it was asked.
    transcriptGate.plan = (call) => (call <= 6 ? 'hang' : 1000);

    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows).toHaveLength(7);
    expect(overview.rows.filter((row) => row.last_answer !== null)).toHaveLength(1);
  }, 15_000);
});

// Point 4: a status reason that is not text is not read as one.
describe('overview: the reason of a blocked worker', () => {
  it('gives a blocked worker whose reason is not text the reason of a missing one', async () => {
    hostRows([]);
    vi.mocked(readLocalTeams).mockResolvedValueOnce({ teams: [teamWith(workerOf({}))], unreadable: [] });
    vi.mocked(readWorkerStatus).mockResolvedValueOnce({ state: 'blocked', updated_at: NOW, reason: 5 } as unknown as WorkerStatus);

    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]).toMatchObject({
      kind: 'worker',
      state: 'waiting',
      waiting_on: 'the worker reported blocked without a reason',
    });
  });

  it('gives a blocked worker with a text reason that reason', async () => {
    hostRows([]);
    vi.mocked(readLocalTeams).mockResolvedValueOnce({ teams: [teamWith(workerOf({}))], unreadable: [] });
    vi.mocked(readWorkerStatus).mockResolvedValueOnce({ state: 'failed', updated_at: NOW, reason: 'tests red' });

    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]).toMatchObject({ state: 'waiting', waiting_on: 'tests red' });
  });
});

// Point 5: the overview reads the missions without copying a legacy file; other callers of readMissionBoardState do.
describe('missions: the legacy file', () => {
  it('copies the legacy file into the session only when the read does not opt out', () => {
    process.env.OMC_MIGRATE_LEGACY_STATE = '1';
    const sessionId = 'legacy-sess-1';
    const paths = resolveSessionStatePaths('mission-state', sessionId, repo);
    mkdirSync(dirname(paths.legacy), { recursive: true });
    writeFileSync(paths.legacy, JSON.stringify({ updatedAt: NOW, missions: [] }));

    expect(readMissionBoardState(repo, sessionId, { migrateLegacy: false })).toBeNull();
    expect(existsSync(paths.sessionScoped)).toBe(false);

    expect(readMissionBoardState(repo, sessionId)).toEqual({ updatedAt: NOW, missions: [] });
    expect(existsSync(paths.sessionScoped)).toBe(true);
  });

  it('reads the missions of the overview without the migration', async () => {
    writeBlockedMission('ship-1', 'Ship login');
    hostRows([{ sessionId: 'ship-1', kind: 'interactive', status: 'busy', name: 'ship', cwd: repo }]);

    const overview = await collectOverview({ cwd: home, env });
    expect(overview.items.some((item) => item.source === 'mission' && item.session_id === 'ship-1')).toBe(true);
    const calls = vi.mocked(readMissionBoardState).mock.calls.filter(([, sessionId]) => sessionId === 'ship-1');
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[2]).toEqual({ migrateLegacy: false });
  });
});

// Point 6: on win32 every single quote PowerShell reads is doubled, the typographic ones too.
describe('cdCommand on win32', () => {
  it('doubles the ASCII apostrophe and the curly single quotes', () => {
    const directory = "C:\\Users\\O'Neil‘a’b‚c‛d";
    expect(cdCommand(directory, 'omc ultragoal status', 'win32')).toBe(
      "cd 'C:\\Users\\O''Neil‘‘a’’b‚‚c‛‛d'; omc ultragoal status",
    );
  });
});
