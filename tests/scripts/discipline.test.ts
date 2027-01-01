/**
 * Discipline mode (OMC_DISCIPLINE or ~/.omc/discipline.json). The PostToolUse hook counts each edit and each passing
 * verification command; the Stop gate refuses a completion claim while an edit has no verification after it. The hooks run
 * as production entries (`node scripts/run.cjs scripts/<hook>`) with the payload on stdin, in a sandbox HOME and a project
 * directory `ws`. The gate and the switch are also called in process, with HOME pointed at the same sandbox.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DISCIPLINE_UNWRITTEN_MESSAGE, evaluateEndGates, requireFinalize, settleEndGate } from '../../scripts/lib/end-gates.mjs';
import { DISCIPLINE_DIRECTIVE, disciplineOn, isVerifyCommand, recordDisciplineEvent, recordDisciplinePass } from '../../scripts/lib/discipline.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'discipline-session';
const ON = { OMC_DISCIPLINE: '1' };

let dir: string;
let ws: string;
let savedHome: string | undefined;
let savedSwitch: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'discipline-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  // The workspace marker lets the hooks anchor the state under ws/.omc without the session-start refusal on stderr.
  writeFileSync(join(ws, '.omc-workspace'), '');
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
  savedHome = process.env.HOME;
  savedSwitch = process.env.OMC_DISCIPLINE;
  process.env.HOME = dir;
  delete process.env.OMC_DISCIPLINE;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedSwitch === undefined) delete process.env.OMC_DISCIPLINE; else process.env.OMC_DISCIPLINE = savedSwitch;
  rmSync(dir, { recursive: true, force: true });
});

/** One hook run on stdin in the project `ws`, with the sandbox HOME. Returns the stdout of the hook as text. */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string>): string {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  expect(run.error?.message ?? run.stderr, 'the hook ends cleanly').toBe('');
  return run.stdout;
}

const POST_EDIT = (env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
}, env);

const POST_BASH = (command: string, env: Record<string, string>, stdout = 'ok') => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout, stderr: '' },
}, env);

/** The Stop gate for one assistant message, in process. The omc root is the one the hooks wrote into. */
function stop(message: string) {
  return evaluateEndGates({ directory: ws, omcRoot: omcRootOfState(), sessionId: SID, data: { last_assistant_message: message } });
}

/** A block that goes out spends its counter: the caller calls the block's count() when it emits the block. */
function emitted(result: unknown): void {
  expect(result).toMatchObject({ decision: 'block' });
  (result as { count: () => void }).count();
}

/** The state file that the hooks wrote in the sandbox, and the omc root above it. */
function omcRootOfState(): string {
  const found: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name === 'discipline.json') found.push(child);
    }
  };
  walk(dir);
  expect(found, 'exactly one discipline.json in the sandbox').toHaveLength(1);
  return resolve(found[0], '..', '..', '..', '..');
}

function readState(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(omcRootOfState(), 'state', 'sessions', SID, 'discipline.json'), 'utf8')) as Record<string, unknown>;
}

// The standalone template loads its lib from ./lib: that is the installed shape, a copy of scripts/lib next to the template.
const installed = new Set<string>();
function installTemplate(): string {
  const hooks = join(dir, 'hooks');
  if (!installed.has(dir)) {
    mkdirSync(hooks, { recursive: true });
    cpSync(join(REPO, 'scripts', 'lib'), join(hooks, 'lib'), { recursive: true });
    cpSync(join(REPO, 'templates', 'hooks', 'persistent-mode.mjs'), join(hooks, 'persistent-mode.mjs'));
    installed.add(dir);
  }
  return join(hooks, 'persistent-mode.mjs');
}

// The state lock's line when it cannot verify the owner of the counter's lock file (scripts/lib/state-lock.mjs).
const LOCK_UNVERIFIABLE_LINE = /^\[omc-lock\] state_mutation_lock_unverifiable: .+discipline\.json\.mutation\.lock$/;

