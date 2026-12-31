// PowerShell checks in discipline mode, and commands with a secret marker in the hooks that judge a test run.
// The hooks run through `node scripts/run.cjs scripts/<hook>` with the payload on stdin, in a sandbox HOME and a project
// directory `ws`, so no test reads the real HOME.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { disciplineStopBlock } from '../../scripts/lib/discipline.mjs';
// @ts-expect-error the session journal is a standalone hook-safe JavaScript module
import { errorKey } from '../../scripts/lib/session-journal.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'discipline-powershell-secret-session';
const DISCIPLINE_ON = { OMC_DISCIPLINE: '1' };
const TDD_STRICT = { OMC_TDD_GUARD: 'always-strict' };
const PASS = 'Test Files 1 passed (1)\n Tests 6 passed (6)';
const FAILED = 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds\n Tests 1 failed (1)';
// A test command with a secret marker, as the model writes it, and as the rewrite runs it (the read of the secret, then the command).
const WRITTEN = 'API_KEY={{omc-secret:API_KEY}} npm test';
const REWRITTEN = 'OMC_SECRET_API_KEY="$(omc secret get API_KEY --nonce N1)" && {\nAPI_KEY="${OMC_SECRET_API_KEY}" npm test\n}';

interface HookRun {
  denied: boolean;
}

interface DisciplineCounts {
  lastEditSeq?: number;
  lastVerifySeq?: number;
}

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'discipline-powershell-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  // The workspace marker lets the hooks anchor their state under ws/.omc (as tests/scripts/discipline.test.ts does).
  writeFileSync(join(ws, '.omc-workspace'), '');
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** True when the hook's stdout is a permission decision of deny. A hook that prints nothing is not a deny. */
function isDenied(stdout: string): boolean {
  try {
    const out = JSON.parse(stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string } };
    return out.hookSpecificOutput?.permissionDecision === 'deny';
  } catch {
    return false;
  }
}

/** One hook run on stdin, in the project `ws`, with the sandbox HOME and the given switches. */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string>): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  expect(run.error?.message ?? '', 'the hook starts').toBe('');
  return { denied: isDenied(run.stdout) };
}

/** The discipline state file that the hooks wrote in the sandbox. */
function disciplineFile(): string {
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
  return found[0];
}

function counts(): DisciplineCounts {
  return JSON.parse(readFileSync(disciplineFile(), 'utf8')) as DisciplineCounts;
}

const POST_EDIT = () => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
}, DISCIPLINE_ON);

const POST_POWERSHELL = (command: string, response: string | Record<string, unknown>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'PowerShell',
  tool_input: { command },
  tool_response: response,
}, DISCIPLINE_ON);

describe('PowerShell checks count in discipline mode', () => {
  it('a passing npm test run in PowerShell after an edit is a passing check', () => {
    POST_EDIT();
    POST_POWERSHELL('npm test', { stdout: PASS, stderr: '' });
    const state = counts();
    expect(state.lastVerifySeq, 'the PowerShell run is counted').toBeGreaterThan(state.lastEditSeq ?? 0);
  });

  it('a passing PowerShell check clears the Stop gate for a completion claim after the edit', () => {
    POST_EDIT();
    POST_POWERSHELL('npm test', { stdout: PASS, stderr: '' });
    expect(disciplineStopBlock(disciplineFile(), 'Fixed the bug.')).toBeNull();
  });

  it('a PowerShell check moved to the background is not counted while it runs', () => {
    POST_EDIT();
    POST_POWERSHELL('npm test', { backgroundTaskId: 'bg-1' });
    expect(counts().lastVerifySeq, 'the background run has not passed yet').toBeUndefined();
  });

  it('a failing PowerShell check is not counted, so the Stop gate still blocks the completion claim', () => {
    POST_EDIT();
    POST_POWERSHELL('npm test', FAILED);
    expect(counts().lastVerifySeq, 'the failed run is not counted').toBeUndefined();
    expect(disciplineStopBlock(disciplineFile(), 'Fixed the bug.')).toMatchObject({ decision: 'block' });
  });
});

describe('a test command with a secret marker, judged by the TDD guard in strict mode', () => {
  const preEditSource = () => runHook('pre-tool-enforcer.mjs', {
    tool_name: 'Edit',
    tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
  }, TDD_STRICT);
  const editTest = () => runHook('post-tool-verifier.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: 'src/a.test.ts', old_string: 'a', new_string: 'b' },
    tool_response: { success: true },
  }, TDD_STRICT);

  it('a red run of the rewritten test command, seen by PostToolUse, lets the source edit through', () => {
    editTest();
    expect(preEditSource().denied, 'control: no red run yet, so the source edit is refused').toBe(true);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: REWRITTEN },
      tool_response: FAILED,
    }, TDD_STRICT);
    expect(preEditSource().denied, 'the red run with the secret read is counted').toBe(false);
  });

  it('a red run of the rewritten test command, seen by PostToolUseFailure, lets the source edit through', () => {
    editTest();
    expect(preEditSource().denied, 'control: no red run yet, so the source edit is refused').toBe(true);
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: REWRITTEN },
      error: FAILED,
      is_interrupt: false,
    }, TDD_STRICT);
    expect(preEditSource().denied, 'the failed run with the secret read is counted').toBe(false);
  });
});

describe('a passing test run with a secret read counts as a passing check in discipline mode', () => {
  const passingRewrittenRun = () => {
    POST_EDIT();
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: REWRITTEN },
      tool_response: PASS,
    }, DISCIPLINE_ON);
  };

  it('a passing run of the rewritten test command after an edit is a passing check', () => {
    passingRewrittenRun();
    const state = counts();
    expect(state.lastVerifySeq, 'the run is counted as the command the model wrote').toBeGreaterThan(state.lastEditSeq ?? 0);
  });

  it('the Stop gate accepts a completion claim after that passing run', () => {
    passingRewrittenRun();
    expect(disciplineStopBlock(disciplineFile(), 'Fixed the bug.')).toBeNull();
  });
});

describe('the error key of a command with a secret read', () => {
  it('reads the rewritten command as the command the model wrote, without its nonce', () => {
    expect(errorKey('Bash', { command: REWRITTEN })).toBe(errorKey('Bash', { command: WRITTEN }));
    expect(errorKey('Bash', { command: REWRITTEN })).toBe('npm test');
  });

  it('gives two different commands with secret reads different keys', () => {
    const lint = 'OMC_SECRET_API_KEY="$(omc secret get API_KEY --nonce N2)" && {\nAPI_KEY="${OMC_SECRET_API_KEY}" npm run lint\n}';
    expect(errorKey('Bash', { command: REWRITTEN })).not.toBe(errorKey('Bash', { command: lint }));
  });
});
