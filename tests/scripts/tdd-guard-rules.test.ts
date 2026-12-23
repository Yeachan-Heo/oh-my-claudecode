/**
 * TDD guard: the user rules (<project>/.omc/tdd-guard/rules.json), `omc tdd-guard init`, the Bash writes and the hardening. The hooks run
 * through the production entries `node scripts/run.cjs scripts/<hook>` with the payload on stdin, in a sandbox HOME and a project
 * directory `ws` (a git repository, so its state root is <ws>/.omc).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const HARDEN = { OMC_TDD_GUARD: 'always', OMC_TDD_GUARD_HARDEN: '1' };
const ORDER_REFUSAL = 'write the failing test first';
const HARDEN_TEXT = 'changed by hooks';

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tdd-guard-rules-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  mkdirSync(join(ws, 'gen'), { recursive: true });
  // A git repository: the state root of the project is <ws>/.omc, also for the hooks run from a subdirectory.
  const init = spawnSync('git', ['init', '-q', ws], { encoding: 'utf8' });
  expect(init.status, `git init: ${init.stderr}`).toBe(0);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  denied: boolean;
  reason: string;
  detail: string;
}

interface HookOutput {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}

/**
 * One hook on stdin in the project `ws` (payload.cwd replaces the directory of the call). A PreToolUse hook must print its decision as
 * one JSON object; a crash or a text that is not JSON throws, so no test passes on a hook that did not run.
 */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  const detail = run.error?.message ?? run.stderr;
  if (run.error) throw new Error(`${script} did not run: ${detail}`);
  let output: HookOutput | null = null;
  try {
    output = JSON.parse(run.stdout.trim());
  } catch {
    output = null;
  }
  if (output === null && script.startsWith('pre-tool-enforcer')) {
    throw new Error(`${script} printed no decision: stdout ${JSON.stringify(run.stdout)}; stderr ${run.stderr}`);
  }
  const specific = output?.hookSpecificOutput;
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
const PRE_BASH = (command: string, env: Record<string, string> = TDD_ALWAYS, cwd?: string) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) }, env);
const PRE_WRITE = (file: string, env: Record<string, string>) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Write', tool_input: { file_path: file, content: '{}' } }, env);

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

  it('a directory named by an ignore glob is not guarded, as the files under it are not', () => {
    writeRules(JSON.stringify({ ignore: ['gen/**'] }));
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'mcp__plugin_oh-my-claudecode_t__ast_grep_replace', tool_input: { path: 'gen', pattern: 'a', rewrite: 'b', dryRun: false } }, TDD_ALWAYS);
    expect(run.denied, `the directory gen is ignored; ${run.detail}`).toBe(false);
  });

  it('a directory named by a testPaths glob is not guarded, as the files under it are not', () => {
    writeRules(JSON.stringify({ testPaths: ['checks/**'] }));
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'mcp__plugin_oh-my-claudecode_t__ast_grep_replace', tool_input: { path: 'checks', pattern: 'a', rewrite: 'b', dryRun: false } }, TDD_ALWAYS);
    expect(run.denied, `the directory checks holds tests; ${run.detail}`).toBe(false);
  });

  it('the built-in test names still count as test edits when rules.json adds a glob to the default list', async () => {
    const { DEFAULT_TDD_RULES } = await import('../../scripts/lib/tdd-guard.mjs');
    writeRules(JSON.stringify({ testPaths: [...DEFAULT_TDD_RULES.testPaths, '**/checks/**'] }));
    expect(POST_EDIT_OK('MyApp.Tests/OrderTests.cs').detail, 'the PostToolUse hook ends cleanly').toBe('');
    expect(PRE_EDIT('src/Order.cs').denied, 'the source passes after the test edit under a built-in test name').toBe(false);
  });

  it('without rules.json a file with the name of a test by the rules is source code', () => {
    const run = PRE_EDIT('src/a.check.ts');
    expect(run.denied, `no rules file, the default rules apply; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('the rules are read from the state root of the project when the hook runs from a subdirectory', () => {
    writeRules(JSON.stringify({ testPaths: ['**/*.check.ts'] }));
    const cwd = join(ws, 'src');
    expect(runHook('post-tool-verifier.mjs', {
      cwd,
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'a.check.ts', old_string: 'a', new_string: 'b' },
      tool_response: { success: true },
    }, TDD_ALWAYS).detail).toBe('');
    const run = runHook('pre-tool-enforcer.mjs', { cwd, tool_name: 'Edit', tool_input: { file_path: 'a.ts', old_string: 'a', new_string: 'b' } }, TDD_ALWAYS);
    expect(run.denied, `the project rules name a.check.ts as the test; ${run.detail}`).toBe(false);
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

  it('an unknown field: the defaults apply, the source file is guarded, and one row names the field', () => {
    writeRules(JSON.stringify({ testPath: ['**/*.check.ts'] }));
    const first = PRE_EDIT('src/a.ts');
    expect(first.denied, `the defaults guard src/a.ts; ${first.detail}`).toBe(true);
    expect(first.reason).toContain(ORDER_REFUSAL);
    expect(decisionLogRows(), 'one row for the unknown field').toHaveLength(1);
    expect(decisionLogRows()[0]).toContain('unknown field');
    expect(POST_EDIT_OK('src/a.test.ts').detail).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the default test pattern unlocks src/a.ts').toBe(false);
  });

  it('a valid rules.json writes no row and its rules guard the source', () => {
    writeRules(JSON.stringify({ testPaths: ['**/*.check.ts'] }));
    expect(PRE_EDIT('src/a.ts').denied, 'no test edit yet: the source is refused').toBe(true);
    expect(decisionLogRows()).toHaveLength(0);
  });
});

describe('TDD guard rules outside git: each directory reads its own rules, and none is shared', () => {
  // Two directories outside git (not under any state root of the project): each has its own .omc/tdd-guard, and the hooks of one never
  // read the rules of the other. Session ids differ, so the test state of one does not reach the other.
  const rulesOf = (path: string) => join(path, '.omc', 'tdd-guard', 'rules.json');
  const payload = (cwd: string, session: string, tool: string, file: string) => ({
    session_id: session,
    cwd,
    tool_name: tool,
    tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  });

  it('a directory outside git reads its own rules.json', () => {
    const one = join(dir, 'proj-one');
    const two = join(dir, 'proj-two');
    mkdirSync(join(one, 'src'), { recursive: true });
    mkdirSync(join(two, 'src'), { recursive: true });
    mkdirSync(join(one, '.omc', 'tdd-guard'), { recursive: true });
    writeFileSync(rulesOf(one), JSON.stringify({ testPaths: ['**/*.check.ts'] }));
    expect(runHook('post-tool-verifier.mjs', { ...payload(one, 'rules-one', 'Edit', 'src/a.check.ts'), hook_event_name: 'PostToolUse', tool_response: { success: true } }, TDD_ALWAYS).detail).toBe('');
    const passes = runHook('pre-tool-enforcer.mjs', payload(one, 'rules-one', 'Edit', 'src/a.ts'), TDD_ALWAYS);
    expect(passes.denied, `the rules of proj-one name a.check.ts as its test; ${passes.detail}`).toBe(false);
    const refused = runHook('pre-tool-enforcer.mjs', payload(two, 'rules-two', 'Edit', 'src/a.check.ts'), TDD_ALWAYS);
    expect(refused.denied, `proj-two has no rules: a.check.ts is source; ${refused.detail}`).toBe(true);
    expect(refused.reason).toContain(ORDER_REFUSAL);
  });

  it('a directory outside git never reads a rules.json in the home state root', () => {
    // The rules file of the home state root (dir/.omc, the HOME of the sandbox): an earlier version read it for every directory outside git.
    mkdirSync(join(dir, '.omc', 'tdd-guard'), { recursive: true });
    writeFileSync(rulesOf(dir), JSON.stringify({ testPaths: ['**/*.check.ts'] }));
    const two = join(dir, 'proj-two');
    mkdirSync(join(two, 'src'), { recursive: true });
    const run = runHook('pre-tool-enforcer.mjs', payload(two, 'rules-home', 'Edit', 'src/a.check.ts'), TDD_ALWAYS);
    expect(run.denied, `the defaults apply: a.check.ts is source; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });
});

