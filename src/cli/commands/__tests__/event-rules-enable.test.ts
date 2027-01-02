import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runningDaemon, startBackground } from '../../../features/event-watch/daemon.js';
import { ruleRunsFile } from '../../../features/event-rules/journal.js';
import { addMessage, peekMessages } from '../../../features/event-rules/inbox.js';
import { ruleRunOutputFile } from '../../../features/event-rules/run.js';
import { addRule, listRules, enableRule } from '../../../features/event-rules/rules.js';
import type { GhResult, GhRunner } from '../../../features/pr-watch/gh.js';
import { prWatchRoot } from '../../../features/pr-watch/store.js';
import { type EventRulesDeps, runEventRules } from '../event-rules.js';

const NOT_LOGGED_IN = 'gh is not logged in: run gh auth login';
const SESSION_LISTENS = 'The session must run with OMC_EVENT_WATCH=1. It listens for 12 hours after each turn.';
const NOT_LISTENING_NOW = 'The session is not listening now. It starts listening after its next turn.';

let root: string;
let file: string;
let child: ChildProcess;
let livePid: number;
let ruleId: string;
let spawnCalls: string[][];
let ghCalls: string[][];
let logs: string[];
let errors: string[];
let savedEnv: { OMC_HOME?: string; OMC_EVENT_WATCH?: string };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-event-rules-enable-'));
  file = join(root, 'rules.json');
  savedEnv = { OMC_HOME: process.env.OMC_HOME, OMC_EVENT_WATCH: process.env.OMC_EVENT_WATCH };
  process.env.OMC_HOME = join(root, 'omc');
  process.env.OMC_EVENT_WATCH = '1';
  // A live process stands in for the watcher: the record names it, and it stays alive for the test.
  child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  livePid = child.pid as number;
  spawnCalls = [];
  ghCalls = [];
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.join(' '));
  });
  ruleId = addRule(
    {
      name: 'pr-rule',
      repo: 'acme/shop',
      on: 'pr-merged',
      filter: { pr: 12 },
      prompt: 'Review the change.',
      target: { kind: 'new', cwd: root, access: 'read', commands: [], maxUsd: 1, claude: process.execPath },
      maxRunsPerDay: 10,
    },
    file,
  ).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  child.kill();
  if (savedEnv.OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedEnv.OMC_HOME;
  if (savedEnv.OMC_EVENT_WATCH === undefined) delete process.env.OMC_EVENT_WATCH;
  else process.env.OMC_EVENT_WATCH = savedEnv.OMC_EVENT_WATCH;
  rmSync(root, { recursive: true, force: true });
});

/** The spawn of the background watcher: records its argv and answers with a live pid. */
function spawnFn(argv: string[]): number {
  spawnCalls.push(argv);
  return livePid;
}

/** A gh that reports the pull request with `mergedAt` (null when it is open), and records every call. */
function prGh(mergedAt: string | null, code = 0): GhRunner {
  return async (args): Promise<GhResult> => {
    ghCalls.push(args);
    if (code !== 0) return { code, stdout: '', stderr: 'HTTP 500' };
    return { code: 0, stdout: JSON.stringify({ merged_at: mergedAt }), stderr: '' };
  };
}

function deps(overrides: Partial<EventRulesDeps> = {}): EventRulesDeps {
  return { file, checkGh: () => undefined, gh: prGh(null), spawn: spawnFn, ...overrides };
}

function enabledState(): boolean {
  return listRules(file).rules[0]?.enabled === true;
}

function addSessionRule(name: string, sessionId: string): void {
  addRule(
    { name, repo: 'acme/shop', on: 'pr-merged', filter: { pr: 7 }, prompt: 'Review the change.', target: { kind: 'session', sessionId }, maxRunsPerDay: 10 },
    file,
  );
}

