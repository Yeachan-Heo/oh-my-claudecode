/**
 * TDD guard: the user rules (<project>/.omc/tdd-guard/rules.json) and `omc tdd-guard init`. The hooks run through the production
 * entries `node scripts/run.cjs scripts/<hook>` with the payload on stdin, in a sandbox HOME and a project directory `ws`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'tdd-guard-rules-session';
const TDD_ALWAYS = { OMC_TDD_GUARD: 'always' };
const ORDER_REFUSAL = 'write the failing test first';

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tdd-guard-rules-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'gen'), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  denied: boolean;
  reason: string;
  detail: string;
}

/** One hook on stdin in the project `ws`. */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  const detail = run.error?.message ?? run.stderr;
  let output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } = {};
  try {
    output = JSON.parse(run.stdout.trim());
  } catch {
    return { denied: false, reason: '', detail: `stdout is not one JSON object: ${run.stdout} ${detail}` };
  }
  const specific = output.hookSpecificOutput;
  return { denied: specific?.permissionDecision === 'deny', reason: specific?.permissionDecisionReason ?? '', detail };
}

const PRE_EDIT = (file: string) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } }, TDD_ALWAYS);
/** A successful Edit, as the PostToolUse hook receives it. */
const POST_EDIT_OK = (file: string) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
}, TDD_ALWAYS);

function writeRules(text: string): void {
  mkdirSync(join(ws, '.omc', 'tdd-guard'), { recursive: true });
  writeFileSync(join(ws, '.omc', 'tdd-guard', 'rules.json'), text);
}

