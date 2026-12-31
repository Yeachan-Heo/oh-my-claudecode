import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
// Each call loads the whole CLI through tsx, so a loaded runner can take several seconds per call.
const CLI_TIMEOUT_MS = 60_000;
// Standard input is written this long after the command starts; the CLI loads through tsx for longer than this on a typical machine.
const LATE_STDIN_DELAY_MS = 5_000;
const TEAM = 'stdin-team';
const SENDER = { team_name: TEAM, from_worker: 'worker-1', to_worker: 'leader-fixed' };

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Envelope {
  ok: boolean;
  error?: { code: string; message: string };
  data: { task?: { id: string; result?: string }; claimToken?: string };
}

let wd: string;

function runTeamApi(args: string[], stdin?: string): CliRun {
  const { CLAUDECODE: _cc, OMC_SECURITY: _sec, OMC_STATE_DIR: _state, ...cleanEnv } = process.env;
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, 'team', 'api', ...args], {
    cwd: wd,
    input: stdin,
    encoding: 'utf-8',
    timeout: CLI_TIMEOUT_MS,
    env: { ...cleanEnv, HOME: wd, USERPROFILE: wd },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Like runTeamApi, but writes standard input only after `delayMs`, so the input is not there yet when the command starts reading. */
function runTeamApiWithLateStdin(args: string[], stdin: string, delayMs: number): Promise<CliRun> {
  const { CLAUDECODE: _cc, OMC_SECURITY: _sec, OMC_STATE_DIR: _state, ...cleanEnv } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, 'team', 'api', ...args], {
      cwd: wd,
      env: { ...cleanEnv, HOME: wd, USERPROFILE: wd },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', () => { /* the child may exit before the write: nothing to report */ });
    const writer = setTimeout(() => child.stdin.end(stdin), delayMs);
    const killer = setTimeout(() => child.kill(), CLI_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(writer);
      clearTimeout(killer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(writer);
      clearTimeout(killer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** The JSON envelope is the last line the command prints. */
function envelopeOf(run: CliRun): Envelope {
  return JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '') as Envelope;
}

function mailboxPath(worker: string): string {
  return join(wd, '.omc', 'state', 'team', TEAM, 'mailbox', `${worker}.json`);
}

function initTeamState(workerNames: string[] = ['worker-1']): void {
  const base = join(wd, '.omc', 'state', 'team', TEAM);
  for (const dir of ['tasks', ...workerNames.map((name) => `workers/${name}`), 'mailbox', 'events']) {
    mkdirSync(join(base, dir), { recursive: true });
  }
  writeFileSync(join(base, 'config.json'), JSON.stringify({
    name: TEAM,
    task: 'test',
    agent_type: 'executor',
    worker_count: workerNames.length,
    workers: workerNames.map((name, i) => ({ name, index: i + 1, role: 'executor', assigned_tasks: [] })),
    created_at: new Date().toISOString(),
    tmux_session: 'test-session:0',
  }));
}

describe('omc team api standard input', () => {
  beforeEach(() => {
    wd = mkdtempSync(join(tmpdir(), 'omc-team-api-stdin-'));
    initTeamState();
  });

  afterEach(() => {
    rmSync(wd, { recursive: true, force: true });
  });

  it('stores a body typed on standard input exactly, leading spaces and shell syntax included', () => {
    const body = [
      "  run `id`, $(id), it's \"done\", /\\bfoo\\b/, 'a\\n'",
      '    indented second line   ',
    ].join('\n');

    const run = runTeamApi(
      ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
      `${body}\n`,
    );

    expect(run.status).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  });

  it('exits 1 with invalid_input and writes no mailbox for empty input, a repeated body, or a field the operation lacks', () => {
    const cases = [
      { input: SENDER, flags: ['--text-stdin', 'body'], stdin: '', message: 'standard input is empty' },
      { input: { ...SENDER, body: 'typed' }, flags: ['--text-stdin', 'body'], stdin: 'text\n', message: 'body is given twice' },
      { input: SENDER, flags: ['--text-stdin', 'subject'], stdin: 'text\n', message: '--text-stdin subject is not supported for send-message' },
    ];

    for (const testCase of cases) {
      const run = runTeamApi(
        ['send-message', '--input', JSON.stringify(testCase.input), ...testCase.flags, '--json'],
        testCase.stdin,
      );

      expect(run.status).toBe(1);
      const envelope = envelopeOf(run);
      expect(envelope.ok).toBe(false);
      expect(envelope.error?.code).toBe('invalid_input');
      expect(envelope.error?.message).toContain(testCase.message);
      expect(existsSync(mailboxPath('leader-fixed'))).toBe(false);
    }
  });

  it('stores a message given as a JSON object on standard input with --input -', () => {
    const body = "  run `id`, $(id), it's \"done\"\n    indented second line   ";

    const run = runTeamApi(
      ['send-message', '--input', '-', '--json'],
      JSON.stringify({ ...SENDER, body }),
    );

    expect(run.status).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  });

  it('exits 1 with invalid_input and writes no mailbox for JSON on standard input that is malformed or empty', () => {
    for (const stdin of ['{"team_name": ', '']) {
      const run = runTeamApi(['send-message', '--input', '-', '--json'], stdin);

      expect(run.status).toBe(1);
      const envelope = envelopeOf(run);
      expect(envelope.ok).toBe(false);
      expect(envelope.error?.code).toBe('invalid_input');
      expect(envelope.error?.message).toContain('Invalid --input JSON');
      expect(existsSync(mailboxPath('leader-fixed'))).toBe(false);
    }
  });

  it('reads text written to standard input only after the command has started', async () => {
    const body = 'typed after the start';

    const run = await runTeamApiWithLateStdin(
      ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
      `${body}\n`,
      LATE_STDIN_DELAY_MS,
    );

    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, CLI_TIMEOUT_MS);

  it('delivers a broadcast body typed on standard input exactly to every other worker, not back to the sender', () => {
    const body = [
      "  broadcast $(id) it's \"all\"   ",
      '    second line   ',
    ].join('\n');
    initTeamState(['worker-1', 'worker-2', 'worker-3']);

    const run = runTeamApi(
      ['broadcast', '--input', JSON.stringify({ team_name: TEAM, from_worker: 'worker-1' }), '--text-stdin', 'body', '--json'],
      `${body}\n`,
    );

    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    for (const recipient of ['worker-2', 'worker-3']) {
      const mailbox = JSON.parse(readFileSync(mailboxPath(recipient), 'utf-8')) as { messages: Array<{ body: string }> };
      expect(mailbox.messages).toHaveLength(1);
      expect(mailbox.messages[0].body).toBe(body);
    }
    expect(existsSync(mailboxPath('worker-1'))).toBe(false);
  });

  it('stores a task result typed on standard input exactly', () => {
    const result = '  result line one\n    result line two   ';

    const created = runTeamApi([
      'create-task',
      '--input', JSON.stringify({ team_name: TEAM, subject: 'Stdin task', description: 'CLI stdin test' }),
      '--json',
    ]);
    expect(created.status).toBe(0);
    const taskId = envelopeOf(created).data.task?.id;
    expect(typeof taskId).toBe('string');

    const claimed = runTeamApi([
      'claim-task',
      '--input', JSON.stringify({ team_name: TEAM, task_id: taskId, worker: 'worker-1' }),
      '--json',
    ]);
    expect(claimed.status).toBe(0);
    const claimToken = envelopeOf(claimed).data.claimToken;
    expect(typeof claimToken).toBe('string');

    const transitioned = runTeamApi(
      [
        'transition-task-status',
        '--input', JSON.stringify({
          team_name: TEAM,
          task_id: taskId,
          from: 'in_progress',
          to: 'completed',
          claim_token: claimToken,
        }),
        '--text-stdin', 'result',
        '--json',
      ],
      `${result}\n`,
    );

    expect(transitioned.status).toBe(0);
    expect(envelopeOf(transitioned).data.task?.result).toBe(result);
  });
});