describe('omc event-rules enable', () => {
  it('refuses a pull request that is already merged, and saves and starts nothing', async () => {
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ gh: prGh('2026-12-30T10:00:00Z') }))).toBe(1);
    expect(errors.at(-1)).toBe('PR #12 is already merged, so this rule would never run');
    expect(ghCalls).toEqual([['api', 'repos/acme/shop/pulls/12']]);
    expect(enabledState()).toBe(false);
    expect(spawnCalls).toHaveLength(0);
  });

  it('refuses when gh cannot be used, and saves nothing', async () => {
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ checkGh: () => NOT_LOGGED_IN }))).toBe(1);
    expect(errors.at(-1)).toBe(NOT_LOGGED_IN);
    expect(enabledState()).toBe(false);
    expect(spawnCalls).toHaveLength(0);
  });

  it('starts one rules-only watcher when none runs, and records that it runs rules only', async () => {
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    expect(enabledState()).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    const [argv] = spawnCalls;
    expect(argv.slice(1)).toEqual(['event-watch', '--foreground', '--rules-only', '--interval', '15', '--stale-min', '10']);
    expect(runningDaemon()?.rules).toBe('only');
  });

  it('starts one watcher for two enables in a row, before the first watcher has written its own record', async () => {
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    expect(spawnCalls).toHaveLength(1);
  });

  it('enables a rule that resumes a session, and says the session is not listening yet', async () => {
    addSessionRule('session-rule', 'sess-2');
    expect(await runEventRules({ action: 'enable', name: 'session-rule' }, deps())).toBe(0);
    expect(listRules(file).rules.find((rule) => rule.name === 'session-rule')?.enabled).toBe(true);
    expect(logs).toEqual(expect.arrayContaining(['rule session-rule is on; the background watcher runs it', SESSION_LISTENS, NOT_LISTENING_NOW]));
  });

  it('says the session listens when its wake hook is running', async () => {
    mkdirSync(prWatchRoot(), { recursive: true });
    writeFileSync(join(prWatchRoot(), 'waiter-sess-3.json'), JSON.stringify({ pid: livePid }));
    addSessionRule('session-rule', 'sess-3');
    expect(await runEventRules({ action: 'enable', name: 'session-rule' }, deps())).toBe(0);
    expect(logs).toContain(SESSION_LISTENS);
    expect(logs).not.toContain(NOT_LISTENING_NOW);
  });

  it('add --session says what the session must do to receive events', async () => {
    const options = { repo: 'acme/shop', on: 'pr-merged', prompt: 'Review the change.', session: 'sess-5', allowCommand: [] };
    expect(await runEventRules({ action: 'add', name: 'session-add', options }, deps())).toBe(0);
    expect(logs).toContain(SESSION_LISTENS);
    expect(logs).toContain(NOT_LISTENING_NOW);
  });

  it('list counts the messages waiting for a session rule, and says when the session is not listening', async () => {
    addSessionRule('session-rule', 'sess-4');
    enableRule('session-rule', file);
    addMessage('sess-4', { id: 'e1', rule: 'session-rule', prompt: 'Review the change.', event: '#7 pr-merged: Fix' });
    expect(await runEventRules({ action: 'list' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toContain('  waiting for the session: 1');
    expect(logs).toContain('  session is not listening; it gets this at its next prompt');
  });

  it('remove clears the messages of that rule from every session inbox; disable keeps them', async () => {
    addSessionRule('session-rule', 'sess-6');
    addRule({ name: 'other-rule', repo: 'acme/shop', on: 'pr-merged', filter: {}, prompt: 'Other.', target: { kind: 'session', sessionId: 'sess-6' }, maxRunsPerDay: 10 }, file);
    addMessage('sess-6', { id: 'e1', rule: 'session-rule', prompt: 'Review the change.', event: '#7 pr-merged: Fix' });
    addMessage('sess-6', { id: 'e2', rule: 'other-rule', prompt: 'Other.', event: '#8 pr-merged: Fix' });
    addMessage('sess-7', { id: 'e3', rule: 'session-rule', prompt: 'Review the change.', event: '#9 pr-merged: Fix' });

    expect(await runEventRules({ action: 'disable', name: 'session-rule' }, deps())).toBe(0);
    expect(peekMessages('sess-6').map((message) => message.id)).toEqual(['e1', 'e2']);

    expect(await runEventRules({ action: 'remove', name: 'session-rule' }, deps())).toBe(0);
    expect(peekMessages('sess-6').map((message) => message.id)).toEqual(['e2']);
    expect(peekMessages('sess-7')).toEqual([]);
  });

  it('leaves a running service that runs rules alone, and starts no second process', async () => {
    startBackground(['event-watch'], () => livePid, { rules: 'with-watch' });
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps())).toBe(0);
    expect(enabledState()).toBe(true);
    expect(spawnCalls).toHaveLength(0);
  });

  it('reports a running watcher without rule support, and keeps the rule on', async () => {
    startBackground(['event-watch'], () => livePid);
    expect(await runEventRules({ action: 'enable', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(1);
    expect(errors.at(-1)).toBe('event-watch runs without rule support. Restart it: run: OMC_EVENT_WATCH=1 omc event-watch stop, then run: OMC_EVENT_WATCH=1 omc event-watch start --rules-only.');
    expect(enabledState()).toBe(true);
    expect(spawnCalls).toHaveLength(0);
  });

  it('list says when no watcher runs an enabled rule', async () => {
    enableRule('pr-rule', file);
    expect(await runEventRules({ action: 'list' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toContain('  watcher: not running, run: OMC_EVENT_WATCH=1 omc event-watch start --rules-only');
  });

  it('runs shows the reply, the cost and how to resume a finished session, and the truncated reads', async () => {
    const at = new Date().toISOString();
    const rows = [
      { type: 'started', at, run: 'r1', ruleId, rule: 'pr-rule', key: 'k1', title: 'Change 12', subject: '#12', sessionId: 'sess-9', cwd: '/repo', worktree: '/tmp/wt', pid: null, start: null },
      { type: 'done', at, run: 'r1', end: 'ok', costUsd: 0.12, reason: null },
      { type: 'truncated', at, repo: 'acme/shop', kind: 'pr-merged' },
    ];
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    mkdirSync(dirname(ruleRunOutputFile('r1')), { recursive: true });
    writeFileSync(ruleRunOutputFile('r1'), 'Looks fine.\n');

    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toContain('  ok, $0.12');
    expect(logs).toContain('  Looks fine.');
    expect(logs).toContain("  cd '/tmp/wt' && claude --resume sess-9");
    expect(logs).toContain('  More events than one read can hold; older ones were skipped.');
  });

  it('runs shows a message that was not written to its session, with the reason', async () => {
    const at = new Date().toISOString();
    const row = { type: 'undelivered', at, ruleId, rule: 'pr-rule', key: 'k3', subject: '#12', reason: 'inbox is not valid JSON' };
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), `${JSON.stringify(row)}\n`);

    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs.some((line) => line.includes('pr-rule  #12  message not written to its session'))).toBe(true);
    expect(logs).toContain('  inbox is not valid JSON');
  });

  it('runs quotes a single quote in the directory for a POSIX shell', async () => {
    const at = new Date().toISOString();
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), `${JSON.stringify({ type: 'started', at, run: 'r4', ruleId, rule: 'pr-rule', key: 'k4', title: 'Change 15', subject: '#15', sessionId: 'sess-12', cwd: "/it's", worktree: null, pid: null, start: null })}\n`);

    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'linux' }))).toBe(0);
    expect(logs).toContain("  cd '/it'\\''s' && claude --resume sess-12");
  });

  it('runs prints pushd and the resume on their own lines for Windows', async () => {
    const at = new Date().toISOString();
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), `${JSON.stringify({ type: 'started', at, run: 'r5', ruleId, rule: 'pr-rule', key: 'k5', title: 'Change 16', subject: '#16', sessionId: 'sess-13', cwd: 'D:\\repo', worktree: null, pid: null, start: null })}\n`);

    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps({ platform: 'win32' }))).toBe(0);
    expect(logs).toContain('  pushd "D:\\repo"');
    expect(logs).toContain('  claude --resume sess-13');
    expect(logs.some((line) => line.includes(' && '))).toBe(false);
  });

  it('runs shows the outcome alone when claude reported no cost', async () => {
    const at = new Date().toISOString();
    const rows = [
      { type: 'started', at, run: 'r2', ruleId, rule: 'pr-rule', key: 'k2', title: 'Change 13', subject: '#13', sessionId: 'sess-10', cwd: '/repo', worktree: null, pid: null, start: null },
      { type: 'done', at, run: 'r2', end: 'ok', reason: null },
      { type: 'started', at, run: 'r3', ruleId, rule: 'pr-rule', key: 'k3', title: 'Change 14', subject: '#14', sessionId: 'sess-11', cwd: '/repo', worktree: null, pid: null, start: null },
      { type: 'done', at, run: 'r3', end: 'failed', reason: 'stopped' },
    ];
    mkdirSync(dirname(ruleRunsFile()), { recursive: true });
    writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));

    expect(await runEventRules({ action: 'runs', name: 'pr-rule' }, deps())).toBe(0);
    expect(logs).toContain('  ok');
    expect(logs).toContain('  failed: stopped');
    expect(logs.some((line) => line.includes('$'))).toBe(false);
  });
});