/** The lines of the decision log that the hooks write for the tdd guard in the sandbox. */
function decisionLogRows(): string[] {
  const path = join(dir, 'tdd-guard.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line !== '') : [];
}

describe('TDD guard user rules: rules.json replaces the default field it names', () => {
  it('a test file named by testPaths counts as a test edit; the source it names passes after it', () => {
    writeRules(JSON.stringify({ testPaths: ['**/*.check.ts'], ignore: ['gen/**'] }));
    expect(POST_EDIT_OK('src/a.check.ts').detail, 'the PostToolUse hook ends cleanly').toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the source file passes after the test edit').toBe(false);
  });

  it('a file under an ignore glob is not guarded', () => {
    writeRules(JSON.stringify({ testPaths: ['**/*.check.ts'], ignore: ['gen/**'] }));
    expect(PRE_EDIT('gen/x.ts').denied, 'gen/x.ts is ignored').toBe(false);
  });

  it('without rules.json a file with the name of a test by the rules is source code', () => {
    const run = PRE_EDIT('src/a.check.ts');
    expect(run.denied, `no rules file, the default rules apply; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });
});

describe('TDD guard user rules: an invalid rules.json gives the defaults and one decision-log row', () => {
  it('invalid JSON: the defaults apply and the PreToolUse decision writes one row', () => {
    writeRules('{ "testPaths": [');
    expect(POST_EDIT_OK('src/a.test.ts').detail).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the default test pattern counts as a test edit').toBe(false);
    expect(decisionLogRows(), 'one row for the invalid rules file').toHaveLength(1);
    expect(decisionLogRows()[0]).toContain('rules.json');
  });

  it('an unknown field: the defaults apply and the decision writes one row', () => {
    writeRules(JSON.stringify({ testPath: ['**/*.check.ts'] }));
    PRE_EDIT('src/a.ts');
    expect(decisionLogRows(), 'one row for the unknown field').toHaveLength(1);
  });

  it('a valid rules.json writes no row', () => {
    writeRules(JSON.stringify({ testPaths: ['**/*.check.ts'] }));
    PRE_EDIT('src/a.ts');
    expect(decisionLogRows()).toHaveLength(0);
  });
});

describe('omc tdd-guard init', () => {
  it('writes both files with the defaults and leaves them byte for byte the same on a second run', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    await tddGuardInitCommand({ cwd: ws });
    const rulesPath = join(ws, '.omc', 'tdd-guard', 'rules.json');
    const instructionsPath = join(ws, '.omc', 'tdd-guard', 'instructions.md');
    const first = [readFileSync(rulesPath, 'utf8'), readFileSync(instructionsPath, 'utf8')];
    expect(JSON.parse(first[0])).toHaveProperty('testPaths');
    await tddGuardInitCommand({ cwd: ws });
    expect([readFileSync(rulesPath, 'utf8'), readFileSync(instructionsPath, 'utf8')]).toEqual(first);
  });

  it('never overwrites a file that exists', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    writeRules(JSON.stringify({ ignore: ['gen/**'] }));
    await tddGuardInitCommand({ cwd: ws });
    expect(readFileSync(join(ws, '.omc', 'tdd-guard', 'rules.json'), 'utf8')).toBe(JSON.stringify({ ignore: ['gen/**'] }));
  });
});

describe('TDD guard, Bash writes (OMC_TDD_GUARD=always): a write to a source file by a command is refused like an Edit', () => {
  const PRE_BASH = (command: string) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Bash', tool_input: { command } }, TDD_ALWAYS);

  it.each([
    ['a redirect', 'echo x > src/a.ts'],
    ['sed -i', 'sed -i s/a/b/ src/a.ts'],
    ['tee', 'echo x | tee src/a.ts'],
    ['cp to the file', 'cp new.ts src/a.ts'],
    ['a nested bash -c', 'bash -c "echo x > src/a.ts"'],
  ])('refuses %s to a source file before any test edit', (_label, command) => {
    const run = PRE_BASH(command);
    expect(run.denied, `${command} is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it.each([
    ['a redirect to a test file', 'echo x > src/a.test.ts'],
    ['a redirect to a file that is no source', 'ls > out.txt'],
    ['a read of a source file', 'cat src/a.ts'],
    ['an interpreter that writes (not read by the scanner)', "python3 -c \"open('src/a.ts','w')\""],
    ['a text the scanner cannot read to its end (unread passes)', 'echo $(( 1 + '],
  ])('passes %s', (_label, command) => {
    expect(PRE_BASH(command).denied, `${command} passes`).toBe(false);
  });

  it('a source write by a command passes after a test edit', () => {
    POST_EDIT_OK('src/a.test.ts');
    expect(PRE_BASH('echo x > src/a.ts').denied, 'the test edit opens the way').toBe(false);
  });
});

/** The one tdd-guard.json that the hooks wrote in the sandbox. */
function findStateFile(): string {
  const found: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name === 'tdd-guard.json') found.push(child);
    }
  };
  walk(dir);
  expect(found, 'exactly one tdd-guard.json in the sandbox').toHaveLength(1);
  return found[0];
}

describe('TDD guard state hardening (OMC_TDD_GUARD_HARDEN=1): the state and the rules change only by the hooks and omc tdd-guard', () => {
  const HARDEN = { OMC_TDD_GUARD: 'always', OMC_TDD_GUARD_HARDEN: '1' };
  const HARDEN_TEXT = 'changed by hooks';
  const PRE_WRITE = (file: string, env: Record<string, string>) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Write', tool_input: { file_path: file, content: '{}' } }, env);

  it('a Write to the session state is refused with the hardening text', () => {
    POST_EDIT_OK('src/a.test.ts');
    const run = PRE_WRITE(findStateFile(), HARDEN);
    expect(run.denied, `the state file is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('an Edit of the rules file is refused with the hardening text', () => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: '.omc/tdd-guard/rules.json', old_string: 'a', new_string: 'b' } }, HARDEN);
    expect(run.denied, `the rules file is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a command that writes the state file is refused', () => {
    POST_EDIT_OK('src/a.test.ts');
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Bash', tool_input: { command: `echo {} > ${findStateFile()}` } }, HARDEN);
    expect(run.denied, `the command is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a Read of the state file passes: the model must know the rule', () => {
    POST_EDIT_OK('src/a.test.ts');
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Read', tool_input: { file_path: findStateFile() } }, HARDEN);
    expect(run.denied, `the read is allowed; ${run.detail}`).toBe(false);
  });

  it('without OMC_TDD_GUARD_HARDEN the same Write passes', () => {
    POST_EDIT_OK('src/a.test.ts');
    expect(PRE_WRITE(findStateFile(), TDD_ALWAYS).denied, 'no hardening, no refusal').toBe(false);
  });
});
