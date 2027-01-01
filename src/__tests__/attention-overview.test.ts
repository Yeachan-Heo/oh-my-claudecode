import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { captureAsk, cdCommand, openAsks, sharedProjectDir, stampAskOwner } from '../../scripts/lib/wishlist.mjs';
import { recordWorkRef } from '../../scripts/lib/work-refs.mjs';
import { attentionCommand, renderAttentionText } from '../cli/commands/attention.js';
import { collectAttention, HOST_NOTICE, type AttentionItem, type HostRead } from '../features/attention/index.js';
import {
  attentionItemLines,
  clipOverview,
  collectOverview,
  renderOverviewText,
  type Overview,
  type OverviewRow,
} from '../features/attention/overview.js';
import { getOmcRoot, getWorktreeRoot, resolveSessionStatePaths, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { askLaterTool } from '../tools/wish-tools.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { ultragoalGoalsPath } from '../ultragoal/artifacts.js';

const NOW = '2026-12-18T10:00:00.000Z';
const OLD = '2020-01-01T00:00:00.000Z';
const KEYS = ['PATH', 'OMC_HOME', 'OMC_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'OMC_JEV_LOG_DIR'] as const;
const saved = new Map<string, string | undefined>(KEYS.map((key) => [key, process.env[key]]));

let root: string;
let repo: string;
let other: string;
let home: string;
let bin: string;
let configDir: string;
let jevDir: string;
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

function userRecord(sessionId: string, timestamp: string, text: string): Record<string, unknown> {
  return { type: 'user', timestamp, sessionId, message: { role: 'user', content: text } };
}

function answerRecord(sessionId: string, timestamp: string, text: string): Record<string, unknown> {
  return { type: 'assistant', timestamp, sessionId, message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

function toolRecord(sessionId: string, timestamp: string, index: number): Record<string, unknown> {
  return {
    type: 'assistant',
    timestamp,
    sessionId,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `tool-${index}`, name: 'Bash', input: { command: 'ls' } }] },
  };
}

function writeUltragoalPlan(goals: Record<string, unknown>[]): void {
  const path = ultragoalGoalsPath(repo);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ version: 1, createdAt: NOW, updatedAt: NOW, briefPath: 'brief.md', goalsPath: path, ledgerPath: 'ledger.jsonl', goals }),
  );
}

/** Writes one blocked mission of a session in the state file the mission board reads, under the repository's state root. */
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

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'attention-overview-'));
  repo = join(root, 'repo');
  other = join(root, 'other');
  home = join(root, 'home');
  bin = join(root, 'bin');
  configDir = join(root, 'claude');
  jevDir = join(root, 'jev');
  gitInit(repo);
  gitInit(other);
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_STATE_DIR = join(root, 'global');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_JEV_LOG_DIR = jevDir;
  env = { ...process.env, PATH: `${bin}:${saved.get('PATH') ?? ''}`, OMC_ATTENTION: '1' };
  delete env.OMC_OFF_RECORD;
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('cdCommand', () => {
  it('quotes a directory with a space and joins with &&', () => {
    expect(cdCommand('/tmp/a b', 'omc ultragoal status', 'linux')).toBe("cd '/tmp/a b' && omc ultragoal status");
  });

  it('escapes an apostrophe the POSIX way', () => {
    expect(cdCommand("/tmp/it's", 'omc ultragoal status', 'linux')).toBe("cd '/tmp/it'\\''s' && omc ultragoal status");
  });

  it('leaves a plain directory unquoted', () => {
    expect(cdCommand('/tmp/a', 'omc ultragoal status', 'linux')).toBe('cd /tmp/a && omc ultragoal status');
  });

  it('uses ; on win32 and doubles the apostrophe', () => {
    expect(cdCommand("C:\\Users\\O'Neil", 'omc ultragoal status', 'win32')).toBe(
      "cd 'C:\\Users\\O''Neil'; omc ultragoal status",
    );
  });
});

