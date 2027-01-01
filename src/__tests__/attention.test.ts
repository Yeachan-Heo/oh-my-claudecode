import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendJsonLine,
  bootTimeNow,
  hostnameNow,
  machineIdNow,
  pidNamespaceNow,
  recoverIndexPath,
  sessionDir,
} from '../../scripts/lib/session-recover.mjs';
import { wishesPath } from '../../scripts/lib/wishlist.mjs';
import { attentionCommand, attentionReply } from '../cli/commands/attention.js';
import { recoverDismissCommand } from '../cli/commands/recover.js';
import {
  attentionCachePath,
  claimAttentionRefresh,
  collectAttention,
  hostInvocation,
  readAttentionForHud,
  writeAttentionCache,
  type AttentionItem,
} from '../features/attention/index.js';
import { sendToPane } from '../features/rate-limit-wait/tmux-detector.js';
import { renderAttention } from '../hud/elements/attention.js';
import { getOmcRoot, resolveSessionStatePaths } from '../lib/worktree-paths.js';
import { loadAllMappings, type SessionMapping } from '../notifications/session-registry.js';
import { ultragoalGoalsPath } from '../ultragoal/artifacts.js';

vi.mock('../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/rate-limit-wait/tmux-detector.js')>();
  return { ...actual, capturePaneContent: vi.fn(() => '─'.repeat(40) + '\n❯ \n' + '─'.repeat(40) + '\n'), providerRunningInPaneAsync: vi.fn(async (): Promise<boolean | null> => true), sendToPane: vi.fn(() => true) };
});

vi.mock('../notifications/session-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notifications/session-registry.js')>();
  return { ...actual, loadAllMappings: vi.fn((): SessionMapping[] => []) };
});

vi.mock('../notifications/reply-listener.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notifications/reply-listener.js')>();
  return {
    ...actual,
    buildDaemonConfig: vi.fn(async () => ({ includePrefix: false, maxMessageLength: 500 })),
  };
});

const NOW = '2026-12-18T10:00:00.000Z';
const originalPath = process.env.PATH ?? '';

let root: string;
let repo: string;
let bin: string;
let env: NodeJS.ProcessEnv;
const originalOmcHome = process.env.OMC_HOME;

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

function writeUltragoalPlan(goals: Record<string, unknown>[]): void {
  const path = ultragoalGoalsPath(repo);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ version: 1, createdAt: NOW, updatedAt: NOW, briefPath: 'brief.md', goalsPath: path, ledgerPath: 'ledger.jsonl', goals }),
  );
}

/** Writes one mission per status for a session, in the state file the mission board reads. */
function writeMissions(sessionId: string, statuses: Array<'blocked' | 'running'>): void {
  const path = resolveSessionStatePaths('mission-state', sessionId, repo).sessionScoped;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      updatedAt: NOW,
      missions: statuses.map((status, index) => ({
        id: `session:${sessionId}:ultrawork:${index}`,
        source: 'session',
        name: `${sessionId} ${status} ${index}`,
        objective: 'Build the thing',
        createdAt: NOW,
        updatedAt: NOW,
        status,
        workerCount: 1,
        taskCounts: {
          total: 1,
          pending: 0,
          blocked: status === 'blocked' ? 1 : 0,
          inProgress: status === 'running' ? 1 : 0,
          completed: 0,
          failed: 0,
        },
        agents: [],
        timeline: [],
      })),
    }),
  );
}

function mapping(sessionId: string, tmuxPaneId: string): SessionMapping {
  return {
    platform: 'telegram',
    messageId: 'm1',
    sessionId,
    tmuxPaneId,
    tmuxSessionName: 'main',
    event: 'session-idle',
    createdAt: NOW,
  };
}