/** One Stop of the hook in the project `ws` with a completion claim: its last JSON line and its stderr lines. Shared by the counter and the ultragoal describes. */
function stopRun(which: 'scripts' | 'template', payload: Record<string, unknown>, env: Record<string, string> = {}): { out: Record<string, unknown>; stderr: string[]; stdout: string[] } {
  const argv = which === 'scripts' ? [RUN_CJS, join('scripts', 'persistent-mode.mjs')] : [installTemplate()];
  const run = spawnSync(process.execPath, argv, {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, hook_event_name: 'Stop', last_assistant_message: 'Fixed the bug.', ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...ON, ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  expect(run.error?.message ?? '', 'the hook ends cleanly').toBe('');
  const lines = run.stdout.trim().split('\n').filter(Boolean);
  return { out: JSON.parse(lines[lines.length - 1]) as Record<string, unknown>, stderr: run.stderr.split('\n').filter(Boolean), stdout: lines };
}

/** stderr is the state lock's unverifiable line and nothing else. */
function expectOnlyLockLine(stderr: string[]): void {
  expect(stderr.some((line) => LOCK_UNVERIFIABLE_LINE.test(line)), 'stderr names the unverifiable counter lock').toBe(true);
  expect(stderr.filter((line) => !LOCK_UNVERIFIABLE_LINE.test(line)), 'stderr has no other line').toEqual([]);
}

describe('discipline switch', () => {
  it('is off by default', () => {
    expect(disciplineOn({})).toBe(false);
  });

  it('OMC_DISCIPLINE=1 turns it on and OMC_DISCIPLINE=0 turns it off, even when the config file enables it', () => {
    mkdirSync(join(dir, '.omc'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'discipline.json'), JSON.stringify({ enabled: true, since: '2026-12-18T00:00:00.000Z' }));
    expect(disciplineOn({})).toBe(true);
    expect(disciplineOn({ OMC_DISCIPLINE: '0' })).toBe(false);
    expect(disciplineOn({ OMC_DISCIPLINE: '1' })).toBe(true);
  });
});

describe('isVerifyCommand', () => {
  it.each([
    'npx vitest run',
    'npm test',
    'pytest -q',
    'cargo test',
    'go test ./...',
    'npx tsc --noEmit',
    'eslint src',
    'ruff check .',
    'make test',
    'FOO=1 npx vitest run',
    'npm run test',
    'npm run lint',
    'npm run typecheck',
    'npm run test:run',
    'pnpm lint',
    'pnpm exec tsc',
    'yarn typecheck',
    'bun run test',
    'pytest -v',
    'pytest -v tests/',
    'go test -v ./...',
    'pnpm vitest run',
    'pnpm tsc --noEmit',
    'yarn jest',
    'yarn eslint .',
    'bun vitest run',
  ])('counts %s as a verification', (command) => {
    expect(isVerifyCommand(command)).toBe(true);
  });

  it.each([
    'npx vitest run | tail -5',
    'npm run build',
    'ls -la',
    'echo tsc',
    '',
    'eslint --version',
    'npx tsc --version',
    'eslint --help',
    'jest --listTests',
    'pytest --collect-only',
    'npx vitest --watch',
    'eslint -v',
    'npx tsc -V',
    'ruff -V',
    'mypy -V',
    'pytest -V',
    'rspec -v',
    'pnpm exec tsc -v',
    'npm -v',
    'npm run build',
    'pnpm run dev',
  ])('does not count %j', (command) => {
    expect(isVerifyCommand(command)).toBe(false);
  });
});

describe('edits that count', () => {
  it('does not count an edit of a Markdown file or of .omc state, and counts an edit of source', () => {
    const path = join(dir, 'discipline.json');
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'docs', 'plan.md') });
    recordDisciplineEvent(path, { toolName: 'Write', filePath: join(ws, '.omc', 'plans', 'x.json') });
    expect(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}).not.toHaveProperty('lastEditSeq');
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    expect(JSON.parse(readFileSync(path, 'utf8')).lastEditSeq).toBe(1);
  });
});