describe('collectAttention without the overview options', () => {
  it('returns exactly the keys it returned before', async () => {
    hostRows([]);
    const result = await collectAttention({ cwd: repo, env });
    expect(Object.keys(result).sort()).toEqual(['asks', 'host', 'items', 'wishes']);
  });

  it('takes the host read it is given and does not ask the host again', async () => {
    writeFakeClaude('exit 1');
    const hostRead: HostRead = {
      host: 'ok',
      rows: [{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }],
    };
    const result = await collectAttention({ cwd: repo, env, hostRead });
    expect(result.host).toBe('ok');
    expect(result.items.map((entry) => entry.session_id)).toEqual(['A']);
  });
});

describe('collectOverview: host sessions', () => {
  it('gives each session its state and one group per repository', async () => {
    hostRows([
      { sessionId: 'busy-1', kind: 'interactive', status: 'busy', name: 'busy', cwd: repo },
      { sessionId: 'idle-1', kind: 'interactive', status: 'idle', name: 'idle', cwd: other },
      { sessionId: 'wait-1', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'wait', cwd: repo },
    ]);
    const overview = await collectOverview({ cwd: repo, env });
    const byName = new Map(overview.rows.map((row) => [row.name, row]));
    expect(byName.get('busy')?.state).toBe('working');
    expect(byName.get('idle')?.state).toBe('idle');
    expect(byName.get('wait')).toMatchObject({ state: 'waiting', waiting_on: 'permission prompt' });
    expect(new Set(overview.rows.map((row) => row.group)).size).toBe(2);
    expect(overview.rows[0]?.state).toBe('waiting');
  });

  it('gives two worktrees of one repository two groups', async () => {
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(root, 'worktree');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', worktree]);
    hostRows([
      { sessionId: 'main-1', kind: 'interactive', status: 'idle', name: 'main', cwd: repo },
      { sessionId: 'wt-1', kind: 'interactive', status: 'idle', name: 'wt', cwd: worktree },
    ]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(new Set(overview.rows.map((row) => row.group)).size).toBe(2);
  });

  it('maps failed to dead, whatever the status says', async () => {
    hostRows([{ sessionId: 'd-1', kind: 'interactive', status: 'busy', state: 'failed', pid: 4242, name: 'dead', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]?.state).toBe('dead');
  });

  it('takes since from the last user entry of a working session and gives the last answer', async () => {
    writeTranscript('work-1', [
      userRecord('work-1', '2026-12-30T09:00:00.000Z', 'Run it'),
      answerRecord('work-1', '2026-12-30T09:01:00.000Z', 'Done.'),
      ...Array.from({ length: 30 }, (_, index) => toolRecord('work-1', '2026-12-30T09:02:00.000Z', index)),
    ]);
    hostRows([{ sessionId: 'work-1', kind: 'interactive', status: 'busy', name: 'work', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]).toMatchObject({
      state: 'working',
      since: '2026-12-30T09:00:00.000Z',
      last_answer: 'Done.',
      last_answer_source: 'transcript',
    });
  });

  it('gives a session the work number of its record', async () => {
    recordWorkRef({ sessionId: 'work-45', cwd: repo, pid: process.pid, ref: { number: 45, repo: 'shop', intent: 'work', source: 'prompt' } });
    hostRows([{ sessionId: 'work-45', kind: 'interactive', status: 'busy', name: 'work', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]?.refs).toEqual([45]);
  });

  it('gives no work number to a session that only mentions the number', async () => {
    recordWorkRef({ sessionId: 'mention-45', cwd: repo, pid: process.pid, ref: { number: 45, repo: 'shop', intent: 'mention', source: 'prompt' } });
    hostRows([{ sessionId: 'mention-45', kind: 'interactive', status: 'busy', name: 'mention', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows[0]?.refs).toEqual([]);
  });

  it('keeps an off-record session but gives it no answer; excludeOffRecord drops it and counts it', async () => {
    const id = 'off-session-0001';
    writeTranscript(id, [answerRecord(id, '2026-12-30T09:01:00.000Z', 'Secret answer')]);
    hostRows([{ sessionId: id, kind: 'interactive', status: 'idle', name: 'secret-name', cwd: repo }]);
    expect(setOffRecord({ sessionId: id, offRecord: true }, { ...env, OMC_OFF_RECORD: '1' })).toBe(true);

    const shown = await collectOverview({ cwd: repo, env });
    expect(shown.rows[0]).toMatchObject({ name: 'secret-name', last_answer: null });

    const hidden = await collectOverview({ cwd: repo, env, excludeOffRecord: true });
    expect(hidden.rows).toHaveLength(0);
    expect(hidden.hidden_off_record).toBe(1);
    const text = renderOverviewText(hidden);
    expect(text).not.toContain(id);
    expect(text).not.toContain('secret-name');
    expect(text).not.toContain('Secret answer');
  });

  it('counts a finished session without a pid and an old transcript as hidden, and shows one with a pid', async () => {
    writeTranscript('old-1', [answerRecord('old-1', OLD, 'Old.')]);
    writeTranscript('live-1', [answerRecord('live-1', OLD, 'Live.')]);
    hostRows([
      { sessionId: 'old-1', kind: 'interactive', state: 'done', name: 'old', cwd: repo },
      { sessionId: 'live-1', kind: 'interactive', state: 'done', pid: 4242, name: 'live', cwd: repo },
    ]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.hidden_finished).toBe(1);
    expect(overview.rows.map((row) => row.name)).toEqual(['live']);
  });

  it('keeps waiting_on at 500 characters at most', async () => {
    hostRows([{ sessionId: 'long-1', kind: 'interactive', status: 'waiting', waitingFor: 'x'.repeat(600), name: 'long', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    const waiting = overview.rows[0]?.waiting_on ?? '';
    expect(waiting.length).toBeLessThanOrEqual(500);
    expect(waiting.endsWith('...')).toBe(true);
  });

  it('keeps the waiting session when 201 idle ones are listed, and counts the two cut', async () => {
    const idle = Array.from({ length: 201 }, (_, index) => ({ sessionId: `idle-${index}`, kind: 'interactive', status: 'idle', name: `idle-${index}`, cwd: repo }));
    hostRows([...idle, { sessionId: 'wait-9', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'wait', cwd: repo }]);
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.rows).toHaveLength(200);
    expect(overview.rows.filter((row) => row.state === 'waiting')).toHaveLength(1);
    expect(overview.omitted.rows).toBe(2);
  });

  it('reports a host that exits with an error and lists nothing from it', async () => {
    writeFakeClaude('exit 1');
    const overview = await collectOverview({ cwd: repo, env });
    expect(overview.host).toBe('unavailable');
    expect(overview.rows).toHaveLength(0);
    expect(renderOverviewText(overview).split('\n')[0]).toBe(HOST_NOTICE.unavailable);
  });

  it('gives an ultragoal review of another repository the cd command', async () => {
    writeUltragoalPlan([
      { id: 'g1', title: 'Ship login', objective: 'ship', status: 'review_blocked', attempt: 1, createdAt: NOW, updatedAt: NOW, reviewBlockedAt: NOW, failureReason: 'tests red' },
    ]);
    hostRows([{ sessionId: 'here-1', kind: 'interactive', status: 'idle', name: 'here', cwd: repo }]);
    const overview = await collectOverview({ cwd: home, env });
    const item = overview.items.find((entry) => entry.summary === 'Ship login');
    expect(item?.recommended_action).toBe(cdCommand(getWorktreeRoot(repo) ?? repo, 'omc ultragoal status'));
  });

  it('lists a blocked mission of another directory under also waiting for you, with the action of its session', async () => {
    writeBlockedMission('ship-1', 'Ship login');
    hostRows([{ sessionId: 'ship-1', kind: 'interactive', status: 'busy', name: 'ship', cwd: repo }]);
    const overview = await collectOverview({ cwd: home, env });
    const item = overview.items.find((entry) => entry.source === 'mission');
    expect(item).toMatchObject({
      kind: 'worker-blocked',
      session_id: 'ship-1',
      summary: 'Ship login',
      recommended_action: 'answer in the session terminal',
    });
    const lines = renderOverviewText(overview).split('\n');
    expect(lines.slice(lines.indexOf('also waiting for you'))).toEqual([
      'also waiting for you',
      '  medium worker-blocked ship-1 -> answer in the session terminal',
      '      Ship login',
    ]);
  });
});

describe('overview text and clipping', () => {
  function overviewWith(rows: OverviewRow[], items: AttentionItem[] = []): Overview {
    return {
      schema_version: 1,
      generated_at: NOW,
      host: 'ok',
      rows,
      items,
      asks: [],
      unreadable_teams: [],
      hidden_finished: 0,
      hidden_off_record: 0,
      omitted: { rows: 0, items: 0, asks: 0, unreadable_teams: 0 },
    };
  }

  const row: OverviewRow = {
    kind: 'session',
    id: 'checkout-id',
    name: 'checkout-fix',
    provider: 'claude',
    team: null,
    directory: '/home/me/shop',
    group: '/home/me/shop',
    state: 'waiting',
    since: NOW,
    waiting_on: 'permission prompt',
    note: null,
    last_answer: 'I need to run the migration.',
    last_answer_source: 'transcript',
    refs: [],
  };

  it('prints a session row with its age, its wait and its last answer', () => {
    const text = renderOverviewText(overviewWith([row]), Date.parse(NOW) + 3 * 60_000);
    expect(text.split('\n')).toEqual([
      '/home/me/shop',
      '  waiting  session  checkout-fix  3m  permission prompt',
      '      last: I need to run the migration.',
    ]);
  });

  it('prints the open questions with the project, the assumption and the command that answers each', () => {
    const ask: Overview['asks'][number] = {
      ask_id: 'ask-0123456789abcdef',
      question: 'Keep the old endpoint?',
      assumption: 'yes',
      created_at: NOW,
      session_id: null,
      agent_id: null,
      project: '/home/me/shop',
    };
    const lines = renderOverviewText({ ...overviewWith([]), asks: [ask] }).split('\n');
    expect(lines.slice(1, 3)).toEqual([
      'questions for you (1 open)',
      '  /home/me/shop  ask-0123456789abcdef  Keep the old endpoint?  (continues with: yes)',
    ]);
    expect(lines[3]).toMatch(/^ {6}answer: cd .+ && OMC_WISHLIST=1 omc answer ask-0123456789abcdef <text>$/u);
  });

  it('prints since unknown and no-agents for an empty list', () => {
    const text = renderOverviewText(overviewWith([{ ...row, since: null, waiting_on: null, last_answer: null }]));
    expect(text).toContain('since unknown');
    expect(renderOverviewText(overviewWith([]))).toBe('(no agents found)');
  });

  it('prints the teams that cannot be read under their own heading, with the reason', () => {
    const overview: Overview = {
      ...overviewWith([]),
      unreadable_teams: [{ team_name: 'add-search', cwd: '/home/me/web', reason: 'the team state is damaged' }],
    };
    expect(renderOverviewText(overview).split('\n')).toEqual([
      '(no agents found)',
      'teams that cannot be read',
      '  add-search  /home/me/web  the team state is damaged',
    ]);
  });

  it('lays out an item as the attention lines do', () => {
    const item: AttentionItem = {
      source: 'ultragoal',
      kind: 'decision',
      severity: 'medium',
      waiting_on: 'user',
      session_id: null,
      location: null,
      started_at: null,
      summary: 'Ship login',
      recommended_action: 'omc ultragoal status',
      operator_question: 'The review found a missing test.',
    };
    expect(attentionItemLines(item)).toEqual([
      '  medium decision - -> omc ultragoal status',
      '      Ship login',
      '      ? The review found a missing test.',
    ]);
  });

  it('cuts a text to 500 characters and counts the cut items', () => {
    const item: AttentionItem = {
      source: 'mission',
      kind: 'worker-blocked',
      severity: 'medium',
      waiting_on: 'user',
      session_id: 's1',
      location: null,
      started_at: null,
      summary: 'y'.repeat(600),
      recommended_action: 'answer in the session terminal',
      operator_question: null,
    };
    const items = Array.from({ length: 201 }, () => item);
    const clipped = clipOverview(overviewWith([], items));
    expect(clipped.items).toHaveLength(200);
    expect(clipped.omitted.items).toBe(1);
    expect(clipped.items[0]?.summary.length).toBe(500);
    expect(clipped.items[0]?.summary.endsWith('...')).toBe(true);
  });
});

/**
 * Records a question in the omc root of a directory and lists the directory in ask-projects, as the ask_later tool does. With a
 * session id, the session owns the question, as the PostToolUse of ask_later stamps it.
 */
function askIn(dir: string, question: string, sessionId?: string): void {
  const omcRoot = getOmcRoot(sharedProjectDir(dir), process.env);
  const captured = captureAsk(omcRoot, { question, assumption: 'wait' });
  expect(captured.status).toBe('accepted');
  if (sessionId !== undefined) expect(stampAskOwner(omcRoot, captured.ask_id ?? '', { session_id: sessionId })).toBe(true);
  const registry = getGlobalOmcStatePath('ask-projects');
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, `${basename(dir)}.json`), JSON.stringify({ schema_version: 1, omc_root: omcRoot, project: sharedProjectDir(dir) }));
}

describe('collectOverview: questions', () => {
  const asked = (overview: Overview) => overview.asks.map((ask) => `${ask.project}|${ask.question}`).sort();

  it('lists the questions of two projects from a third directory', async () => {
    hostRows([]);
    askIn(repo, 'Keep the old endpoint?');
    askIn(other, 'Ship on Friday?');
    const overview = await collectOverview({ cwd: home, env: { ...env, OMC_WISHLIST: '1' } });
    expect(asked(overview)).toEqual(
      [`${sharedProjectDir(repo)}|Keep the old endpoint?`, `${sharedProjectDir(other)}|Ship on Friday?`].sort(),
    );
  });

  it('lists a question that the ask_later tool recorded, under the project of the tool', async () => {
    hostRows([]);
    const reply = await askLaterTool.handler({ question: 'Use the new flag?', assumption: 'no' });
    expect(JSON.stringify(reply)).toContain('accepted');
    const overview = await collectOverview({ cwd: home, env: { ...env, OMC_WISHLIST: '1' } });
    expect(asked(overview)).toEqual([`${sharedProjectDir(validateWorkingDirectory())}|Use the new flag?`]);
  });

  it('does not repeat a question of the directory it runs in', async () => {
    hostRows([]);
    askIn(repo, 'Keep the old endpoint?');
    const overview = await collectOverview({ cwd: repo, env: { ...env, OMC_WISHLIST: '1' } });
    expect(overview.asks).toHaveLength(1);
  });

  it('reads no question without OMC_WISHLIST=1', async () => {
    hostRows([]);
    askIn(repo, 'Keep the old endpoint?');
    const bare = { ...env };
    delete bare.OMC_WISHLIST;
    expect((await collectOverview({ cwd: home, env: bare })).asks).toEqual([]);
    expect((await collectOverview({ cwd: home, env: { ...bare, OMC_WISHLIST: '0' } })).asks).toEqual([]);
    expect((await collectOverview({ cwd: home, env: { ...bare, OMC_WISHLIST: '1' } })).asks).toHaveLength(1);
  });

  it('leaves out a question of a session switched off-record with --exclude-off-record, and counts it', async () => {
    hostRows([]);
    const id = 'off-ask-0001';
    askIn(repo, 'Secret question?', id);
    askIn(other, 'Open question?');
    expect(setOffRecord({ sessionId: id, offRecord: true }, { ...env, OMC_OFF_RECORD: '1' })).toBe(true);
    const questionsEnv = { ...env, OMC_WISHLIST: '1' };

    const shown = await collectOverview({ cwd: home, env: questionsEnv });
    expect(asked(shown)).toHaveLength(2);
    expect(shown.hidden_off_record).toBe(0);

    const hidden = await collectOverview({ cwd: home, env: questionsEnv, excludeOffRecord: true });
    expect(asked(hidden)).toEqual([`${sharedProjectDir(other)}|Open question?`]);
    expect(hidden.hidden_off_record).toBe(1);
    const text = renderOverviewText(hidden);
    expect(text).not.toContain('Secret question?');
    expect(text).toContain('1 off-record not shown');
  });

  it('leaves out the questions of a project whose directory is gone, and deletes none', async () => {
    hostRows([]);
    askIn(repo, 'Keep the old endpoint?');
    const omcRoot = getOmcRoot(sharedProjectDir(other), process.env);
    expect(captureAsk(omcRoot, { question: 'Lost project?', assumption: 'wait' }).status).toBe('accepted');
    const registry = getGlobalOmcStatePath('ask-projects');
    mkdirSync(registry, { recursive: true });
    const entry = join(registry, 'gone.json');
    writeFileSync(entry, JSON.stringify({ schema_version: 1, omc_root: omcRoot, project: join(root, 'gone') }));

    const overview = await collectOverview({ cwd: home, env: { ...env, OMC_WISHLIST: '1' } });
    expect(asked(overview)).toEqual([`${sharedProjectDir(repo)}|Keep the old endpoint?`]);
    expect(existsSync(entry)).toBe(true);
    expect(openAsks(omcRoot).map((ask) => ask.question)).toEqual(['Lost project?']);
  });
});

describe('omc attention: the command', () => {
  it('keeps the JSON keys of the queue without --agents', async () => {
    hostRows([]);
    const result = await attentionCommand({ json: true }, { cwd: repo, env });
    expect(result.code).toBe(0);
    expect(Object.keys(JSON.parse(result.stdout) as object).sort()).toEqual(['asks', 'host', 'items', 'wishes']);
  });

  it('prints a queue item with the same lines as before the lines were moved to attentionItemLines', () => {
    const queued: AttentionItem = {
      source: 'host',
      kind: 'permission',
      severity: 'high',
      waiting_on: 'user',
      session_id: 's1',
      location: '/home/me/shop',
      started_at: null,
      summary: '',
      recommended_action: 'answer in the session terminal',
      operator_question: 'Run the migration?',
    };
    expect(renderAttentionText({ host: 'ok', items: [queued], wishes: [], asks: [] }).split('\n')).toEqual([
      '/home/me/shop',
      '  high permission s1 -> answer in the session terminal',
      '      ? Run the migration?',
    ]);
  });

  it('prints the host notice first for a host that gave no list, and nothing waits', () => {
    expect(renderAttentionText({ host: 'unavailable', items: [], wishes: [], asks: [] }).split('\n')).toEqual([
      HOST_NOTICE.unavailable,
      '(nothing waits for you)',
    ]);
  });

  it('prints the agents as text, with the state and the wait of each row', async () => {
    hostRows([{ sessionId: 't-1', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', name: 'checkout', cwd: repo }]);
    const result = await attentionCommand({ agents: true }, { cwd: repo, env });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('  waiting  session  checkout');
    expect(result.stdout).toContain('permission prompt');
  });

  it('prints no-agents for a directory with no session and no team', async () => {
    hostRows([]);
    const result = await attentionCommand({ agents: true }, { cwd: repo, env });
    expect(result.stdout).toBe('(no agents found)');
  });

  it('prints the host notice first in the agents text when claude gives no list', async () => {
    writeFakeClaude('exit 1');
    const result = await attentionCommand({ agents: true }, { cwd: repo, env });
    expect(result.stdout.split('\n')[0]).toBe(HOST_NOTICE.unavailable);
  });

  it('prints the overview as JSON with the overview keys', async () => {
    hostRows([{ sessionId: 'j-1', kind: 'interactive', status: 'idle', name: 'json', cwd: repo }]);
    const result = await attentionCommand({ agents: true, json: true }, { cwd: repo, env });
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Overview;
    expect(Object.keys(parsed).sort()).toEqual([
      'asks',
      'generated_at',
      'hidden_finished',
      'hidden_off_record',
      'host',
      'items',
      'omitted',
      'rows',
      'schema_version',
      'unreadable_teams',
    ]);
    expect(parsed.rows.map((row) => row.name)).toEqual(['json']);
  });

  it('leaves an off-record session out of the agents text and JSON with --exclude-off-record, and counts it', async () => {
    const id = 'off-cli-0001';
    writeTranscript(id, [answerRecord(id, '2026-12-30T09:01:00.000Z', 'Secret answer')]);
    hostRows([{ sessionId: id, kind: 'interactive', status: 'idle', name: 'cli-secret', cwd: repo }]);
    expect(setOffRecord({ sessionId: id, offRecord: true }, { ...env, OMC_OFF_RECORD: '1' })).toBe(true);

    const text = await attentionCommand({ agents: true, excludeOffRecord: true }, { cwd: repo, env });
    expect(text.stdout).not.toContain(id);
    expect(text.stdout).not.toContain('cli-secret');
    expect(text.stdout).toContain('1 off-record not shown');

    const json = await attentionCommand({ agents: true, json: true, excludeOffRecord: true }, { cwd: repo, env });
    expect((JSON.parse(json.stdout) as Overview).hidden_off_record).toBe(1);
  });
});