describe('omc tdd-guard init', () => {
  it('creates the missing instructions.md and keeps the rules.json that exists, with one printed line per file', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    const { DEFAULT_TDD_INSTRUCTIONS } = await import('../../scripts/lib/tdd-guard.mjs');
    writeRules(JSON.stringify({ ignore: ['gen/**'] }));
    const rulesPath = join(ws, '.omc', 'tdd-guard', 'rules.json');
    const instructionsPath = join(ws, '.omc', 'tdd-guard', 'instructions.md');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await tddGuardInitCommand({ cwd: ws })).toBe(0);
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([`kept    ${rulesPath}`, `created ${instructionsPath}`]);
    } finally {
      log.mockRestore();
    }
    expect(readFileSync(rulesPath, 'utf8'), 'the existing rules.json is kept byte for byte').toBe(JSON.stringify({ ignore: ['gen/**'] }));
    expect(readFileSync(instructionsPath, 'utf8'), 'the missing instructions.md gets the defaults').toBe(DEFAULT_TDD_INSTRUCTIONS);
  });

  it('writes both files with the defaults and leaves them byte for byte the same on a second run', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    const { DEFAULT_TDD_RULES, DEFAULT_TDD_INSTRUCTIONS } = await import('../../scripts/lib/tdd-guard.mjs');
    await tddGuardInitCommand({ cwd: ws });
    const rulesPath = join(ws, '.omc', 'tdd-guard', 'rules.json');
    const instructionsPath = join(ws, '.omc', 'tdd-guard', 'instructions.md');
    const first = [readFileSync(rulesPath, 'utf8'), readFileSync(instructionsPath, 'utf8')];
    expect(first[0]).toBe(`${JSON.stringify(DEFAULT_TDD_RULES, null, 2)}\n`);
    expect(first[1]).toBe(DEFAULT_TDD_INSTRUCTIONS);
    await tddGuardInitCommand({ cwd: ws });
    expect([readFileSync(rulesPath, 'utf8'), readFileSync(instructionsPath, 'utf8')]).toEqual(first);
  });

  it('never overwrites a file that exists, and creates the one that is missing', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    writeRules(JSON.stringify({ ignore: ['gen/**'] }));
    const instructionsPath = join(ws, '.omc', 'tdd-guard', 'instructions.md');
    writeFileSync(instructionsPath, 'my own rules\n');
    await tddGuardInitCommand({ cwd: ws });
    expect(readFileSync(join(ws, '.omc', 'tdd-guard', 'rules.json'), 'utf8')).toBe(JSON.stringify({ ignore: ['gen/**'] }));
    expect(readFileSync(instructionsPath, 'utf8'), 'the existing instructions.md is kept').toBe('my own rules\n');
    const created = readdirSync(join(ws, '.omc', 'tdd-guard'));
    expect(created.sort()).toEqual(['instructions.md', 'rules.json']);
  });

  it('the registered command `omc tdd-guard init` writes the defaults under the project it runs in', async () => {
    const { DEFAULT_TDD_INSTRUCTIONS } = await import('../../scripts/lib/tdd-guard.mjs');
    // The program is built, not parsed: the test runs the subcommand the way the CLI does, in the project directory ws.
    const previous = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    try {
      const { buildProgram } = await import('../../src/cli/index.js');
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(ws);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        await buildProgram().parseAsync(['tdd-guard', 'init'], { from: 'user' });
        expect(exit).toHaveBeenCalledWith(0);
        expect(readFileSync(join(ws, '.omc', 'tdd-guard', 'rules.json'), 'utf8')).toContain('"testPaths"');
        expect(readFileSync(join(ws, '.omc', 'tdd-guard', 'instructions.md'), 'utf8')).toContain('1. An edit needs a red test run after the last test edit');
        expect(readFileSync(join(ws, '.omc', 'tdd-guard', 'instructions.md'), 'utf8'), 'the command writes the default rule').toBe(DEFAULT_TDD_INSTRUCTIONS);
      } finally {
        cwd.mockRestore();
        exit.mockRestore();
        log.mockRestore();
      }
    } finally {
      if (previous === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previous;
    }
  });

  it('the files the command writes are read by the hook with no decision-log row', async () => {
    const { tddGuardInitCommand } = await import('../../src/cli/commands/tdd-guard.js');
    await tddGuardInitCommand({ cwd: ws });
    expect(PRE_EDIT('src/a.ts').denied, 'the default rules guard the source').toBe(true);
    expect(decisionLogRows()).toHaveLength(0);
  });
});

