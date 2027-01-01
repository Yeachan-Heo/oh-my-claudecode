// Stop reports of a team worker, run through the persistent-mode script and through its template. Every run has its own team
// fixture under the system temp dir; the team name, ids and tokens are invented.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';
import { copyHookLibDir } from './helpers/hook-lib.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NODE = process.execPath;
const SCRIPT_PATH = join(root, 'scripts', 'persistent-mode.mjs');
const lane = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-worker-stop-')));
const TEMPLATE_ROOT = join(lane, 'template');
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'persistent-mode.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
// The same template tree without the report library: the hook must still release the Stop.
const LIBLESS_ROOT = join(lane, 'template-without-report-library');
cpSync(TEMPLATE_ROOT, LIBLESS_ROOT, { recursive: true });
rmSync(join(LIBLESS_ROOT, 'hooks', 'lib', 'team-worker-reports.mjs'));
// The same scripts tree without the report library: the script must answer as it does with the library while the switch is off.
const SCRIPTS_LIBLESS = join(lane, 'scripts-without-report-library');
cpSync(join(root, 'scripts'), SCRIPTS_LIBLESS, { recursive: true });
rmSync(join(SCRIPTS_LIBLESS, 'lib', 'team-worker-reports.mjs'));
afterAll(() => rmSync(lane, { recursive: true, force: true }));

const HOOKS: Array<[string, string]> = [
  ['scripts/persistent-mode.mjs', SCRIPT_PATH],
  ['templates/hooks/persistent-mode.mjs', TEMPLATE_PATH],
];
const TEAM = 'team-alpha';
const WORKER = 'worker-1';
const ATTEMPT = 'attempt-7f3';
const TOKEN = '6f1d2c3e-9a8b-4c7d-8e9f-0a1b2c3d4e5f';
const NEW_TOKEN = '0b9c8d7e-1f2a-4b3c-9d8e-7f6a5b4c3d2e';
const MINUTE = 60_000;
const TIMEOUT = 60_000;
let seq = 0;

const isoAgo = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();
const isoIn = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();

interface Fixture {
  cwd: string;
  teamRoot: string;
  workerDir: string;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function patchConfig(fixture: Fixture, patch: Record<string, unknown>): void {
  const path = join(fixture.teamRoot, 'config.json');
  writeJson(path, { ...JSON.parse(readFileSync(path, 'utf8')), ...patch });
}

function taskRecord(token: string, leasedUntil: string) {
  return {
    id: '1',
    subject: 'Fix the parser',
    description: 'test fixture',
    status: 'in_progress',
    owner: WORKER,
    claim: { owner: WORKER, token, leased_until: leasedUntil },
    created_at: isoAgo(30),
    version: 2,
  };
}

const ackMessage = {
  message_id: 'm-ack',
  from_worker: WORKER,
  to_worker: 'leader-fixed',
  body: 'ACK: worker-1 initialized',
  created_at: isoAgo(20),
};

// A team with one task claimed by the worker. The leader mailbox holds the given messages.
function teamFixture(
  label: string,
  { token = TOKEN, leasedUntil = isoIn(15), leaderMessages = [ackMessage] }: {
    token?: string;
    leasedUntil?: string;
    leaderMessages?: Array<Record<string, unknown>>;
  } = {},
): Fixture {
  seq += 1;
  const cwd = join(lane, `${label}-${seq}`);
  const teamRoot = join(cwd, '.omc', 'state', 'team', TEAM);
  const workerDir = join(teamRoot, 'workers', WORKER);
  writeJson(join(teamRoot, 'config.json'), {
    name: TEAM,
    task: 'test',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'team-alpha-session',
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: ['1'] }],
    created_at: isoAgo(60),
    next_task_id: 2,
    lifecycle_state: 'active',
  });
  writeJson(join(teamRoot, 'tasks', 'task-1.json'), taskRecord(token, leasedUntil));
  writeJson(join(teamRoot, 'mailbox', 'leader-fixed.json'), { worker: 'leader-fixed', messages: leaderMessages });
  writeJson(join(teamRoot, 'mailbox', `${WORKER}.json`), { worker: WORKER, messages: [] });
  writeJson(join(workerDir, 'status.json'), { state: 'working', updated_at: isoAgo(1) });
  return { cwd, teamRoot, workerDir };
}

// The environment of a worker process: the given variables only (undefined values are dropped), plus PATH and a per-run HOME.
function workerEnv(fixture: Fixture, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {
    PATH: process.env.PATH ?? '',
    HOME: lane,
    OMC_TEAM_WORKER_REPORTS: '1',
    OMC_TEAM_WORKER: `${TEAM}/${WORKER}`,
    OMC_TEAM_STATE_ROOT: fixture.teamRoot,
    OMC_TEAM_LEADER_CWD: fixture.cwd,
    OMC_WORKER_LAUNCH_ATTEMPT_ID: ATTEMPT,
    ...extra,
  };
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined)) as NodeJS.ProcessEnv;
}

