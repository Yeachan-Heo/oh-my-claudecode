import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
// Same resolution as cli-model-profile.test.ts: the CLI runs from a temporary project directory, so the loader is an absolute URL.
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;
// Each run loads the whole CLI through tsx and can take several seconds on a loaded runner; a run is killed after this.
const CLI_TIMEOUT_MS = 60_000;
// A test's limit must be longer than the kill limit of every run it waits for. Some tests start three runs one after another
// (create, claim, transition), so the multi-run limit covers three kill windows plus a margin. vitest.config.ts sets the default
// test timeout to 30 s, which is shorter than one run.
const SINGLE_RUN_TEST_TIMEOUT_MS = CLI_TIMEOUT_MS + 30_000;
const MULTI_RUN_TEST_TIMEOUT_MS = 3 * CLI_TIMEOUT_MS + 30_000;
// The late-input test writes standard input this long after the command has started reading it.
const LATE_STDIN_DELAY_MS = 300;
const STDIN_READ_MARKER = 'omc-test: standard input read started';
// Preloaded after tsx (--import). It writes STDIN_READ_MARKER to stderr when the command starts reading process.stdin. Creating
// process.stdin here also makes the pipe non-blocking, as an import of node:process does.
const STDIN_READ_MARKER_SOURCE = `
const iterate = process.stdin[Symbol.asyncIterator];
process.stdin[Symbol.asyncIterator] = function () {
  process.stderr.write(${JSON.stringify(`${STDIN_READ_MARKER}\n`)});
  return iterate.call(this);
};
`;
const STDIN_READ_MARKER_LOADER = `data:text/javascript,${encodeURIComponent(STDIN_READ_MARKER_SOURCE)}`;
// Preloaded after tsx (--import). It makes fd 0 report as a terminal; every other descriptor still goes to the original tty.isatty.
// syncBuiltinESMExports makes the named import in team.ts see the wrapper.
const STDIN_TERMINAL_SOURCE = `
import tty from 'node:tty';
import { syncBuiltinESMExports } from 'node:module';
const isatty = tty.isatty;
tty.isatty = (fd) => (fd === 0 ? true : isatty(fd));
syncBuiltinESMExports();
`;
const STDIN_TERMINAL_LOADER = `data:text/javascript,${encodeURIComponent(STDIN_TERMINAL_SOURCE)}`;
const TEAM = 'stdin-team';
const SENDER = { team_name: TEAM, from_worker: 'worker-1', to_worker: 'leader-fixed' };

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  /** Standard input, closed right after the command starts. Empty when omitted. */
  stdin?: string;
  /** Standard input written `delayMs` after the command reports that it started reading standard input. Used instead of `stdin`. */
  lateStdin?: { text: string; delayMs: number };
  /** Makes standard input report as a terminal, so the command must refuse to read it. */
  stdinIsTerminal?: boolean;
}

interface Envelope {
  ok: boolean;
  error?: { code: string; message: string };
  data: { task?: { id: string; status?: string; result?: string; error?: string }; claimToken?: string };
}

let wd: string;

