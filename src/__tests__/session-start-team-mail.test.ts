import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error Lib module is a JS module loaded directly by the tests; it has no declaration file.
import { teamMailStartBlock } from '../../scripts/lib/team-mail-start.mjs';
import { omcPrefix } from '../../scripts/lib/team-mail.mjs';
import { resolveHostPid } from '../../scripts/lib/session-owner.mjs';
import { leaderProcessOf } from '../team/team-leader.js';

const REPO = join(__dirname, '..', '..');
const SCRIPT_HOOK = join(REPO, 'scripts', 'session-start.mjs');
const TEMPLATE_HOOK = join(REPO, 'templates', 'hooks', 'session-start.mjs');
const SESSION = 'team-mail-own-session';
const OTHER_SESSION = 'team-mail-other-session';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Fixtures read a leader record with this limit. On Windows the start identity is read through PowerShell, whose cold start can take longer
// than the hook probe limit (PROCESS_START_PROBE_TIMEOUT_MS). A read that times out leaves the record undefined, and the test then fails
// before the code under test runs.
const LARGE_BUDGET_MS = 60_000;

/** A process that stays alive until stop(): the leader process of a team of another session. */
interface Sleeper {
  pid: number;
  stop(): void;
}

function startSleeper(): Promise<Sleeper> {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore', windowsHide: true });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      if (child.pid === undefined) reject(new Error('The sleeper process has no pid'));
      else resolve({ pid: child.pid, stop: () => { child.kill(); } });
    });
  });
}

/** The leader record of a live process, read with LARGE_BUDGET_MS. */
function leaderRecordOf(pid: number): Record<string, unknown> {
  const leader = leaderProcessOf(pid, LARGE_BUDGET_MS);
  if (leader === undefined) throw new Error('The start identity of the leader process cannot be read');
  return { ...leader };
}

interface Team {
  name: string;
  leaderSession: string;
  messages?: Record<string, unknown>[];
  tasks?: Record<string, unknown>[];
  mailboxRaw?: string;
  leaderProcess?: Record<string, unknown>;
  sleep?: 'asleep';
}

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function report(messageId: string, createdAt: string): Record<string, unknown> {
  return { message_id: messageId, from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'report', body: 'Finished the task.', created_at: createdAt };
}

function question(messageId: string, createdAt: string): Record<string, unknown> {
  return { message_id: messageId, from_worker: 'worker-1', to_worker: 'leader-fixed', kind: 'question', body: 'Which branch?', created_at: createdAt };
}

function ack(messageId: string, createdAt: string): Record<string, unknown> {
  return { message_id: messageId, from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'ACK: received.', created_at: createdAt };
}

function finishedTask(id: string, completedAt: string): Record<string, unknown> {
  return { id, status: 'completed', owner: 'worker-1', result: `Result of task ${id}.`, completed_at: completedAt };
}

/** Writes a team under <project>/.omc/state/team/<name>, as the team runtime lays it out. */
function writeTeam(project: string, team: Team): void {
  const dir = join(project, '.omc', 'state', 'team', team.name);
  mkdirSync(join(dir, 'mailbox'), { recursive: true });
  mkdirSync(join(dir, 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    name: team.name,
    workers: [{ name: 'worker-1' }],
    leader_session_id: team.leaderSession,
    ...(team.leaderProcess ? { leader_process: team.leaderProcess } : {}),
    ...(team.sleep ? { sleep: { phase: team.sleep } } : {}),
  }));
  writeFileSync(
    join(dir, 'mailbox', 'leader-fixed.json'),
    team.mailboxRaw ?? JSON.stringify({ worker: 'leader-fixed', messages: team.messages ?? [] }),
  );
  for (const task of team.tasks ?? []) {
    writeFileSync(join(dir, 'tasks', `task-${String(task.id)}.json`), JSON.stringify(task));
  }
}

function addTask(project: string, team: string, task: Record<string, unknown>): void {
  writeFileSync(join(project, '.omc', 'state', 'team', team, 'tasks', `task-${String(task.id)}.json`), JSON.stringify(task));
}

/** The additionalContext a SessionStart run prints; '' when it printed none. */
function runHook(hook: string, project: string, env: NodeJS.ProcessEnv, source: string, sessionId = SESSION): string {
  const result = spawnSync(process.execPath, [hook], {
    cwd: project,
    env,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, cwd: project, source }),
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const output = JSON.parse(lines[lines.length - 1] ?? '{}') as { continue?: boolean; hookSpecificOutput?: { additionalContext?: string } };
  expect(output.continue).toBe(true);
  return output.hookSpecificOutput?.additionalContext ?? '';
}