describe('omc checks and hook checks that count', () => {
  /** The counts of a state file: a field is set once its event has counted. */
  const counts = (path: string): Record<string, number> => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});

  /** Records an edit of code, then one shell call; tells whether that call counted as a passing check after the edit. */
  function countsAfterEdit(command: string, output: string, extra: Record<string, unknown> = {}): boolean {
    const path = join(mkdtempSync(join(dir, 'count-')), 'discipline.json');
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    recordDisciplineEvent(path, { toolName: 'Bash', command, output, ...extra });
    return counts(path).lastVerifySeq !== undefined;
  }

  it.each([
    ['omc check', 'omc check: 1 changed file since main (abc1234)\n  tests  passed  1.2 s  npx vitest run\nomc check: passed.'],
    ['omc check', 'omc check: passed. Only checks related to the change ran; the full suite stays in CI.'],
    ['omc check --full --json', JSON.stringify({ status: 'passed', exitCode: 0, checks: [] })],
    ['omc check --json', JSON.stringify({ status: 'passed', exitCode: 0, checks: [] }, null, 2)],
    ['omc check --json', `warning: could not read the cache, using defaults\n${JSON.stringify({ status: 'passed', exitCode: 0, checks: [] }, null, 2)}`],
    ['omc finalize run', 'test: passed\nlint: passed'],
    ['omc finalize run', 'test: passed in CI run 42, CI job test, vouched for by bundle ci.json'],
    ['omc ralph verify', 'ralph verify: all 2 gate command(s) exited 0'],
  ])('counts the passing run %j with output %j', (command, output) => {
    expect(countsAfterEdit(command, output)).toBe(true);
  });

  it.each([
    ['omc check --help', 'Usage: omc check [options]\n\nRun the lint, type and test checks of the change since its base'],
    ['omc check', 'No changes since main: nothing was checked.'],
    ['omc check', 'omc check: 1 changed file since main (abc1234)\nNothing was checked: only documents changed (README.md). Use --full to run every check.'],
    ['omc check', 'omc check: 2 changed files since main (abc1234)\n  tests  failed   1.0 s  npx vitest run\nomc check: failed.'],
    ['omc check', 'omc check: unknown.'],
    ['omc check --json', JSON.stringify({ status: 'failed', exitCode: 1, checks: [] })],
    ['omc check --json', JSON.stringify({ status: 'passed', exitCode: 1, checks: [] }, null, 2)],
    ['omc check --json', `${JSON.stringify({ status: 'passed', exitCode: 0, checks: [] })}\n${JSON.stringify({ status: 'failed', exitCode: 1, checks: [] }, null, 2)}`],
    ['omc check --json', `omc check: passed.\n${JSON.stringify({ status: 'failed', exitCode: 1, checks: [] }, null, 2)}`],
    ['omc check --json', `${JSON.stringify({ status: 'passed', exitCode: 0, checks: [] }, null, 2)}\nomc check: failed.`],
    ['omc check', `warning: stale cache\n${JSON.stringify({ status: 'passed', exitCode: 0, checks: [] }, null, 2)}`],
    ['omc check', ''],
    ['omc check | tail -1', 'omc check: passed.'],
    ['omc finalize run', 'omc finalize run: no finalize commands configured; run `omc finalize init` first.'],
    ['omc finalize run', 'test: passed\nlint: failed (exit 1)'],
    ['omc finalize run', 'test: timeout'],
    ['omc finalize check', 'verdict: COMPLETE'],
    ['omc finalize run --help', 'Usage: omc finalize run [options]'],
    ['omc ralph verify', 'ralph verify: clean vs baseline'],
    ['omc ralph verify', 'ralph verify: no feedback commands: declare feedbackCommands in the PRD or add package.json build/lint/test scripts'],
    ['omc ralph verify --write-baseline', 'ralph verify: baseline recorded at /tmp/baseline.json'],
    ['omc ralph verify --help', 'Usage: omc ralph verify [options]'],
  ])('does not count %j with output %j', (command, output) => {
    expect(countsAfterEdit(command, output)).toBe(false);
  });

  it('does not count a passing omc check that the hook marked as failed or as run in the background', () => {
    const output = 'omc check: passed.';
    expect(countsAfterEdit('omc check', output, { failed: true })).toBe(false);
    expect(countsAfterEdit('omc check', output, { background: true })).toBe(false);
  });

  it('a passing check run by a hook counts after the last edit', () => {
    const path = join(mkdtempSync(join(dir, 'count-')), 'discipline.json');
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    recordDisciplinePass(path);
    const state = counts(path);
    expect(state.lastVerifySeq).toBeGreaterThan(state.lastEditSeq);
  });

  it('releases the discipline gate once a passing omc check follows the last edit', () => {
    const omcRoot = join(dir, 'omc');
    const path = join(omcRoot, 'state', 'sessions', SID, 'discipline.json');
    mkdirSync(join(omcRoot, 'state', 'sessions', SID), { recursive: true });
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    recordDisciplineEvent(path, { toolName: 'Bash', command: 'omc check', output: 'omc check: passed.' });
    const saved = process.env.OMC_DISCIPLINE;
    process.env.OMC_DISCIPLINE = '1';
    try {
      expect(evaluateEndGates({
        directory: ws,
        omcRoot,
        sessionId: SID,
        data: { last_assistant_message: 'Done.' },
        reentry: false,
        ultragoalActive: false,
      })).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.OMC_DISCIPLINE;
      else process.env.OMC_DISCIPLINE = saved;
    }
  });
});