function item(overrides: Partial<AttentionItem>): AttentionItem {
  return {
    source: 'host',
    kind: 'permission',
    severity: 'high',
    waiting_on: 'user',
    session_id: 's1',
    location: '/r/.git',
    started_at: null,
    summary: '',
    recommended_action: 'claude attach s1',
    operator_question: null,
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attention-'));
  repo = join(root, 'r');
  bin = join(root, 'bin');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  mkdirSync(bin);
  execFileSync('git', ['init', '-q', repo]);
  process.env.OMC_HOME = join(root, 'home');
  env = { ...process.env, PATH: `${bin}:${originalPath}`, OMC_ATTENTION: '1', OMC_STATE_DIR: join(root, 'global') };
  vi.mocked(loadAllMappings).mockReturnValue([]);
  vi.mocked(sendToPane).mockClear();
});

afterEach(() => {
  if (originalOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = originalOmcHome;
  rmSync(root, { recursive: true, force: true });
});

describe('omc attention: host sessions', () => {
  it('lists the sessions that wait for a person, most severe first, in one location', async () => {
    hostRows([
      { sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo },
      { sessionId: 'B', id: 'b7', kind: 'background', state: 'blocked', cwd: join(repo, 'sub') },
      { sessionId: 'C', kind: 'interactive', status: 'busy', cwd: repo },
    ]);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.host).toBe('ok');
    expect(result.items.map((entry) => [entry.session_id, entry.kind, entry.severity])).toEqual([
      ['A', 'permission', 'high'],
      ['B', 'blocked', 'medium'],
    ]);
    expect(new Set(result.items.map((entry) => entry.location))).toEqual(new Set([realpathSync(join(repo, '.git'))]));
    expect(result.items[0]).toMatchObject({ waiting_on: 'user', operator_question: null, recommended_action: 'answer in the session terminal' });
    expect(result.items[1].recommended_action).toBe('claude attach b7');
  });

  it('keeps the OMC items and reports host unavailable when the host command exits 1', async () => {
    writeFakeClaude('echo boom >&2\nexit 1');
    writeUltragoalPlan([
      { id: 'g1', title: 'Ship it', objective: 'ship', status: 'review_blocked', attempt: 1, createdAt: NOW, updatedAt: NOW, reviewBlockedAt: NOW, failureReason: 'tests red' },
    ]);

    const result = await attentionCommand({ json: true }, { cwd: repo, env });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { host: string; items: AttentionItem[] };
    expect(parsed.host).toBe('unavailable');
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].source).toBe('ultragoal');
  });

  it('reports host timeout within the 2 s limit', async () => {
    writeFakeClaude('exec sleep 5');

    const started = Date.now();
    const result = await collectAttention({ cwd: repo, env });

    expect(result.host).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(3000);
  }, 10_000);
});