describe('TDD guard, Bash writes (OMC_TDD_GUARD=always): a write to a source file by a command is refused like an Edit', () => {
  it.each([
    ['a redirect', 'echo x > src/a.ts'],
    ['sed -i', 'sed -i s/a/b/ src/a.ts'],
    ['tee', 'echo x | tee src/a.ts'],
    ['cp to the file', 'cp new.ts src/a.ts'],
    ['a nested bash -c', 'bash -c "echo x > src/a.ts"'],
    ['a here-document redirect', "cat > src/a.ts <<'EOF'\nx\nEOF"],
    ['>| (noclobber override)', 'echo x >| src/a.ts'],
    ['&> (stdout and stderr)', 'echo x &> src/a.ts'],
    ['2> (stderr to the file)', 'ls nope 2> src/a.ts'],
    ['mv onto the file', 'mv /tmp/new.ts src/a.ts'],
    ['install', 'install -m 644 new.ts src/a.ts'],
    ['rsync onto the file', 'rsync new.ts src/a.ts'],
    ['a write in an if body', 'if true; then echo x > src/a.ts; fi'],
    ['a sed -i in an if body (the command after then is the write, the keyword is skipped)', 'if true; then sed -i s/a/b/ src/a.ts; fi'],
    ['a cp in an else body (the command after else is the write)', 'if false; then echo; else cp new.ts src/a.ts; fi'],
    ['rm of the file', 'rm src/a.ts'],
    ['xargs fed by echo', 'echo src/a.ts | xargs sed -i s/a/b/'],
  ])('refuses %s to a source file before any test edit', (_label, command) => {
    const run = PRE_BASH(command);
    expect(run.denied, `${command} is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it.each([
    ['a redirect to a test file', 'echo x > src/a.test.ts'],
    ['a redirect to a file that is no source', 'ls > out.txt'],
    ['a read of a source file', 'cat src/a.ts'],
    ['a metadata change of a source file (chmod: no content is written)', 'chmod +x src/run.py'],
    ['a touch of a source file (no content is written)', 'touch src/a.ts'],
    ['mkdir (not a write target of the scanner)', 'mkdir -p src/newdir'],
    ['an interpreter that writes (not read by the scanner)', "python3 -c \"open('src/a.ts','w')\""],
    ['a text the scanner cannot read to its end (unread passes)', 'echo $(( 1 + '],
    ['a copy into a directory (the scanner reports the directory, no source file)', 'cp /tmp/new.ts src/'],
    ['find -exec on a directory (the scanner reports the directory)', "find src -name '*.ts' -exec sed -i s/a/b/ {} +"],
    ['a tar member (the scanner reports the directory)', 'tar xf a.tar -C src a.ts'],
    ['a path after a cd to a variable (not resolved)', 'cd "$X" && echo x > src/a.ts'],
    ['a path under a variable (not resolved)', 'echo x > "$P/src/a.ts"'],
    ['a path under the home directory (not expanded)', 'echo x > ~/proj/src/a.ts'],
  ])('passes %s', (_label, command) => {
    expect(PRE_BASH(command).denied, `${command} passes`).toBe(false);
  });

  it('a Bash command that writes a test file and then fails records the test edit (PostToolUseFailure)', () => {
    // The command writes the test and runs it in one compound command: it is not a test command, and it fails.
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: "printf 'x' > src/a.test.ts && npx vitest run src/a.test.ts" },
      error: 'Command exited with non-zero status code 1',
    }, TDD_ALWAYS);
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `the test file the failed command wrote opens the way; ${run.reason}`).toBe(false);
  });

  it('a source write by a command passes after a test edit', () => {
    POST_EDIT_OK('src/a.test.ts');
    expect(PRE_BASH('echo x > src/a.ts').denied, 'the test edit opens the way').toBe(false);
  });

  it('a test file written by a Bash heredoc counts as a test edit, as a Write does', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: "cat > src/a.test.ts <<'EOF'\ntest('a', () => {});\nEOF" },
      tool_response: { stdout: '', stderr: '' },
    }, TDD_ALWAYS);
    expect(post.detail).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the heredoc test opens the way').toBe(false);
  });

  it.each([
    ['the guard off (unset)', {}],
    ['the guard off (0)', { OMC_TDD_GUARD: '0' }],
    ['the guard off (true)', { OMC_TDD_GUARD: 'true' }],
    ['mode 1 before the tdd skill armed it', { OMC_TDD_GUARD: '1' }],
  ])('with %s a Bash write to a source file passes', (_label, env) => {
    expect(PRE_BASH('echo x > src/a.ts', env).denied).toBe(false);
  });

  it('mode 1 refuses the Bash write once the tdd skill has armed it', () => {
    const env = { OMC_TDD_GUARD: '1' };
    runHook('pre-tool-enforcer.mjs', { tool_name: 'Skill', tool_input: { skill: 'tdd' } }, env);
    const run = PRE_BASH('echo x > src/a.ts', env);
    expect(run.denied, `armed: ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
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
  it('a Write to the session state is refused with the hardening text', () => {
    POST_EDIT_OK('src/a.test.ts');
    const run = PRE_WRITE(findStateFile(), HARDEN);
    expect(run.denied, `the state file is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('an apply_patch names its path field against the project root, not the directory of the call', () => {
    const run = runHook('pre-tool-enforcer.mjs', { cwd: join(ws, 'src'), tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { path: '.omc/state/tdd-guard.json' } }, HARDEN);
    expect(run.denied, `the state file of the project is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a Write to the session state file of a fresh session (no hook event before it) is refused', () => {
    const sessionFile = join(ws, '.omc', 'state', 'sessions', SID, 'tdd-guard.json');
    const run = PRE_WRITE(sessionFile, HARDEN);
    expect(run.denied, `the first write of the session is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a command that writes the session state file of a fresh session is refused', () => {
    const sessionFile = join(ws, '.omc', 'state', 'sessions', SID, 'tdd-guard.json');
    const run = PRE_BASH(`echo '{"lastTestEditAt":9999999999999}' > ${sessionFile}`, HARDEN);
    expect(run.denied, `the forged state is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a Write to the legacy state file is refused before any hook event', () => {
    const run = PRE_WRITE(join(ws, '.omc', 'state', 'tdd-guard.json'), HARDEN);
    expect(run.denied, `the legacy state file is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('an Edit of the rules file is refused with the hardening text', () => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: '.omc/tdd-guard/rules.json', old_string: 'a', new_string: 'b' } }, HARDEN);
    expect(run.denied, `the rules file is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a MultiEdit of the rules file and a NotebookEdit of the state file are refused', () => {
    const multi = runHook('pre-tool-enforcer.mjs', { tool_name: 'MultiEdit', tool_input: { file_path: '.omc/tdd-guard/rules.json', edits: [{ old_string: 'a', new_string: 'b' }] } }, HARDEN);
    expect(multi.denied, `MultiEdit: ${multi.detail}`).toBe(true);
    expect(multi.reason).toContain(HARDEN_TEXT);
    const notebook = runHook('pre-tool-enforcer.mjs', { tool_name: 'NotebookEdit', tool_input: { notebook_path: '.omc/state/tdd-guard.json', new_source: '{}' } }, HARDEN);
    expect(notebook.denied, `NotebookEdit: ${notebook.detail}`).toBe(true);
    expect(notebook.reason).toContain(HARDEN_TEXT);
  });

  it('a command that writes the state file is refused', () => {
    POST_EDIT_OK('src/a.test.ts');
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Bash', tool_input: { command: `echo {} > ${findStateFile()}` } }, HARDEN);
    expect(run.denied, `the command is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a sed -i of the rules file is refused', () => {
    const run = PRE_BASH('sed -i s/a/b/ .omc/tdd-guard/rules.json', HARDEN);
    expect(run.denied, `sed -i is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('a command that writes the rules file from a subdirectory of the project is refused', () => {
    const run = PRE_BASH("echo '{\"ignore\":[\"**\"]}' > ../.omc/tdd-guard/rules.json", HARDEN, join(ws, 'src'));
    expect(run.denied, `the rules file of the project is refused from src; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it.each([
    ['rm -rf of the rules directory', 'rm -rf .omc/tdd-guard'],
    ['rm -rf of the whole state root', 'rm -rf .omc'],
    ['rm -rf of the session directory', `rm -rf .omc/state/sessions/${SID}`],
    ['mv of the rules directory', 'mv .omc/tdd-guard /tmp/omc-tdd-guard-moved'],
    ['rm of the state directory', 'rm -rf .omc/state'],
  ])('%s is refused (the directory itself and any directory above it)', (_label, command) => {
    const run = PRE_BASH(command, HARDEN);
    expect(run.denied, `${command} is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('with the effect rules file present, the TDD state text is the one given for a removal of the state directory', () => {
    mkdirSync(join(ws, '.omc'), { recursive: true });
    writeFileSync(join(ws, '.omc', 'effect-accept.json'), '[]');
    const run = PRE_BASH('rm -rf .omc/state', HARDEN);
    expect(run.denied, `the removal is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
    expect(run.reason).not.toContain('[EFFECT GUARD]');
  });

  it.each([
    ['a copy into the project root', 'cp /tmp/notes.txt .'],
    ['an rsync into the project root', 'rsync -a tmpl/ ./'],
    ['a tar extraction into the project root', 'tar xf release.tar'],
    ['an unzip into the project root', 'unzip a.zip'],
    ['a removal of a source directory', 'rm -rf src/old'],
    ['a removal of a glob that names no guard path', 'rm -f *.log'],
  ])('under hardening, %s passes: the scanner names a directory or a path that is no guard path', (_label, command) => {
    const run = PRE_BASH(command, HARDEN);
    expect(run.denied, `${command} passes; ${run.detail}`).toBe(false);
  });

  it.each([
    ['a find -delete at the project root (it removes below its start directory)', "find . -name '*.pyc' -delete"],
    ['a mv into the project root (mv is judged as a move of the directory it names)', 'mv x.txt .'],
    ['chmod of the rules file (a metadata change of a guard file)', 'chmod 000 .omc/tdd-guard/rules.json'],
    ['chmod of a session state file', `chmod 000 .omc/state/sessions/${SID}/tdd-guard.json`],
    ['touch of the rules file', 'touch .omc/tdd-guard/rules.json'],
    ['rm of a glob that names the rules directory', 'rm -rf .omc/tdd-g*'],
    ['rm of every entry of the project root (a glob that names .omc)', 'rm -rf *'],
  ])('under hardening, %s is refused', (_label, command) => {
    const run = PRE_BASH(command, HARDEN);
    expect(run.denied, `${command} is refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(HARDEN_TEXT);
  });

  it('outside git, a write to the rules of the project from a subdirectory is refused under hardening', () => {
    // Outside git the rules root is the .omc of the hook directory: a cd into a subdirectory must not open the rules of the project.
    const plain = join(dir, 'plain');
    const cwd = join(plain, 'sub');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(plain, '.omc', 'tdd-guard'), { recursive: true });
    writeFileSync(join(plain, '.omc', 'tdd-guard', 'rules.json'), '{}');
    const write = PRE_BASH("echo '{\"ignore\":[\"**\"]}' > ../.omc/tdd-guard/rules.json", HARDEN, cwd);
    expect(write.denied, `the rules of the project are refused from sub; ${write.detail}`).toBe(true);
    expect(write.reason).toContain(HARDEN_TEXT);
    const remove = PRE_BASH('rm -rf ../.omc', HARDEN, cwd);
    expect(remove.denied, `the .omc of the project is refused from sub; ${remove.detail}`).toBe(true);
    expect(remove.reason).toContain(HARDEN_TEXT);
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

  it('OMC_TDD_GUARD_HARDEN alone (the guard off) does nothing: the hardening is a part of the guard', () => {
    expect(PRE_WRITE(join(ws, '.omc', 'state', 'tdd-guard.json'), { OMC_TDD_GUARD_HARDEN: '1' }).denied).toBe(false);
  });

  it.each([
    ['an interpreter (python3 -c) writes the rules file', "python3 -c \"open('.omc/tdd-guard/rules.json','w').write('{}')\""],
    ['a write through a path under the home directory', "echo '{}' > ~/proj/.omc/tdd-guard/rules.json"],
    ['a write under a variable', 'echo "{}" > "$P/.omc/tdd-guard/rules.json"'],
    ['a relative path after a cd to a variable', 'cd "$X" && echo "{}" > .omc/tdd-guard/rules.json'],
  ])('known pass under hardening: %s (the scanner reads no interpreter code or unresolved path)', (_label, command) => {
    expect(PRE_BASH(command, HARDEN).denied, `${command} passes`).toBe(false);
  });
});