describe('the discipline gate in the end gates', () => {
  it('blocks a completion claim, a re-entrant Stop and a message that asks a question, until MAX_BLOCKS_PER_EDIT blocks', () => {
    const omcRoot = join(dir, 'omc');
    const path = join(omcRoot, 'state', 'sessions', SID, 'discipline.json');
    mkdirSync(join(omcRoot, 'state', 'sessions', SID), { recursive: true });
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    const saved = process.env.OMC_DISCIPLINE;
    process.env.OMC_DISCIPLINE = '1';
    try {
      const gate = (overrides: Record<string, unknown>) => evaluateEndGates({
        directory: ws,
        omcRoot,
        sessionId: SID,
        data: { last_assistant_message: 'Done.' },
        reentry: false,
        ultragoalActive: false,
        ...overrides,
      });
      emitted(gate({}));
      emitted(gate({ reentry: true }));
      emitted(gate({ data: { last_assistant_message: 'Done with the change, shall I run the tests?' } }));
      expect(gate({})).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.OMC_DISCIPLINE;
      else process.env.OMC_DISCIPLINE = saved;
    }
  });

  it('does not spend the counter of a block that the caller releases instead, as an ultragoal soft exit does', () => {
    const omcRoot = join(dir, 'omc');
    const path = join(omcRoot, 'state', 'sessions', SID, 'discipline.json');
    mkdirSync(join(omcRoot, 'state', 'sessions', SID), { recursive: true });
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    const saved = process.env.OMC_DISCIPLINE;
    process.env.OMC_DISCIPLINE = '1';
    try {
      const gate = () => evaluateEndGates({
        directory: ws,
        omcRoot,
        sessionId: SID,
        data: { last_assistant_message: 'Done.' },
        reentry: false,
        ultragoalActive: true,
      });
      // A soft exit of an ultragoal Stop computes the block and releases the Stop without emitting it: nothing is counted.
      for (let i = 0; i < 5; i += 1) expect(gate()).toMatchObject({ decision: 'block' });
      // Emitted blocks spend the counter: after MAX_BLOCKS_PER_EDIT of them the gate releases.
      for (let i = 0; i < 3; i += 1) emitted(gate());
      expect(gate()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.OMC_DISCIPLINE;
      else process.env.OMC_DISCIPLINE = saved;
    }
  });
});

describe('discipline directive', () => {
  it('is one <discipline> block of at most 2000 bytes that names the skills of the gates', () => {
    expect(DISCIPLINE_DIRECTIVE.startsWith('<discipline>')).toBe(true);
    expect(DISCIPLINE_DIRECTIVE.endsWith('</discipline>')).toBe(true);
    expect(Buffer.byteLength(DISCIPLINE_DIRECTIVE, 'utf8')).toBeLessThanOrEqual(2000);
    for (const skill of ['deep-interview', 'verify', 'review', 'trace', 'remember']) {
      expect(DISCIPLINE_DIRECTIVE).toContain(skill);
    }
  });
});

describe('Stop gate after PostToolUse counters', () => {
  it('blocks a completion claim after an unverified edit, releases a claim after a passing check, and ignores non-claims', () => {
    process.env.OMC_DISCIPLINE = '1';
    POST_EDIT(ON);

    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
    expect(stop('Готово.')).toMatchObject({ decision: 'block' });
    expect(stop('не готово')).toBeNull();

    POST_BASH('npx vitest run', ON);
    expect(stop('Fixed the bug.')).toBeNull();
    expect(stop('Here is the analysis')).toBeNull();

    POST_EDIT(ON);
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
  });

  it('releases the stop after three emitted blocks for one edit, and a new edit blocks again', () => {
    process.env.OMC_DISCIPLINE = '1';
    POST_EDIT(ON);
    emitted(stop('Fixed the bug.'));
    emitted(stop('Fixed the bug.'));
    emitted(stop('Fixed the bug.'));
    expect(stop('Fixed the bug.')).toBeNull();

    POST_EDIT(ON);
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
  });

  it('does not block when a check is run with a pipe, because its exit code is not the check', () => {
    process.env.OMC_DISCIPLINE = '1';
    POST_EDIT(ON);
    POST_BASH('npx vitest run | tail -5', ON);
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
  });

  it('a passing omc check run through the hook releases the gate, and a failed one does not', () => {
    process.env.OMC_DISCIPLINE = '1';
    POST_EDIT(ON);
    POST_BASH('omc check', ON, 'omc check: 2 changed files since main (abc1234)\n  tests  failed   1.0 s  npx vitest run\nomc check: failed.\n');
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
    POST_BASH('omc check', ON, 'omc check: 1 changed file since main (abc1234)\n  tests  passed  1.2 s  npx vitest run\nomc check: passed.\n');
    expect(stop('Fixed the bug.')).toBeNull();
  });

  it('records the counters only while the switch is on', () => {
    POST_EDIT({ OMC_DISCIPLINE: '0' });
    expect(() => readState()).toThrow();
    const gate = evaluateEndGates({ directory: ws, omcRoot: join(ws, '.omc'), sessionId: SID, data: { last_assistant_message: 'Fixed the bug.' } });
    expect(gate).toBeNull();
  });

  it('does not block a stop once the switch is off, even when the edit was recorded while it was on', () => {
    POST_EDIT(ON);
    const omcRoot = omcRootOfState();
    const gate = () => evaluateEndGates({ directory: ws, omcRoot, sessionId: SID, data: { last_assistant_message: 'Fixed the bug.' } });
    process.env.OMC_DISCIPLINE = '0';
    expect(gate()).toBeNull();
    delete process.env.OMC_DISCIPLINE;
    mkdirSync(join(dir, '.omc'), { recursive: true });
    writeFileSync(join(dir, '.omc', 'discipline.json'), `${JSON.stringify({ enabled: false })}\n`);
    expect(gate()).toBeNull();
  });

  it('keeps the counters in the session state, not in the directive', () => {
    POST_EDIT(ON);
    expect(readState().lastEditSeq).toBe(1);
    expect(readState().lastVerifySeq).toBeUndefined();
  });
});

describe('checks that have not passed yet', () => {
  it('does not count a test run started in the background, nor a run that exits non-zero', () => {
    process.env.OMC_DISCIPLINE = '1';
    POST_EDIT(ON);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test', run_in_background: true },
      tool_response: 'Command running in background',
    }, ON);
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });

    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      tool_response: 'Error: Exit code 1',
    }, ON);
    expect(stop('Fixed the bug.')).toMatchObject({ decision: 'block' });
  });
});