describe('omc attention: OMC sources', () => {
  it('lists a review_blocked ultragoal goal as a decision', async () => {
    hostRows([]);
    writeUltragoalPlan([
      { id: 'g1', title: 'Ship it', objective: 'ship', status: 'review_blocked', attempt: 1, createdAt: NOW, updatedAt: NOW, reviewBlockedAt: NOW, failureReason: 'tests red' },
      { id: 'g2', title: 'Later', objective: 'later', status: 'pending', attempt: 0, createdAt: NOW, updatedAt: NOW },
    ]);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      source: 'ultragoal',
      kind: 'decision',
      severity: 'medium',
      session_id: null,
      summary: 'Ship it',
      recommended_action: 'omc ultragoal status',
      operator_question: 'tests red',
    });
  });

  it('lists a blocked mission as a worker-blocked item of its session, attached by the short id', async () => {
    hostRows([{ sessionId: 'A', id: 'a1', kind: 'background', status: 'busy', cwd: repo }]);
    writeMissions('A', ['blocked']);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      source: 'mission',
      kind: 'worker-blocked',
      severity: 'medium',
      session_id: 'A',
      recommended_action: 'claude attach a1',
    });
  });

  it('lists every blocked mission, also while two sessions run missions', async () => {
    hostRows([
      { sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo },
      { sessionId: 'B', kind: 'interactive', status: 'busy', cwd: repo },
      { sessionId: 'C', kind: 'interactive', status: 'busy', cwd: repo },
    ]);
    writeMissions('A', ['running']);
    writeMissions('B', ['running']);
    writeMissions('C', ['blocked', 'blocked', 'blocked']);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.items.map((entry) => [entry.source, entry.session_id])).toEqual([
      ['mission', 'C'],
      ['mission', 'C'],
      ['mission', 'C'],
    ]);
  });

  it('drops the missions of a session the host no longer lists', async () => {
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo }]);
    writeMissions('GONE', ['blocked']);

    expect((await collectAttention({ cwd: repo, env })).items).toEqual([]);
  });

  it('keeps the blocked missions while the host does not answer, noting that their session was not checked', async () => {
    writeFakeClaude('exit 1');
    writeMissions('A', ['blocked', 'running']);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.host).toBe('unavailable');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      source: 'mission',
      kind: 'worker-blocked',
      session_id: 'A',
      recommended_action: 'answer in the session terminal',
    });
    expect(result.items[0].summary).toContain('session liveness not checked: host unavailable');
  });

  it('prints the note that a session was not checked in the text output', async () => {
    writeFakeClaude('exit 1');
    writeMissions('A', ['blocked']);

    const result = await attentionCommand({}, { cwd: repo, env });

    expect(result.stdout).toContain('session liveness not checked: host unavailable');
  });

  it('answers a blocked mission of an interactive session in its terminal, never by claude attach', async () => {
    hostRows([{ sessionId: 'I', id: 'i1', kind: 'interactive', status: 'busy', cwd: repo }]);
    writeMissions('I', ['blocked']);

    const result = await collectAttention({ cwd: repo, env });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ source: 'mission', session_id: 'I', recommended_action: 'answer in the session terminal' });
  });

  it('recommends a reply only where the session waits for an answer, and attaches by the short id', async () => {
    hostRows([
      { sessionId: 'P', id: 'p1', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo },
      { sessionId: 'Q', id: 'q1', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: repo },
      { sessionId: 'R', id: 'r1', kind: 'background', state: 'blocked', cwd: repo },
    ]);

    const result = await collectAttention({ cwd: repo, env, hasPanel: () => true });

    expect(Object.fromEntries(result.items.map((entry) => [entry.session_id, entry.recommended_action]))).toEqual({
      P: 'answer in the session terminal',
      Q: 'omc attention reply Q <text>',
      R: 'claude attach r1',
    });
  });

  it('keeps the sessions of other directories only with all', async () => {
    const other = join(root, 'other');
    mkdirSync(other);
    execFileSync('git', ['init', '-q', other]);
    hostRows([
      { sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: repo },
      { sessionId: 'X', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: other },
    ]);

    expect((await collectAttention({ cwd: repo, env })).items.map((entry) => entry.session_id)).toEqual(['A']);
    expect((await collectAttention({ cwd: repo, env, all: true })).items.map((entry) => entry.session_id).sort()).toEqual([
      'A',
      'X',
    ]);
  });

  it('launches the host command the way the repo launches claude on each platform', () => {
    expect(hostInvocation('linux')).toMatchObject({ command: 'claude', args: ['agents', '--json', '--all'], windowsVerbatimArguments: false });
    const windows = hostInvocation('win32');
    expect(windows.windowsVerbatimArguments).toBe(true);
    expect(windows.args.join(' ')).toContain('claude agents --json --all');
  });
});