// The last line of the hook's output is its JSON answer.
function decisionOf(stdout: string): { decision?: string; reason?: string; continue?: boolean } {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

function runStop(
  hook: string,
  fixture: Fixture,
  env: NodeJS.ProcessEnv,
  extra: Record<string, unknown> = {},
): { decision: ReturnType<typeof decisionOf> } {
  const input = JSON.stringify({ session_id: 'sess-team-stop', cwd: fixture.cwd, hook_event_name: 'Stop', ...extra });
  const result = spawnSync(NODE, [hook], { cwd: fixture.cwd, env, input, encoding: 'utf8', timeout: TIMEOUT });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  return { decision: decisionOf(result.stdout) };
}

const stopReportExists = (fixture: Fixture) => existsSync(join(fixture.workerDir, 'stop-report.json'));

// The --text-stdin field of a command block, or null for a command that takes no free text.
const textFieldOf = (block: string): string | null => /--text-stdin ([a-z_]+)/.exec(block)?.[1] ?? null;

// The command blocks of a Stop reason, one per command, each without its bash fence.
const bashBlocks = (reason: string | undefined): string[] =>
  [...(reason ?? '').matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1]);

// A command block with its here-document body replaced by the given text. The first and last lines are the command and OMC_TEXT.
const withText = (block: string, text: string): string => {
  const lines = block.split('\n');
  return [lines[0], ...text.split('\n'), lines[lines.length - 1]].join('\n');
};

// Free text that no shell may run: a command substitution, backticks, an apostrophe, a word-boundary escape and a second line.
const HOSTILE = "  $(touch pwned) `id` it's \\bfoo\nsecond line: $HOME \"quoted\"";