describe('Stop hook (persistent-mode.mjs) with discipline mode', () => {
  it('blocks a completion claim after an unverified edit', () => {
    POST_EDIT(ON);
    const lines = runHook('persistent-mode.mjs', { hook_event_name: 'Stop', last_assistant_message: 'Fixed the bug.' }, ON).trim().split('\n').filter(Boolean);
    expect(JSON.parse(lines[lines.length - 1])).toMatchObject({ decision: 'block', reason: expect.stringContaining('Files were edited') });
  });
});

describe('Stop hook discipline counter (persistent-mode.mjs and its standalone template)', () => {
  /** One Stop: its output. With `lockStderr` its stderr is the lock line only; otherwise stderr is empty. */
  function stopOutput(which: 'scripts' | 'template', payload: Record<string, unknown>, lockStderr = false): Record<string, unknown> {
    const { out, stderr } = stopRun(which, payload);
    if (lockStderr) expectOnlyLockLine(stderr);
    else expect(stderr, 'the hook writes nothing to stderr').toEqual([]);
    return out;
  }

  it.each(['scripts', 'template'] as const)('%s: four Stops after one edit block three times and release the fourth', (which) => {
    POST_EDIT(ON);
    const decisions = [1, 2, 3, 4].map(() => stopOutput(which, {}).decision);
    expect(decisions).toEqual(['block', 'block', 'block', undefined]);
  });

  it.each(['scripts', 'template'] as const)('%s: re-entrant Stops (stop_hook_active) share the counter and release the fourth', (which) => {
    POST_EDIT(ON);
    const decisions = [1, 2, 3, 4].map(() => stopOutput(which, { stop_hook_active: true }).decision);
    expect(decisions).toEqual(['block', 'block', 'block', undefined]);
  });

  it.each(['scripts', 'template'] as const)('%s: a counter that cannot be written does not block and releases with a message', (which) => {
    POST_EDIT(ON);
    // A mutation lock that is not a lock: the state lock cannot be verified, so the counter write is refused.
    writeFileSync(join(omcRootOfState(), 'state', 'sessions', SID, 'discipline.json.mutation.lock'), 'not a lock file');
    const out = stopOutput(which, {}, true);
    expect(out.decision).toBeUndefined();
    expect(String(out.systemMessage)).toContain(DISCIPLINE_UNWRITTEN_MESSAGE);
    expect(readState().blocks).toBeUndefined();
  });
});