describe.each(['script', 'template'] as const)('%s team mail at session start', (kind) => {
  let root: string;
  let project: string;
  let hook: string;
  let installRoot = '';

  beforeAll(() => {
    if (kind === 'template') {
      // The standalone template runs beside the helper modules it imports from its lib directory, as an installed copy does.
      installRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-mail-install-')));
      mkdirSync(join(installRoot, 'hooks'), { recursive: true });
      cpSync(TEMPLATE_HOOK, join(installRoot, 'hooks', 'session-start.mjs'));
      cpSync(join(REPO, 'scripts', 'lib'), join(installRoot, 'hooks', 'lib'), { recursive: true });
    }
  });

  afterAll(() => {
    if (installRoot) rmSync(installRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-mail-')));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    const init = spawnSync('git', ['init', '-q'], { cwd: project, encoding: 'utf8' });
    expect(init.status).toBe(0);
    hook = kind === 'template' ? join(installRoot, 'hooks', 'session-start.mjs') : SCRIPT_HOOK;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Environment of the hook: HOME and USERPROFILE point at the trial directory; the update registry is a closed local port. */
  function hookEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? '',
      HOME: root,
      USERPROFILE: root,
      XDG_STATE_HOME: join(root, 'state'),
      CLAUDE_CONFIG_DIR: join(root, '.claude'),
      OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
      OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
      NODE_ENV: 'test',
      ...extra,
    };
  }

  it('shows the unread reports of another session\'s team and ignores its ACK', () => {
    writeTeam(project, {
      name: 'alpha',
      leaderSession: OTHER_SESSION,
      messages: [
        report('r-1', ago(HOUR)),
        report('r-2', ago(HOUR)),
        ack('a-1', ago(HOUR)),
      ],
    });

    const context = runHook(hook, project, hookEnv(), 'startup');
    expect(context).toContain('[TEAM MAIL]');
    expect(context).toContain('2 unread reports');
    expect(context).toContain('led by another session');
  });

  it('shows finished results of another session\'s team once, and again after a newer result', () => {
    writeTeam(project, {
      name: 'beta',
      leaderSession: OTHER_SESSION,
      tasks: [finishedTask('1', ago(2 * HOUR)), finishedTask('2', ago(2 * HOUR))],
    });

    const first = runHook(hook, project, hookEnv(), 'startup');
    expect(first).toContain('[TEAM MAIL]');
    expect(first).toContain('2 finished tasks');

    const second = runHook(hook, project, hookEnv(), 'startup');
    expect(second).not.toContain('[TEAM MAIL]');

    addTask(project, 'beta', finishedTask('3', ago(40 * MINUTE)));
    const third = runHook(hook, project, hookEnv(), 'startup');
    expect(third).toContain('[TEAM MAIL]');
    expect(third).toContain('beta (1 finished task with results');
  });

  it.each(['resume', 'clear'])('shows finished results of this session\'s own team on %s, without the other-session suffix, once', (source) => {
    writeTeam(project, {
      name: 'gamma',
      leaderSession: SESSION,
      tasks: [finishedTask('1', ago(HOUR)), finishedTask('2', ago(HOUR))],
    });

    const first = runHook(hook, project, hookEnv(), source);
    expect(first).toContain('[TEAM MAIL]');
    expect(first).toContain('2 finished tasks');
    expect(first).not.toContain('led by another session');

    const second = runHook(hook, project, hookEnv(), source);
    expect(second).not.toContain('[TEAM MAIL]');
  });

  it('names three of four teams with results, and names the fourth at the next start', () => {
    const names = ['alpha', 'beta', 'gamma', 'delta'];
    for (const name of names) {
      writeTeam(project, { name, leaderSession: OTHER_SESSION, tasks: [finishedTask('1', ago(2 * HOUR))] });
    }

    const first = runHook(hook, project, hookEnv(), 'startup');
    const namedFirst = names.filter((name) => first.includes(`${name} (`));
    expect(namedFirst).toHaveLength(3);
    expect(first).toContain('and 1 more teams');
    const waiting = names.find((name) => !namedFirst.includes(name));

    const second = runHook(hook, project, hookEnv(), 'startup');
    expect(second).toContain(`${waiting} (`);
    for (const name of namedFirst) expect(second).not.toContain(`${name} (`);
  });

  it('offers the short form alone when the full form does not fit, and records no result for it', () => {
    for (const name of ['alpha', 'beta', 'gamma']) {
      writeTeam(project, { name, leaderSession: OTHER_SESSION, tasks: [finishedTask('1', ago(2 * HOUR))] });
    }

    const env = hookEnv({ OMC_SESSION_START_CONTEXT_BUDGET: '400' });
    const prefix = omcPrefix(env);
    const context = runHook(hook, project, env, 'startup');
    expect(context).toContain(`[TEAM MAIL] Team work is waiting in: alpha, beta, gamma. Run ${prefix} team status alpha.`);
    expect(context).not.toContain('read it:');
    expect(existsSync(join(project, '.omc', 'state', 'team', 'alpha', 'start-notice.json'))).toBe(false);
  });

  it('shows nothing for another session\'s team whose oldest item is five minutes old', () => {
    writeTeam(project, {
      name: 'epsilon',
      leaderSession: OTHER_SESSION,
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    const context = runHook(hook, project, hookEnv(), 'startup');
    expect(context).not.toContain('[TEAM MAIL]');
  });

  it('shows nothing for an ACK alone or a report older than 14 days', () => {
    writeTeam(project, {
      name: 'zeta',
      leaderSession: OTHER_SESSION,
      messages: [ack('a-1', ago(HOUR))],
    });
    writeTeam(project, {
      name: 'eta',
      leaderSession: OTHER_SESSION,
      messages: [report('r-old', ago(15 * DAY))],
    });

    const context = runHook(hook, project, hookEnv(), 'startup');
    expect(context).not.toContain('[TEAM MAIL]');
  });

  it('shows nothing with OMC_TEAM_MAIL_REMINDERS=0', () => {
    writeTeam(project, {
      name: 'theta',
      leaderSession: OTHER_SESSION,
      messages: [report('r-1', ago(HOUR))],
    });

    const context = runHook(hook, project, hookEnv({ OMC_TEAM_MAIL_REMINDERS: '0' }), 'startup');
    expect(context).not.toContain('[TEAM MAIL]');
  });

  it('shows nothing in a team worker session', () => {
    writeTeam(project, {
      name: 'iota',
      leaderSession: OTHER_SESSION,
      messages: [report('r-1', ago(HOUR))],
    });

    const context = runHook(hook, project, hookEnv({ OMC_TEAM_WORKER: 't/worker-1' }), 'startup');
    expect(context).not.toContain('[TEAM MAIL]');
  });

  it('exits cleanly and leaves out a team whose mailbox is broken', () => {
    writeTeam(project, {
      name: 'kappa',
      leaderSession: OTHER_SESSION,
      mailboxRaw: '{ this is not json',
    });

    const context = runHook(hook, project, hookEnv(), 'startup');
    expect(context).not.toContain('[TEAM MAIL]');
  });

  it('asks for no mark command when the only item is an open question, and names it for a report', () => {
    writeTeam(project, {
      name: 'questions-only',
      leaderSession: SESSION,
      messages: [question('q-1', ago(HOUR))],
    });
    const questions = runHook(hook, project, hookEnv(), 'startup');
    expect(questions).toContain('questions-only (1 open question, oldest 1h)');
    expect(questions).not.toContain('mark each report you have handled');
    expect(questions).not.toContain('mailbox-mark-delivered');

    writeTeam(project, {
      name: 'reports-only',
      leaderSession: SESSION,
      messages: [report('r-1', ago(HOUR))],
    });
    const reports = runHook(hook, project, hookEnv(), 'startup');
    expect(reports).toContain('mark each report you have handled');
    expect(reports).toContain('mailbox-mark-delivered');
  });

  it('shows team mail in a directory outside git and outside a workspace', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    // The state root of a directory outside git is the home directory's .omc, which the test sets to root.
    writeTeam(root, {
      name: 'outside-team',
      leaderSession: OTHER_SESSION,
      messages: [report('r-1', ago(HOUR))],
    });

    const context = runHook(hook, outside, hookEnv(), 'startup');
    expect(context).toContain('outside-team (1 unread report, oldest 1h, led by another session)');
  });

  /** The hook environment. The template finds the leader reader through the plugin root; the script uses its own build. */
  function observedEnv(): NodeJS.ProcessEnv {
    return hookEnv(kind === 'template' ? { CLAUDE_PLUGIN_ROOT: REPO } : {});
  }

  it('shows a team of unknown leader state only after thirty minutes, as led by another session', () => {
    writeTeam(project, {
      name: 'unknown-leader',
      leaderSession: OTHER_SESSION,
      messages: [report('r-1', ago(HOUR))],
    });

    // No plugin root: the template has no leader module, and a team without a leader record is unknown either way.
    const context = runHook(hook, project, hookEnv(), 'startup');
    expect(context).toContain('unknown-leader (1 unread report, oldest 1h, led by another session)');
  });

  it('names how to continue an asleep team of another session', () => {
    writeTeam(project, {
      name: 'asleep-other',
      leaderSession: OTHER_SESSION,
      sleep: 'asleep',
      messages: [report('r-1', ago(HOUR))],
    });

    const prefix = omcPrefix(observedEnv());
    const context = runHook(hook, project, observedEnv(), 'startup');
    expect(context).toContain(
      `asleep-other (1 unread report, oldest 1h, asleep; to continue it here: ${prefix} team takeover asleep-other, then ${prefix} team wake asleep-other)`,
    );
  });

  it('names how to wake an asleep team of this session', () => {
    writeTeam(project, {
      name: 'asleep-own',
      leaderSession: SESSION,
      sleep: 'asleep',
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    const prefix = omcPrefix(observedEnv());
    const context = runHook(hook, project, observedEnv(), 'startup');
    expect(context).toContain(`asleep-own (1 unread report, oldest 5m, asleep; to wake it: ${prefix} team wake asleep-own)`);
  });
});

// The leader module is a contract of each hook, not a timing: a hook without it reads every other-session leader as unknown. The hook reads the
// module from its own place (the build beside the script, or the plugin root of the template), so each source is checked.
describe.each(['script', 'template'] as const)('%s hook passes the leader module to the team-mail block', (kind) => {
  it('passes the plugin build of team-leader.js as leaderModule', () => {
    const source = readFileSync(kind === 'template' ? TEMPLATE_HOOK : SCRIPT_HOOK, 'utf8');
    const start = source.indexOf('teamMailStartBlock({');
    expect(start).toBeGreaterThanOrEqual(0);
    const call = source.slice(start, source.indexOf('});', start));
    expect(call).toMatch(/leaderModule:[^\n]*team-leader\.js/);
  });
});

// Each hook bounds the leader reading by the time it has left, less the output reserve. The bound is capped by the platform limit and is at
// least 1 ms, since a timeout of 0 would mean no limit.
const OBSERVE_BUDGET_CALL: Record<'script' | 'template', RegExp> = {
  script: /observeBudgetMs:\s*Math\.max\(\s*1,\s*Math\.min\(process\.platform === 'win32' \? 3000 : 300,\s*SESSION_START_INNER_MS - performance\.now\(\) - SESSION_START_OUTPUT_RESERVE_MS\s*\)/,
  template: /observeBudgetMs:\s*Math\.max\(\s*1,\s*Math\.min\(process\.platform === 'win32' \? 3000 : 300,\s*sessionStartDeadline - Date\.now\(\) - SESSION_START_OUTPUT_RESERVE_MS\s*\)/,
};

describe.each(['script', 'template'] as const)('%s hook bounds the leader reading by the time left', (kind) => {
  it('passes observeBudgetMs with the time left and a lower bound of 1', () => {
    const source = readFileSync(kind === 'template' ? TEMPLATE_HOOK : SCRIPT_HOOK, 'utf8');
    const start = source.indexOf('teamMailStartBlock({');
    expect(start).toBeGreaterThanOrEqual(0);
    const call = source.slice(start, source.indexOf('});', start));
    expect(call).toMatch(OBSERVE_BUDGET_CALL[kind]);
  });
});

// A name of 50 characters and the longest command prefix (the plugin bridge) leave no room for the command beside the first team. The short
// line then names the teams without it and stays within its limit.
describe('team mail short form with a long command prefix', () => {
  let root: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-mail-short-')));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps a short line of at most 200 characters for two teams with 50-character names', () => {
    const longName = 'long-team-name-'.padEnd(50, 'x');
    writeTeam(project, { name: longName, leaderSession: SESSION, messages: [report('r-1', ago(HOUR))] });
    writeTeam(project, { name: 'team-b', leaderSession: SESSION, messages: [report('r-2', ago(HOUR))] });

    // A PATH that holds no omc makes omcPrefix take the plugin bridge, the longest prefix.
    const block = teamMailStartBlock({
      omcRoot: join(project, '.omc'),
      sessionId: SESSION,
      env: { PATH: join(root, 'no-bin'), CLAUDE_PLUGIN_ROOT: join(root, 'plugin') },
    }) as { short: string | null } | null;

    const short = block?.short ?? null;
    expect(short).not.toBeNull();
    expect(short).toContain(longName);
    expect(short?.length).toBeLessThanOrEqual(200);
  });
});

// The leader reading called directly, with a budget the child cannot run out of: alive and dead do not depend on how fast the machine starts it.
describe('team mail leader reading at session start', () => {
  const LEADER_MODULE = join(REPO, 'dist', 'team', 'team-leader.js');
  let root: string;
  let project: string;
  let sleeper: Sleeper | undefined;

  interface StartBlock {
    full: string;
    teams: string[];
  }

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-mail-reading-')));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    sleeper = await startSleeper();
  });

  afterEach(() => {
    sleeper?.stop();
    sleeper = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  /** The leader record of a live process of the test's own, alive while the test runs. Not the test process: a hook started by the test has it as its host. */
  function liveLeader(): Record<string, unknown> {
    if (sleeper === undefined) throw new Error('The sleeper process is not running');
    return leaderRecordOf(sleeper.pid);
  }

  /** A leader record whose process has already exited: observed dead. */
  function endedLeader(): Record<string, unknown> {
    const child = spawnSync(process.execPath, ['-e', '0'], { encoding: 'utf8' });
    if (child.pid === undefined) throw new Error('The child process did not start');
    return { ...liveLeader(), pid: child.pid };
  }

  /** The team-mail block of the project, with the leader read by the plugin build and the given observation budget in milliseconds. */
  function startBlock(observeBudgetMs: number): StartBlock | null {
    return teamMailStartBlock({
      omcRoot: join(project, '.omc'),
      sessionId: SESSION,
      env: {},
      leaderModule: LEADER_MODULE,
      observeBudgetMs,
    }) as StartBlock | null;
  }

  it('shows nothing for a team of another session whose leader is alive', () => {
    writeTeam(project, {
      name: 'alive-leader',
      leaderSession: OTHER_SESSION,
      leaderProcess: liveLeader(),
      messages: [report('r-1', ago(HOUR))],
    });

    expect(startBlock(LARGE_BUDGET_MS)).toBeNull();
  });

  it('shows a five-minute-old report of a team whose leader is gone at once, with the takeover command', () => {
    writeTeam(project, {
      name: 'dead-leader',
      leaderSession: OTHER_SESSION,
      leaderProcess: endedLeader(),
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    const block = startBlock(LARGE_BUDGET_MS);
    expect(block?.teams).toEqual(['dead-leader']);
    expect(block?.full).toContain(
      'dead-leader (1 unread report, oldest 5m, its leader session is gone; to lead it here: omc team takeover dead-leader)',
    );
  });

  it('reads a dead leader at once under a fractional observation budget', () => {
    writeTeam(project, {
      name: 'fractional-budget',
      leaderSession: OTHER_SESSION,
      leaderProcess: endedLeader(),
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    expect(startBlock(LARGE_BUDGET_MS + 0.5)?.full).toContain(
      'fractional-budget (1 unread report, oldest 5m, its leader session is gone; to lead it here: omc team takeover fractional-budget)',
    );
  });

  it('reads a live leader as unknown when the observation budget is spent', () => {
    writeTeam(project, {
      name: 'budget-spent',
      leaderSession: OTHER_SESSION,
      leaderProcess: liveLeader(),
      messages: [report('r-1', ago(HOUR))],
    });

    expect(startBlock(1)?.full).toContain('budget-spent (1 unread report, oldest 1h, led by another session)');
  });

  it('reads a dead leader with the production observation budget, without passing one', () => {
    writeTeam(project, {
      name: 'production-budget',
      leaderSession: OTHER_SESSION,
      leaderProcess: endedLeader(),
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    // No observeBudgetMs: the default is the platform's production budget (300 ms, 3000 ms on Windows).
    const block = teamMailStartBlock({ omcRoot: join(project, '.omc'), sessionId: SESSION, env: {}, leaderModule: LEADER_MODULE }) as StartBlock | null;
    expect(block?.full).toContain(
      'production-budget (1 unread report, oldest 5m, its leader session is gone; to lead it here: omc team takeover production-budget)',
    );
  });

  it('shows at once a team of another session whose leader is an earlier session of this Claude, with the takeover command', () => {
    // The host is the process that resolveHostPid names for this env; the block reads the same host, so the record matches it.
    const host = resolveHostPid({});
    writeTeam(project, {
      name: 'earlier-session',
      leaderSession: OTHER_SESSION,
      leaderProcess: leaderRecordOf(host),
      messages: [report('r-1', ago(5 * MINUTE))],
    });

    expect(startBlock(LARGE_BUDGET_MS)?.full).toContain(
      'earlier-session (1 unread report, oldest 5m, led by an earlier session of this Claude; to lead it here: omc team takeover earlier-session)',
    );
  });
});