describe.each(HOOKS)('%s as a team worker stop', (_name, hook) => {
  it('blocks a claimed task in progress when the leader has only the ACK', () => {
    const fixture = teamFixture('live');
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain(TOKEN);
    expect(decision.reason).toContain('transition-task-status');
  }, TIMEOUT);

  it('asks for a send-message, not a status change, once the lease has run out', () => {
    const fixture = teamFixture('expired', { leasedUntil: isoAgo(1) });
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain('send-message');
    expect(decision.reason).not.toContain('transition-task-status');
  }, TIMEOUT);

  it('sends the free text of an active claim on standard input, one command per option', () => {
    const fixture = teamFixture('text-active');
    const blocks = bashBlocks(runStop(hook, fixture, workerEnv(fixture)).decision.reason);
    expect(blocks.map(textFieldOf)).toEqual(['result', 'error', 'body']);
    expect(blocks[0].split('\n')[0]).toMatch(/ --text-stdin result --json <<'OMC_TEXT'$/);
    expect(blocks[0]).toContain(`"claim_token":"${TOKEN}"`);
    expect(blocks[0]).not.toContain('"result"');
    expect(blocks[0]).toContain('Summary: <what changed>\nVerification: <checks run>\nSubagent skip reason: ');
  }, TIMEOUT);

  it('sends the report of an expired claim on standard input, as a report', () => {
    const fixture = teamFixture('text-expired', { leasedUntil: isoAgo(1) });
    const blocks = bashBlocks(runStop(hook, fixture, workerEnv(fixture)).decision.reason);
    expect(blocks.map(textFieldOf)).toEqual(['body']);
    expect(blocks[0].split('\n')[0]).toMatch(/ send-message --input '\{.*"kind":"report"\}' --text-stdin body --json <<'OMC_TEXT'$/);
  }, TIMEOUT);

  it.skipIf(process.platform === 'win32')('runs every command of the reasons in bash and passes the free text through unread', () => {
    const active = teamFixture('run-active');
    const expired = teamFixture('run-expired', { leasedUntil: isoAgo(1) });
    const blocks = [
      ...bashBlocks(runStop(hook, active, workerEnv(active)).decision.reason),
      ...bashBlocks(runStop(hook, expired, workerEnv(expired)).decision.reason),
    ];
    expect(blocks).toHaveLength(4);
    // A fake omc that records its arguments and its standard input.
    const bin = join(lane, 'fake-bin');
    const seen = join(lane, 'fake-seen');
    const cwd = join(lane, 'fake-cwd');
    mkdirSync(bin, { recursive: true });
    mkdirSync(seen, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, 'omc'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}/argv'\ncat > '${seen}/stdin'\n`, { mode: 0o755 });
    const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, HOME: lane };
    for (const block of blocks) {
      const command = withText(block, HOSTILE);
      expect(evaluateRoleBash(command, 'readonly', { teamApi: true }).ok).toBe(true);
      const run = spawnSync('bash', ['-c', command], { cwd, env, encoding: 'utf8', timeout: TIMEOUT });
      expect(run.status, run.stderr).toBe(0);
      expect(readFileSync(join(seen, 'stdin'), 'utf8')).toBe(`${HOSTILE}\n`);
      const argv = readFileSync(join(seen, 'argv'), 'utf8').split('\n');
      expect(argv[argv.indexOf('--text-stdin') + 1]).toBe(textFieldOf(block));
    }
    expect(existsSync(join(cwd, 'pwned'))).toBe(false);
  }, TIMEOUT);

  it('blocks a claim once: a repeat Stop is released, and a new claim token is blocked again', () => {
    const fixture = teamFixture('repeat');
    const env = workerEnv(fixture);
    expect(runStop(hook, fixture, env).decision.decision).toBe('block');
    expect(runStop(hook, fixture, env).decision.decision).toBeUndefined();
    writeJson(join(fixture.teamRoot, 'tasks', 'task-1.json'), taskRecord(NEW_TOKEN, isoIn(15)));
    const again = runStop(hook, fixture, env).decision;
    expect(again.decision).toBe('block');
    expect(again.reason).toContain(NEW_TOKEN);
  }, TIMEOUT);

  it('releases a Stop while background work runs, and blocks the next Stop without it', () => {
    const fixture = teamFixture('background');
    const env = workerEnv(fixture);
    const running = runStop(hook, fixture, env, {
      background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'npm test' }],
    });
    expect(running.decision.decision).toBeUndefined();
    expect(stopReportExists(fixture)).toBe(false);
    expect(runStop(hook, fixture, env).decision.decision).toBe('block');
    expect(stopReportExists(fixture)).toBe(true);
  }, TIMEOUT);

  it('stays silent after the worker reports to the leader, and blocks again after a newer leader message', () => {
    const need = {
      message_id: 'm-need',
      from_worker: WORKER,
      to_worker: 'leader-fixed',
      body: 'Need a decision on X',
      created_at: isoAgo(2),
    };
    const fixture = teamFixture('reported', { leaderMessages: [ackMessage, need] });
    const env = workerEnv(fixture);
    expect(runStop(hook, fixture, env).decision.decision).toBeUndefined();
    writeJson(join(fixture.teamRoot, 'mailbox', `${WORKER}.json`), {
      worker: WORKER,
      messages: [{ message_id: 'm-reply', from_worker: 'leader-fixed', to_worker: WORKER, body: 'Use option A', created_at: isoAgo(1) }],
    });
    expect(runStop(hook, fixture, env).decision.decision).toBe('block');
  }, TIMEOUT);

  // Each case changes one part of an otherwise blocking team: the Stop is released and no record is written.
  it.each<[string, (fixture: Fixture) => void, Record<string, unknown>]>([
    [
      'the worker status is blocked on this task',
      (f) => writeJson(join(f.workerDir, 'status.json'), { state: 'blocked', current_task_id: '1', updated_at: isoAgo(1) }),
      {},
    ],
    [
      'the worker status is blocked with no current task',
      (f) => writeJson(join(f.workerDir, 'status.json'), { state: 'blocked', current_task_id: '', updated_at: isoAgo(1) }),
      {},
    ],
    ['the team is shutting down', (f) => patchConfig(f, { lifecycle_state: 'shutting_down' }), {}],
    ['the team is stopped', (f) => patchConfig(f, { lifecycle_state: 'stopped' }), {}],
    ['config.json cannot be read', (f) => writeFileSync(join(f.teamRoot, 'config.json'), '{not json'), {}],
    ['the Stop re-enters (stop_hook_active)', () => {}, { stop_hook_active: true }],
    ['the Stop comes from a subagent (agent_id)', () => {}, { agent_id: 'agent-1' }],
  ])('releases the Stop and writes no record when %s', (_label, arrange, extra) => {
    const fixture = teamFixture('silent');
    arrange(fixture);
    const { decision } = runStop(hook, fixture, workerEnv(fixture), extra);
    expect(decision.decision).toBeUndefined();
    expect(stopReportExists(fixture)).toBe(false);
  }, TIMEOUT);

  it.each<[string, Record<string, string | undefined>]>([
    ['the switch is unset', { OMC_TEAM_WORKER_REPORTS: undefined }],
    ['the switch is 0', { OMC_TEAM_WORKER_REPORTS: '0' }],
    ['the switch is true', { OMC_TEAM_WORKER_REPORTS: 'true' }],
    ['OMC_TEAM_WORKER is unset', { OMC_TEAM_WORKER: undefined }],
  ])('releases the Stop and writes no record when %s', (_label, extra) => {
    const fixture = teamFixture('switch');
    const { decision } = runStop(hook, fixture, workerEnv(fixture, extra));
    expect(decision.decision).toBeUndefined();
    expect(stopReportExists(fixture)).toBe(false);
  }, TIMEOUT);

  it('blocks a claim the worker rejected after the leader asked it to shut down', () => {
    const fixture = teamFixture('rejected-shutdown');
    writeJson(join(fixture.workerDir, 'shutdown-request.json'), { from: 'leader-fixed', requested_at: isoAgo(2) });
    writeJson(join(fixture.workerDir, 'shutdown-ack.json'), { status: 'reject', reason: 'still working', updated_at: isoAgo(1) });
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBe('block');
    expect(decision.reason).toContain(TOKEN);
  }, TIMEOUT);

  it('releases the Stop when the shutdown request is newer than the rejection', () => {
    const fixture = teamFixture('newer-shutdown');
    writeJson(join(fixture.workerDir, 'shutdown-ack.json'), { status: 'reject', reason: 'still working', updated_at: isoAgo(3) });
    writeJson(join(fixture.workerDir, 'shutdown-request.json'), { from: 'leader-fixed', requested_at: isoAgo(1) });
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBeUndefined();
    expect(stopReportExists(fixture)).toBe(false);
  }, TIMEOUT);

  it.each<[string, (fixture: Fixture) => void]>([
    ['no answer', () => undefined],
    ['an accept', (f) => writeJson(join(f.workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: isoAgo(1) })],
    ['an unreadable answer', (f) => writeFileSync(join(f.workerDir, 'shutdown-ack.json'), '{not json')],
  ])('releases the Stop on a shutdown request with %s', (_label, answer) => {
    const fixture = teamFixture('shutdown-without-rejection');
    writeJson(join(fixture.workerDir, 'shutdown-request.json'), { from: 'leader-fixed', requested_at: isoAgo(2) });
    answer(fixture);
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBeUndefined();
    expect(stopReportExists(fixture)).toBe(false);
  }, TIMEOUT);

  it('does not count the automatic provider-error notice as a report', () => {
    const notice = {
      message_id: 'm-notice',
      from_worker: WORKER,
      to_worker: 'leader-fixed',
      body: `Worker ${WORKER} stopped on a provider error: rate_limited. Its open tasks are not finished.`,
      created_at: isoAgo(2),
    };
    const fixture = teamFixture('provider-notice', { leaderMessages: [ackMessage, notice] });
    const { decision } = runStop(hook, fixture, workerEnv(fixture));
    expect(decision.decision).toBe('block');
  }, TIMEOUT);

  it('releases the Stop when stop-report.json cannot be written', () => {
    const fixture = teamFixture('unwritable');
    mkdirSync(join(fixture.workerDir, 'stop-report.json'));
    expect(runStop(hook, fixture, workerEnv(fixture)).decision.decision).toBeUndefined();
  }, TIMEOUT);
});