describe('finalize gate when the discipline counter cannot be written', () => {
  let savedFinalize: string | undefined;
  beforeEach(() => {
    savedFinalize = process.env.OMC_FINALIZE;
    process.env.OMC_FINALIZE = '1';
  });
  afterEach(() => {
    if (savedFinalize === undefined) delete process.env.OMC_FINALIZE; else process.env.OMC_FINALIZE = savedFinalize;
  });

  /** A discipline block whose counter cannot be written, with a BLOCKED finalize fallback (no receipt for HEAD). */
  function unwritableDisciplineBlock(finalizeCounterUnwritable: boolean) {
    process.env.OMC_DISCIPLINE = '1';
    const omcRoot = join(dir, 'omc');
    const sessionDir = join(omcRoot, 'state', 'sessions', SID);
    mkdirSync(sessionDir, { recursive: true });
    const path = join(sessionDir, 'discipline.json');
    recordDisciplineEvent(path, { toolName: 'Edit', filePath: join(ws, 'src', 'a.ts') });
    // A mutation lock that is not a lock: the counter write is refused.
    writeFileSync(`${path}.mutation.lock`, 'not a lock file');
    // A configured finalize section with no receipt for HEAD: the finalize verdict is BLOCKED.
    mkdirSync(join(ws, '.claude'), { recursive: true });
    writeFileSync(join(ws, '.claude', 'omc.jsonc'), `${JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'npm run test' }] } })}\n`);
    // A directory where the finalize counter file goes: its write fails.
    if (finalizeCounterUnwritable) mkdirSync(join(sessionDir, 'finalize-gate.json'));
    requireFinalize(omcRoot, SID);
    const block = evaluateEndGates({ directory: ws, omcRoot, sessionId: SID, data: { last_assistant_message: 'Fixed the bug.' } });
    return { block, path };
  }

  it('a finalize block goes out with the unwritten-counter message, and the discipline counter is not spent', () => {
    const { block, path } = unwritableDisciplineBlock(false);
    expect(block).toMatchObject({ decision: 'block', discipline: true });
    expect(settleEndGate(block)).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('[OMC FINALIZE]'),
      systemMessage: DISCIPLINE_UNWRITTEN_MESSAGE,
    });
    expect(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}).not.toHaveProperty('blocks');
  });

  it('when the finalize counter cannot be written either, the Stop is released with the unwritten-counter message', () => {
    const { block } = unwritableDisciplineBlock(true);
    expect(block).toMatchObject({ decision: 'block', discipline: true });
    expect(settleEndGate(block)).toEqual({ continue: true, suppressOutput: true, systemMessage: DISCIPLINE_UNWRITTEN_MESSAGE });
  });
});