describe('omc attention: interrupted sessions', () => {
  /** A session the hooks recorded (OMC_RECOVER=1) with a claude host that is gone; `turn` is the state the Stop hook left. */
  function writeRecoverState(sessionId: string, turn: 'started' | 'ended'): void {
    const omcRoot = getOmcRoot(repo);
    const dir = sessionDir(omcRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'recover.json'),
      JSON.stringify({
        cwd: repo,
        transcript_path: null,
        bootTime: bootTimeNow(),
        machineId: machineIdNow(),
        hostname: hostnameNow(),
        pidNamespace: pidNamespaceNow(),
        hostPid: 999999999,
        hostStart: 'Mon Jan  1 00:00:00 2024',
        hostUnreadable: false,
      }),
    );
    writeFileSync(join(dir, 'turn.json'), JSON.stringify({ state: turn, ts: NOW }));
    appendJsonLine(recoverIndexPath(join(root, 'global')), { projectRoot: repo, omcRoot, ts: NOW });
  }

  it('lists a session whose turn was running when its host went, and not one whose turn ended', async () => {
    hostRows([]);
    writeRecoverState('K', 'started');
    writeRecoverState('E', 'ended');

    const result = await collectAttention({ cwd: repo, env });

    expect(result.items.map((entry) => [entry.session_id, entry.source, entry.kind])).toEqual([['K', 'recover', 'interrupted']]);
    expect(result.items[0].recommended_action).toBe('omc recover');
  });

  it('leaves out an interruption that was dismissed, until the offers file cannot be read', async () => {
    hostRows([]);
    writeRecoverState('K', 'started');
    writeRecoverState('L', 'started');
    const globalRoot = join(root, 'global');
    const listed = async () => (await collectAttention({ cwd: repo, env })).items.map((entry) => entry.session_id).sort();
    expect(await listed()).toEqual(['K', 'L']);

    expect(await recoverDismissCommand(['K'], { globalRoot }, () => {})).toBe(0);
    expect(await listed()).toEqual(['L']);

    writeFileSync(join(globalRoot, 'recover', 'offers.json'), 'not json');
    expect(await listed()).toEqual(['K', 'L']);
  });
});

describe('omc attention reply', () => {
  it('sends the reply into the panel of a session that has one', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo }]);

    const result = await attentionReply('A', 'yes', { env });

    expect(result.code).toBe(0);
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith('%7', 'yes', true);
  });

  it('exits 1 and names claude attach by the short id when the session has no panel', async () => {
    hostRows([{ sessionId: 'B', id: 'b7', kind: 'background', status: 'busy', cwd: repo }]);

    const result = await attentionReply('B', 'yes', { env });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('claude attach b7');
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('exits 1 and sends nothing while OMC_ATTENTION is off', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);

    const result = await attentionReply('A', 'yes', { env: { ...env, OMC_ATTENTION: '0' } });

    expect(result.code).toBe(1);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('exits 1 when the pane does not take the reply', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo }]);
    vi.mocked(sendToPane).mockReturnValueOnce(false);

    const result = await attentionReply('A', 'yes', { env });

    expect(result.code).toBe(1);
    expect(sendToPane).toHaveBeenCalledTimes(1);
  });

  it('exits 1 for an empty reply without sending anything', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);

    const result = await attentionReply('A', '   ', { env });

    expect(result.code).toBe(1);
    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe('omc attention reply: target and consent', () => {
  it('replies through the newest mapping of a session', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([{ ...mapping('A', '%1'), event: 'session-start' }, mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo }]);

    const result = await attentionReply('A', 'yes', { env });

    expect(result.code).toBe(0);
    expect(sendToPane).toHaveBeenCalledTimes(1);
    expect(sendToPane).toHaveBeenCalledWith('%7', 'yes', true);
  });

  it('sends nothing into a session with an open dialog', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'dialog open', cwd: repo }]);

    const result = await attentionReply('A', 'yes', { env });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('dialog open');
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('sends nothing into a session that waits for a permission', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }]);

    const result = await attentionReply('A', 'no', { env });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('permission prompt');
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('sends nothing when the host cannot say what the session waits for', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    writeFakeClaude('exit 1');

    const result = await attentionReply('A', 'no', { env });

    expect(result.code).toBe(1);
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('sends the answer to a session that waits for input', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: repo }]);

    const result = await attentionReply('A', 'postgres', { env });

    expect(result.code).toBe(0);
    expect(sendToPane).toHaveBeenCalledWith('%7', 'postgres', true);
  });

  it('records an approval answer as its decision and never types it into the pane', async () => {
    const runsRoot = join(root, 'runs');
    mkdirSync(join(runsRoot, 'run-1'), { recursive: true });
    vi.mocked(loadAllMappings).mockReturnValue([
      { ...mapping('A', '%7'), approvalRef: { runsRoot, runId: 'run-1', activationId: 'act-1' } },
    ]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: repo }]);

    const result = await attentionReply('A', 'no', { env });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Recorded denied');
    expect(JSON.parse(readFileSync(join(runsRoot, 'run-1', 'approvals', 'decisions', 'act-1.json'), 'utf8')).decision).toBe('denied');
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it('tells a reply that is not a decision from a decision that could not be written', async () => {
    const runsRoot = join(root, 'runs');
    mkdirSync(join(runsRoot, 'run-1'), { recursive: true });
    vi.mocked(loadAllMappings).mockReturnValue([
      { ...mapping('A', '%7'), approvalRef: { runsRoot, runId: 'run-1', activationId: 'act-1' } },
    ]);

    const unclear = await attentionReply('A', 'maybe?', { env });
    expect(unclear.code).toBe(1);
    expect(unclear.stdout).toContain('not a decision');

    expect((await attentionReply('A', 'yes', { env })).code).toBe(0);
    const again = await attentionReply('A', 'no', { env });
    expect(again.code).toBe(1);
    expect(again.stdout).toContain('could not be written');
    expect(again.stdout).not.toContain('not a decision');
  });

  it('refuses a reply when the host answers and does not list the session', async () => {
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([]);

    const result = await attentionReply('A', 'yes', { env });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('does not list session A');
    expect(sendToPane).not.toHaveBeenCalled();
  });
});