describe('the Stop with the switch unset and no lib/team-worker-reports.mjs', () => {
  it.each<[string, string, string]>([
    ['scripts/persistent-mode.mjs', SCRIPT_PATH, join(SCRIPTS_LIBLESS, 'persistent-mode.mjs')],
    ['templates/hooks/persistent-mode.mjs', TEMPLATE_PATH, join(LIBLESS_ROOT, 'hooks', 'persistent-mode.mjs')],
  ])('answers the same as with the library: %s', (_name, withLibrary, withoutLibrary) => {
    // A blocking team: with the switch on, the Stop would be sent back. With it unset, both answers release the Stop.
    const switchOff: Record<string, string | undefined> = { OMC_TEAM_WORKER_REPORTS: undefined };
    const withFile = teamFixture('parity-with-library');
    const withoutFile = teamFixture('parity-without-library');
    const answered = runStop(withLibrary, withFile, workerEnv(withFile, switchOff));
    const answeredWithout = runStop(withoutLibrary, withoutFile, workerEnv(withoutFile, switchOff));
    expect(answered.decision.decision).toBeUndefined();
    expect(answeredWithout).toEqual(answered);
    expect(stopReportExists(withFile)).toBe(false);
    expect(stopReportExists(withoutFile)).toBe(false);
  }, TIMEOUT);
});

describe('templates/hooks/persistent-mode.mjs without lib/team-worker-reports.mjs', () => {
  it('releases the Stop of a team worker that would otherwise be blocked', () => {
    const fixture = teamFixture('libless');
    const { decision } = runStop(join(LIBLESS_ROOT, 'hooks', 'persistent-mode.mjs'), fixture, workerEnv(fixture));
    expect(decision.decision).toBeUndefined();
  }, TIMEOUT);
});