describe('Stop hook (persistent-mode.mjs) with an active ultragoal and discipline mode', () => {
  it('adds the discipline reason to the ultragoal block and spends the discipline counter', () => {
    POST_EDIT(ON);
    // An active ultragoal state of this session and project, so the ultragoal branch of the Stop hook blocks.
    writeFileSync(join(omcRootOfState(), 'state', 'sessions', SID, 'ultragoal-state.json'), `${JSON.stringify({
      active: true, session_id: SID, project_path: ws, started_at: new Date().toISOString(),
    })}\n`);
    const lines = runHook('persistent-mode.mjs', { hook_event_name: 'Stop', last_assistant_message: 'Fixed the bug.' }, ON).trim().split('\n').filter(Boolean);
    const block = JSON.parse(lines[lines.length - 1]);
    expect(block).toMatchObject({ decision: 'block', reason: expect.stringContaining('Files were edited') });
    expect(block.reason).toContain('[ULTRAGOAL #1/50]');
    expect(readState().blocks).toBe(1);
  });

  it('leaves the discipline counter as it is when the ultragoal Stop is released as an acknowledged blocked exit', () => {
    POST_EDIT(ON);
    writeFileSync(join(omcRootOfState(), 'state', 'sessions', SID, 'ultragoal-state.json'), `${JSON.stringify({
      active: true, session_id: SID, project_path: ws, started_at: new Date().toISOString(),
    })}\n`);
    runHook('persistent-mode.mjs', { hook_event_name: 'Stop', last_assistant_message: 'Fixed the bug.' }, ON);
    expect(readState().blocks).toBe(1);
    // The soft exit (progress switch on, a BLOCKED line) is a release: the counter is not spent by it.
    runHook('persistent-mode.mjs', {
      hook_event_name: 'Stop',
      last_assistant_message: 'Fixed the bug.\nBLOCKED: waiting for the owner to grant the deploy token',
    }, { ...ON, OMC_JEV_STOP_PROGRESS: '1' });
    expect(readState().blocks).toBe(1);
  });

  it('on the step-limit release with an unwritable discipline counter, the finalize block goes out with the unwritten message and counts its block', () => {
    POST_EDIT(ON);
    const sessionDir = join(omcRootOfState(), 'state', 'sessions', SID);
    // A mutation lock that is not a lock: the discipline counter write is refused.
    writeFileSync(join(sessionDir, 'discipline.json.mutation.lock'), 'not a lock file');
    mkdirSync(join(ws, '.claude'), { recursive: true });
    writeFileSync(join(ws, '.claude', 'omc.jsonc'), `${JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'npm run test' }] } })}\n`);
    // The reinforcement ceiling is reached, so the release takes the finalize block.
    writeFileSync(join(sessionDir, 'ultragoal-state.json'), `${JSON.stringify({
      active: true, session_id: SID, project_path: ws, started_at: new Date().toISOString(), reinforcement_count: 1, max_reinforcements: 1,
    })}\n`);
    const { out, stderr } = stopRun('scripts', {}, { OMC_FINALIZE: '1', OMC_JEV_STOP_PROGRESS: '1' });
    expectOnlyLockLine(stderr);
    expect(out.decision).toBe('block');
    expect(String(out.reason)).toMatch(/\[OMC FINALIZE\]/);
    expect(String(out.reason)).not.toContain('Files were edited');
    expect(out.systemMessage).toBe(DISCIPLINE_UNWRITTEN_MESSAGE);
    expect(JSON.parse(readFileSync(join(sessionDir, 'finalize-gate.json'), 'utf8')).blocks).toBe(1);
  });

  it('at the ultragoal limit with no discipline and an unwritable finalize counter, one continue goes out with the finalize text and one stderr line', () => {
    // The sandbox state root without a discipline counter: the Stop has no discipline block to spend.
    const sessionDir = join(dir, '.omc', 'state', 'sessions', SID);
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(ws, '.claude'), { recursive: true });
    writeFileSync(join(ws, '.claude', 'omc.jsonc'), `${JSON.stringify({ finalize: { commands: [{ name: 'unit', run: 'npm run test' }] } })}\n`);
    // A directory where the finalize counter file goes: its write fails on both finalize calls of the one Stop.
    mkdirSync(join(sessionDir, 'finalize-gate.json'));
    // The reinforcement ceiling is reached, so the release path runs and calls finalizeBlock before and inside the release.
    writeFileSync(join(sessionDir, 'ultragoal-state.json'), `${JSON.stringify({
      active: true, session_id: SID, project_path: ws, started_at: new Date().toISOString(), reinforcement_count: 1, max_reinforcements: 1,
    })}\n`);
    const { out, stderr, stdout } = stopRun('scripts', {}, { OMC_DISCIPLINE: '0', OMC_FINALIZE: '1', OMC_JEV_STOP_PROGRESS: '1' });
    expect(stdout, 'one output line: the continue').toHaveLength(1);
    expect(out).toMatchObject({ continue: true, systemMessage: expect.stringContaining('[OMC FINALIZE]') });
    expect(out.decision).toBeUndefined();
    expect(stderr, 'one stderr line: the unwritten finalize counter').toEqual([expect.stringMatching(/^\[persistent-mode\] finalize-gate\.json cannot be written; the finalize block does not go out: .+/)]);
  });
});

describe('session start', () => {
  function sessionStart(env: Record<string, string>): string {
    // No detached background children (cache refresh, failure cleanup) write into the sandbox while it is removed.
    const stdout = runHook('session-start.mjs', { hook_event_name: 'SessionStart', source: 'startup' }, { OMC_HOOK_BACKGROUND_CHILD: '1', ...env });
    const lines = stdout.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return '';
    return String((JSON.parse(lines[lines.length - 1]) as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? '');
  }

  it('injects the directive when discipline mode is on and nothing when it is off', () => {
    expect(sessionStart(ON)).toContain('<discipline>');
    expect(sessionStart({ OMC_DISCIPLINE: '0' })).not.toContain('<discipline>');
  });
});