/** Runs `omc team api` in the test's project directory and resolves when the process exits. */
function runTeamApi(args: string[], options: RunOptions = {}): Promise<CliRun> {
  const { CLAUDECODE: _cc, OMC_SECURITY: _sec, OMC_STATE_DIR: _state, ...cleanEnv } = process.env;
  const late = options.lateStdin;
  const loaders = ['--import', TSX_LOADER];
  if (options.stdinIsTerminal) loaders.push('--import', STDIN_TERMINAL_LOADER);
  if (late) loaders.push('--import', STDIN_READ_MARKER_LOADER);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...loaders, CLI_ENTRY, 'team', 'api', ...args], {
      cwd: wd,
      env: { ...cleanEnv, HOME: wd, USERPROFILE: wd },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let lateWriter: NodeJS.Timeout | undefined;
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (late && lateWriter === undefined && stderr.includes(STDIN_READ_MARKER)) {
        lateWriter = setTimeout(() => child.stdin.end(late.text), late.delayMs);
      }
    });
    child.stdin.on('error', () => { /* the command may exit without reading standard input: nothing to report */ });
    if (!late) child.stdin.end(options.stdin ?? '');
    const killer = setTimeout(() => child.kill(), CLI_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(killer);
      clearTimeout(lateWriter);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(killer);
      clearTimeout(lateWriter);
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

/** Creates a task and claims it as worker-1; returns the two values a transition needs. */
async function createClaimedTask(): Promise<{ taskId: string; claimToken: string }> {
  const created = await runTeamApi([
    'create-task',
    '--input', JSON.stringify({ team_name: TEAM, subject: 'Stdin task', description: 'CLI stdin test' }),
    '--json',
  ]);
  expect(created.status).toBe(0);
  const taskId = envelopeOf(created).data.task?.id;
  expect(typeof taskId).toBe('string');

  const claimed = await runTeamApi([
    'claim-task',
    '--input', JSON.stringify({ team_name: TEAM, task_id: taskId, worker: 'worker-1' }),
    '--json',
  ]);
  expect(claimed.status).toBe(0);
  const claimToken = envelopeOf(claimed).data.claimToken;
  expect(typeof claimToken).toBe('string');
  return { taskId: String(taskId), claimToken: String(claimToken) };
}

/** Runs every case at once and checks that each one is refused with invalid_input and writes no mailbox. */
async function expectRefusals(cases: Array<{ name: string; args: string[]; stdin?: string; stdinIsTerminal?: boolean; message: string }>): Promise<void> {
  const runs = await Promise.all(cases.map((testCase) => runTeamApi(testCase.args, { stdin: testCase.stdin, stdinIsTerminal: testCase.stdinIsTerminal })));
  for (const [index, run] of runs.entries()) {
    const { name, message } = cases[index];
    expect(run.status, `${name}\n${run.stderr}`).toBe(1);
    const envelope = envelopeOf(run);
    expect(envelope.ok, name).toBe(false);
    expect(envelope.error?.code, name).toBe('invalid_input');
    expect(envelope.error?.message, name).toContain(message);
    expect(existsSync(mailboxPath('leader-fixed')), name).toBe(false);
  }
}

describe('omc team api standard input', () => {
  beforeEach(() => {
    wd = mkdtempSync(join(tmpdir(), 'omc-team-api-stdin-'));
    initTeamState();
  });

  afterEach(() => {
    rmSync(wd, { recursive: true, force: true });
  });

  it('stores a body typed on standard input exactly, leading spaces and shell syntax included', async () => {
    const body = [
      "  run `id`, $(id), it's \"done\", /\\bfoo\\b/, 'a\\n'",
      '    indented second line   ',
    ].join('\n');

    const run = await runTeamApi(
      ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
      { stdin: `${body}\n` },
    );

    expect(run.status).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('exits 1 with invalid_input and writes no mailbox for empty input, a repeated body, or a field the operation lacks', async () => {
    await expectRefusals([
      { name: 'empty standard input', args: ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'], stdin: '', message: 'standard input is empty' },
      { name: 'body given twice', args: ['send-message', '--input', JSON.stringify({ ...SENDER, body: 'typed' }), '--text-stdin', 'body', '--json'], stdin: 'text\n', message: 'body is given twice' },
      // If the duplicate check happened after reading standard input, the terminal would be reported instead.
      { name: 'body given twice on a terminal', args: ['send-message', '--input', JSON.stringify({ ...SENDER, body: 'typed' }), '--text-stdin', 'body', '--json'], stdin: 'text\n', stdinIsTerminal: true, message: 'body is given twice' },
      { name: 'field the operation lacks', args: ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'subject', '--json'], stdin: 'text\n', message: '--text-stdin subject is not supported for send-message' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('stores a message given as a JSON object on standard input with --input -', async () => {
    const body = "  run `id`, $(id), it's \"done\"\n    indented second line   ";

    const run = await runTeamApi(
      ['send-message', '--input', '-', '--json'],
      { stdin: JSON.stringify({ ...SENDER, body }) },
    );

    expect(run.status).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('reads JSON on standard input that starts with a byte order mark as if the mark were absent', async () => {
    const body = 'JSON after a byte order mark';

    const run = await runTeamApi(
      ['send-message', '--input', '-', '--json'],
      { stdin: `\uFEFF${JSON.stringify({ ...SENDER, body })}` },
    );

    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('stores text on standard input that starts with a byte order mark without the mark', async () => {
    const body = 'text after a byte order mark';

    const run = await runTeamApi(
      ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
      { stdin: `\uFEFF${body}\n` },
    );

    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('exits 1 with invalid_input and writes no mailbox for JSON on standard input that is malformed or empty', async () => {
    await expectRefusals([
      { name: 'malformed JSON', args: ['send-message', '--input', '-', '--json'], stdin: '{"team_name": ', message: 'Invalid --input JSON' },
      { name: 'empty JSON', args: ['send-message', '--input', '-', '--json'], stdin: '', message: 'Invalid --input JSON' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('reads text written to standard input only after the command has started reading it', async () => {
    const body = 'typed after the start';

    const run = await runTeamApi(
      ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
      { lateStdin: { text: `${body}\n`, delayMs: LATE_STDIN_DELAY_MS } },
    );

    // The marker proves the command reached its standard-input read; the text was written after that point.
    expect(run.stderr).toContain(STDIN_READ_MARKER);
    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    const mailbox = JSON.parse(readFileSync(mailboxPath('leader-fixed'), 'utf-8')) as { messages: Array<{ body: string }> };
    expect(mailbox.messages[0].body).toBe(body);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('refuses a second use of standard input in any order, with invalid_input and no mailbox', async () => {
    const jsonStdin = JSON.stringify({ ...SENDER, body: 'typed' });
    const textStdin = 'text\n';
    // The stdin supplied is valid for the flag that would win if the second flag were ignored, so a success here would show up as a failure.
    await expectRefusals([
      { name: '--input - then --text-stdin body', args: ['send-message', '--input', '-', '--text-stdin', 'body', '--json'], stdin: jsonStdin, message: 'standard input can be used only once' },
      { name: '--text-stdin body then --input -', args: ['send-message', '--text-stdin', 'body', '--input', '-', '--json'], stdin: jsonStdin, message: 'standard input can be used only once' },
      { name: '--input - twice', args: ['send-message', '--input', '-', '--input', '-', '--json'], stdin: jsonStdin, message: 'standard input can be used only once' },
      { name: '--text-stdin body twice', args: ['send-message', '--text-stdin', 'body', '--text-stdin', 'body', '--json'], stdin: textStdin, message: 'standard input can be used only once' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('refuses repeated or mixed --input sources before reading standard input, with invalid_input and no mailbox', async () => {
    const inline = JSON.stringify({ ...SENDER, body: 'inline body' });
    const fromStdin = JSON.stringify({ ...SENDER, body: 'stdin body' });
    // Each case supplies valid payloads for both sources, so an accepted call would store a message.
    await expectRefusals([
      { name: '--input - then --input json', args: ['send-message', '--input', '-', '--input', inline, '--json'], stdin: fromStdin, message: '--input can be given only once' },
      { name: '--input json then --input -', args: ['send-message', '--input', inline, '--input', '-', '--json'], stdin: fromStdin, message: '--input can be given only once' },
      { name: '--input json twice', args: ['send-message', '--input', inline, '--input', JSON.stringify({ ...SENDER, body: 'second body' }), '--json'], message: '--input can be given only once' },
      { name: '--input= json then --input -', args: ['send-message', `--input=${inline}`, '--input', '-', '--json'], stdin: fromStdin, message: '--input can be given only once' },
      { name: '--input - then --input= json', args: ['send-message', '--input', '-', `--input=${inline}`, '--json'], stdin: fromStdin, message: '--input can be given only once' },
      // If the refusal happened after reading standard input, the terminal would be reported instead.
      { name: '--input - then --input json on a terminal', args: ['send-message', '--input', '-', '--input', inline, '--json'], stdin: fromStdin, stdinIsTerminal: true, message: '--input can be given only once' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('refuses standard input that is a terminal, for --input - and for --text-stdin, with invalid_input and no mailbox', async () => {
    // Each case's standard input holds the body, so a run that ignored the refusal would store a message.
    const terminalMessage = 'standard input is a terminal; pass the text through a here-document';
    await expectRefusals([
      {
        name: '--input - on a terminal',
        args: ['send-message', '--input', '-', '--json'],
        stdin: JSON.stringify({ ...SENDER, body: 'typed' }),
        stdinIsTerminal: true,
        message: terminalMessage,
      },
      {
        name: '--text-stdin body on a terminal',
        args: ['send-message', '--input', JSON.stringify(SENDER), '--text-stdin', 'body', '--json'],
        stdin: 'typed\n',
        stdinIsTerminal: true,
        message: terminalMessage,
      },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('refuses an option that is missing its value, an unknown argument, and an unknown operation with invalid_input and no mailbox', async () => {
    await expectRefusals([
      { name: '--input without a value', args: ['send-message', '--json', '--input'], message: 'Missing value after --input' },
      { name: '--text-stdin without a value', args: ['send-message', '--json', '--text-stdin'], message: 'Missing value after --text-stdin' },
      { name: 'unknown argument', args: ['send-message', '--input', JSON.stringify(SENDER), '--bogus', '--json'], message: 'Unknown argument for "omc team api": --bogus' },
      { name: 'unknown operation', args: ['no-such-op', '--json'], message: 'Usage: omc team api <operation>' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('refuses standard input that is valid JSON but not an object, and a literal --input=-, with invalid_input and no mailbox', async () => {
    await expectRefusals([
      { name: 'JSON array on standard input', args: ['send-message', '--input', '-', '--json'], stdin: JSON.stringify([SENDER]), message: 'Invalid --input JSON: input must be a JSON object' },
      { name: 'null on standard input', args: ['send-message', '--input', '-', '--json'], stdin: 'null\n', message: 'Invalid --input JSON: input must be a JSON object' },
      { name: '--input=- is a literal, not standard input', args: ['send-message', '--input=-', '--json'], stdin: JSON.stringify(SENDER), message: 'Invalid --input JSON: ' },
    ]);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('delivers a broadcast body typed on standard input exactly to every other worker, not back to the sender', async () => {
    const body = [
      "  broadcast $(id) it's \"all\"   ",
      '    second line   ',
    ].join('\n');
    initTeamState(['worker-1', 'worker-2', 'worker-3']);

    const run = await runTeamApi(
      ['broadcast', '--input', JSON.stringify({ team_name: TEAM, from_worker: 'worker-1' }), '--text-stdin', 'body', '--json'],
      { stdin: `${body}\n` },
    );

    expect(run.status, run.stderr).toBe(0);
    expect(envelopeOf(run).ok).toBe(true);
    for (const recipient of ['worker-2', 'worker-3']) {
      const mailbox = JSON.parse(readFileSync(mailboxPath(recipient), 'utf-8')) as { messages: Array<{ body: string }> };
      expect(mailbox.messages).toHaveLength(1);
      expect(mailbox.messages[0].body).toBe(body);
    }
    expect(existsSync(mailboxPath('worker-1'))).toBe(false);
  }, SINGLE_RUN_TEST_TIMEOUT_MS);

  it('stores a task result typed on standard input exactly', async () => {
    const result = '  result line one\n    result line two   ';
    const { taskId, claimToken } = await createClaimedTask();

    const transitioned = await runTeamApi(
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
      { stdin: `${result}\n` },
    );

    expect(transitioned.status).toBe(0);
    expect(envelopeOf(transitioned).data.task?.result).toBe(result);
  }, MULTI_RUN_TEST_TIMEOUT_MS);

  it('stores a task error typed on standard input exactly and marks the task failed', async () => {
    const error = '  error line one\n    error line two   ';
    const { taskId, claimToken } = await createClaimedTask();

    const transitioned = await runTeamApi(
      [
        'transition-task-status',
        '--input', JSON.stringify({
          team_name: TEAM,
          task_id: taskId,
          from: 'in_progress',
          to: 'failed',
          claim_token: claimToken,
        }),
        '--text-stdin', 'error',
        '--json',
      ],
      { stdin: `${error}\n` },
    );

    expect(transitioned.status, transitioned.stderr).toBe(0);
    expect(envelopeOf(transitioned).ok).toBe(true);
    expect(envelopeOf(transitioned).data.task).toMatchObject({ status: 'failed', error });
    expect(envelopeOf(transitioned).data.task?.result).toBeUndefined();
  }, MULTI_RUN_TEST_TIMEOUT_MS);
});