describe('omc attention switch and HUD cache', () => {
  it('lists the queue without OMC_ATTENTION, while the HUD gets no state and no reply is offered', async () => {
    const off: NodeJS.ProcessEnv = { ...env };
    delete off.OMC_ATTENTION;
    vi.mocked(loadAllMappings).mockReturnValue([mapping('A', '%7')]);
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'input needed', cwd: repo }]);
    await attentionCommand({ refreshCache: true }, { cwd: repo, env });

    const result = await attentionCommand({}, { cwd: repo, env: off });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('A');
    expect(result.stdout).not.toContain('omc attention reply');
    expect(readAttentionForHud(off, repo)).toBeNull();
    expect(readAttentionForHud(env, repo)?.items).toHaveLength(1);
  });

  it('states in one sentence that a host with an unknown answer lists no sessions, and keeps the OMC items', async () => {
    writeFakeClaude(`echo '{"unexpected": true}'`);
    writeUltragoalPlan([
      { id: 'g1', title: 'Ship it', objective: 'ship', status: 'review_blocked', attempt: 1, createdAt: NOW, updatedAt: NOW, reviewBlockedAt: NOW, failureReason: 'tests red' },
    ]);

    const result = await attentionCommand({}, { cwd: repo, env });
    const collected = await collectAttention({ cwd: repo, env });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('claude agents gave no session list');
    expect(collected.host).toBe('unavailable');
    expect(collected.items.map((entry) => entry.source)).toEqual(['ultragoal']);
  });

  it('writes the cache the HUD reads when refreshed', async () => {
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }]);

    const result = await attentionCommand({ refreshCache: true }, { cwd: repo, env });
    const cache = readAttentionForHud(env, repo);

    expect(result.code).toBe(0);
    expect(cache?.items.map((entry) => entry.session_id)).toEqual(['A']);
    expect(typeof cache?.generatedAt).toBe('string');
    expect(JSON.parse(readFileSync(attentionCachePath(repo), 'utf8')).host).toBe('ok');
  });

  it('keeps the cache of each directory apart, so a HUD shows only the items of its own directory', () => {
    const other = join(root, 'other');
    mkdirSync(other);
    execFileSync('git', ['init', '-q', other]);
    writeAttentionCache({ host: 'ok', items: [item({ session_id: 'A' })], wishes: [], asks: [] }, repo);
    writeAttentionCache({ host: 'ok', items: [item({ session_id: 'B' })], wishes: [], asks: [] }, other);

    expect(readAttentionForHud(env, repo)?.items.map((entry) => entry.session_id)).toEqual(['A']);
    expect(readAttentionForHud(env, other)?.items.map((entry) => entry.session_id)).toEqual(['B']);
  });

  it('lets one refresh start per directory within the refresh window', () => {
    expect(claimAttentionRefresh(repo)).toBe(true);
    expect(claimAttentionRefresh(repo)).toBe(false);
    expect(claimAttentionRefresh(join(repo, 'sub'))).toBe(true);
  });

  it('keeps a stamp a fraction of a millisecond ahead of the clock inside the window', () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(claimAttentionRefresh(repo)).toBe(true);
      const stamp = `${attentionCachePath(repo)}.refresh`;
      const ahead = (now + 0.5) / 1000;
      utimesSync(stamp, ahead, ahead);
      expect(claimAttentionRefresh(repo)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('starts a refresh again once the window has run out, and when the stamp lies in the future', () => {
    expect(claimAttentionRefresh(repo)).toBe(true);
    const stamp = `${attentionCachePath(repo)}.refresh`;
    const at = (ms: number) => new Date(Date.now() + ms);
    utimesSync(stamp, at(-9_000), at(-9_000));
    expect(claimAttentionRefresh(repo)).toBe(false);
    utimesSync(stamp, at(-11_000), at(-11_000));
    expect(claimAttentionRefresh(repo)).toBe(true);
    utimesSync(stamp, at(60_000), at(60_000));
    expect(claimAttentionRefresh(repo)).toBe(true);
  });

  it('answers false instead of throwing when the state root cannot be written', () => {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    process.env.OMC_HOME = join(blocker, 'home');

    expect(() => claimAttentionRefresh(repo)).not.toThrow();
    expect(claimAttentionRefresh(repo)).toBe(false);
  });

  it('gives the HUD no cache once the cache is older than a minute', () => {
    writeAttentionCache({ host: 'ok', items: [item({ session_id: 'OLD' })], wishes: [], asks: [] }, repo, new Date(Date.now() - 120_000));
    expect(readAttentionForHud(env, repo)).toBeNull();

    writeAttentionCache({ host: 'ok', items: [item({ session_id: 'NEW' })], wishes: [], asks: [] }, repo);
    expect(readAttentionForHud(env, repo)?.items.map((entry) => entry.session_id)).toEqual(['NEW']);
  });
});

describe('omc attention: wish section', () => {
  it('keeps the queue when the wish file cannot be read', async () => {
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }]);
    mkdirSync(wishesPath(getOmcRoot(repo)), { recursive: true });

    const result = await collectAttention({ cwd: repo, env: { ...env, OMC_WISHLIST: '1' } });

    expect(result.items.map((entry) => entry.session_id)).toEqual(['A']);
    expect(result.wishes).toEqual([]);
  });
});

describe('HUD attention cache', () => {
  it('reads a cache written before the wish section as having no wishes', () => {
    mkdirSync(dirname(attentionCachePath(repo)), { recursive: true });
    // generatedAt is the current time: the HUD shows no cache older than a minute
    const written = { generatedAt: new Date().toISOString(), cwd: repo, host: 'ok', items: [] };
    writeFileSync(attentionCachePath(repo), JSON.stringify(written));

    const cache = readAttentionForHud({ OMC_ATTENTION: '1' } as NodeJS.ProcessEnv, repo);

    expect(cache?.items).toEqual([]);
    expect(cache?.wishes).toEqual([]);
  });
});

describe('HUD attention element', () => {
  it('renders the count and the first items', () => {
    const line = renderAttention({
      generatedAt: NOW,
      cwd: repo,
      host: 'ok',
      items: [item({ session_id: 's1', kind: 'permission' }), item({ session_id: 's2', kind: 'blocked', severity: 'medium' })],
      wishes: [],
      asks: [],
    });

    expect(line).toContain('ATTN 2');
    expect(line).toContain('s1 permission');
  });

  it('renders nothing without items', () => {
    expect(renderAttention(null)).toBeNull();
    expect(renderAttention({ generatedAt: NOW, cwd: repo, host: 'ok', items: [], wishes: [], asks: [] })).toBeNull();
  });
});
