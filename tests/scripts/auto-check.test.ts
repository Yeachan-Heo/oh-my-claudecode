import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

// Auto lint and test with a fix report (scripts/auto-check.mjs). The commands in these tests are `node -e`
// stubs and a fake ruff on PATH; the feature runs no real linter or test runner here.

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'auto-check.mjs');
const HOOKS = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
  hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ timeout: number; args?: string[] }> }>>;
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Sandbox {
  home: string;
  proj: string;
  bin: string;
}

// A project whose repository has `autoCheck` settings in the user config file: the only file that sets the commands.
function sandbox(autoCheck?: unknown): Sandbox {
  const sb = { home: tmp('ac-home-'), proj: tmp('ac-proj-'), bin: tmp('ac-bin-') };
  // Without an argument the repository has an entry with no command: the syntax report still runs.
  userConfig(sb, typeof autoCheck === 'string' ? autoCheck : JSON.stringify({ autoCheck: { repos: { [sb.proj]: autoCheck ?? {} } } }));
  return sb;
}

function userConfig(sb: Sandbox, text: string): void {
  mkdirSync(join(sb.home, '.claude'), { recursive: true });
  writeFileSync(join(sb.home, '.claude', '.omc-config.json'), text);
}

function projectConfig(sb: Sandbox, text: string): void {
  mkdirSync(join(sb.proj, '.omc'), { recursive: true });
  writeFileSync(join(sb.proj, '.omc', 'config.json'), text);
}

interface HookOutput {
  continue?: boolean;
  suppressOutput?: boolean;
  systemMessage?: string;
  decision?: string;
  reason?: string;
  hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
}

interface HookRun {
  status: number | null;
  json: HookOutput | undefined;
  additionalContext: string;
  reason: string;
  decision: string | undefined;
}

function runHook(sb: Sandbox, args: string[], payload: Record<string, unknown>, env: Record<string, string> = {}, script = SCRIPT): HookRun {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: sb.proj,
    // sb.bin comes first: a fake tool there must win over the real one next to node (a real npx would run first otherwise).
    env: {
      PATH: `${sb.bin}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      HOME: sb.home,
      LANG: 'C.UTF-8',
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      ...env,
    },
    input: JSON.stringify({ session_id: 'sess-1', cwd: sb.proj, ...payload }),
    encoding: 'utf-8',
    timeout: 60_000,
  });
  if (result.status === null) throw new Error(`auto-check did not exit: ${result.error?.message ?? result.signal}`);
  const stdout = result.stdout.trim();
  const json = stdout ? JSON.parse(stdout) as HookOutput : undefined;
  return {
    status: result.status,
    json,
    additionalContext: String(json?.hookSpecificOutput?.additionalContext ?? ''),
    reason: String(json?.reason ?? ''),
    decision: json?.decision,
  };
}

const edit = (file: string, tool = 'Edit') => ({
  hook_event_name: 'PostToolUse',
  tool_name: tool,
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
});
const stop = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' };

const FAIL_LINT = ['node', '-e', "process.stderr.write('E1');process.exit(1)"];
const PASS_LINT = ['node', '-e', 'process.exit(0)'];

// The syntax report reads dist/, which `tsc -p tsconfig.build.json` writes (CI runs it before the tests). A missing build fails here with its cause.
function requireSyntaxBuild(): void {
  const built = join(REPO_ROOT, 'dist', 'features', 'enclosing-symbol', 'index.js');
  if (!existsSync(built) || !readFileSync(built, 'utf-8').includes('syntaxErrorLines')) {
    throw new Error(`the syntax report tests need a current build: run npm run build (${built} is missing or lacks syntaxErrorLines)`);
  }
}

describe('auto check: switch and config', () => {
  it('with OMC_AUTO_CHECK=0 it exits at once and runs no lint command', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', "require('fs').writeFileSync('ran.txt','x');process.exit(1)"] } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const run = runHook(sb, [], edit(file), { OMC_AUTO_CHECK: '0' });
    expect(run.status).toBe(0);
    expect(run.json).toEqual({ continue: true });
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('an unreadable config file counts as no entry: nothing runs', () => {
    const sb = sandbox('{ not json');
    const file = join(sb.proj, 'bad.py');
    writeFileSync(file, 'def f(:\n    pass\n');
    const run = runHook(sb, [], edit(file, 'Write'));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toBe('');
  });

  it('a lint or test command in the project file does not run, and the same commands in the user file do', () => {
    const lintRan = "require('fs').writeFileSync('lint.txt','x');process.exit(1)";
    const testRan = "require('fs').writeFileSync('test.txt','x');process.exit(1)";
    const project = sandbox();
    // A git repository makes proj/.omc the state root of the project, so a project file read there would be found.
    expect(spawnSync('git', ['init', '-q'], { cwd: project.proj }).status).toBe(0);
    projectConfig(project, JSON.stringify({ autoCheck: { lint: { '.ts': ['node', '-e', lintRan] }, test: ['node', '-e', testRan] } }));
    const projectFile = join(project.proj, 'a.ts');
    writeFileSync(projectFile, 'export const a = 1;\n');
    const projectEdit = runHook(project, [], edit(projectFile));
    const projectStop = runHook(project, ['stop'], stop);
    expect(projectEdit.status).toBe(0);
    expect(projectStop.status).toBe(0);
    expect(existsSync(join(project.proj, 'lint.txt'))).toBe(false);
    expect(existsSync(join(project.proj, 'test.txt'))).toBe(false);

    const user = sandbox({ lint: { '.ts': ['node', '-e', lintRan] }, test: ['node', '-e', testRan] });
    const userFile = join(user.proj, 'a.ts');
    writeFileSync(userFile, 'export const a = 1;\n');
    const userEdit = runHook(user, [], edit(userFile));
    const userStop = runHook(user, ['stop'], stop);
    expect(userEdit.status).toBe(0);
    expect(userStop.status).toBe(0);
    expect(existsSync(join(user.proj, 'lint.txt'))).toBe(true);
    expect(existsSync(join(user.proj, 'test.txt'))).toBe(true);
  });
  it('the commands of one repository never run in another', () => {
    const lintRan = "require('fs').writeFileSync('lint.txt','x');process.exit(1)";
    const testRan = "require('fs').writeFileSync('test.txt','x');process.exit(1)";
    const other = tmp('ac-proj-');
    const mine = tmp('ac-proj-');
    const sb: Sandbox = { home: tmp('ac-home-'), proj: other, bin: tmp('ac-bin-') };
    userConfig(sb, JSON.stringify({ autoCheck: { repos: { [mine]: { lint: { '.ts': ['node', '-e', lintRan] }, test: ['node', '-e', testRan] } } } }));
    const file = join(other, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    expect(runHook(sb, [], edit(file)).status).toBe(0);
    expect(runHook(sb, ['stop'], stop).status).toBe(0);
    expect(existsSync(join(other, 'lint.txt'))).toBe(false);
    expect(existsSync(join(other, 'test.txt'))).toBe(false);
  });
});

describe('auto check: lint after an edit', () => {
  it('a failing lint command puts its output into additionalContext', () => {
    const sb = sandbox({ lint: { '.ts': FAIL_LINT } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.status).toBe(0);
    expect(run.json?.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    expect(run.additionalContext).toContain('E1');
    expect(run.additionalContext).toContain('a.ts');
  });

  it('a passing lint command adds no output', () => {
    const sb = sandbox({ lint: { '.ts': PASS_LINT } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.status).toBe(0);
    expect(run.json).toEqual({ continue: true, suppressOutput: true });
  });

  it('the file path reaches the command through {file} as one argument, with a space and a semicolon in its name', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', 'process.stderr.write(JSON.stringify(process.argv.slice(1)));process.exit(1)', '{file}'] } });
    const file = join(sb.proj, 'nested', 'my file; b.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'export const b = 1;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.additionalContext).toContain(JSON.stringify([file]));
  });

  it('a lint command that is not installed is noted once per session and is not a fix round', () => {
    const sb = sandbox({ lint: { '.ts': ['definitely-missing-lint-tool-x'] } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const runs = [1, 2, 3, 4, 5].map(() => runHook(sb, [], edit(file)));
    for (const run of runs) expect(run.status).toBe(0);
    const notes = runs.map((run) => run.additionalContext).filter((text) => text !== '');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('command not found: definitely-missing-lint-tool-x');
    expect(notes[0]).not.toContain('fix round');
  });

  it('the fourth failure of one file gets one note to stop, and the rounds before it ask for a fix', () => {
    const sb = sandbox({ lint: { '.ts': FAIL_LINT } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const runs = [1, 2, 3, 4].map(() => runHook(sb, [], edit(file)));
    for (const run of runs.slice(0, 3)) {
      expect(run.additionalContext).toContain('E1');
      expect(run.additionalContext).not.toContain('stop');
    }
    expect(runs[3].additionalContext).toContain('stop');
    expect(runs[3].additionalContext).not.toContain('E1');
    const fifth = runHook(sb, [], edit(file));
    expect(fifth.additionalContext).toBe('');
  });

  it('a passing lint run clears the round count of its file', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', "process.exit(require('fs').existsSync('ok.flag') ? 0 : 1)"] } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    expect(runHook(sb, [], edit(file)).additionalContext).toContain('fix round 1 of 3');
    writeFileSync(join(sb.proj, 'ok.flag'), '');
    expect(runHook(sb, [], edit(file)).additionalContext).toBe('');
    rmSync(join(sb.proj, 'ok.flag'));
    expect(runHook(sb, [], edit(file)).additionalContext).toContain('fix round 1 of 3');
  });

  it('a long lint output keeps its last lines in the context, after the header', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', "for (let i = 0; i < 60; i++) process.stderr.write('line ' + i + ' ' + 'x'.repeat(100) + '\\n'); process.stderr.write('LINT-SUMMARY-END'); process.exit(1)"] } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.additionalContext).toContain('Lint failed for a.ts');
    expect(run.additionalContext).toContain('LINT-SUMMARY-END');
  });

  it('the golangci-lint preset runs in the file directory on `.`, which lints the whole package', () => {
    const sb = sandbox({ preset: 'golangci-lint' });
    writeFileSync(join(sb.bin, 'golangci-lint'), '#!/bin/sh\necho "ran in $(pwd) with $*" >&2\nexit 1\n');
    chmodSync(join(sb.bin, 'golangci-lint'), 0o755);
    const file = join(sb.proj, 'pkg', 'a.go');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'package pkg\n');
    const run = runHook(sb, [], edit(file, 'Write'));
    expect(run.additionalContext).toContain('pkg with run .');
  });

  it('the eslint preset runs nothing without the project eslint, and runs npx when the project has one', () => {
    const sb = sandbox({ preset: 'eslint' });
    writeFileSync(join(sb.bin, 'npx'), '#!/bin/sh\necho "NPX-RAN $*" >&2\nexit 1\n');
    chmodSync(join(sb.bin, 'npx'), 0o755);
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const missing = runHook(sb, [], edit(file));
    expect(missing.status).toBe(0);
    expect(missing.additionalContext).toContain('eslint is not installed');
    expect(missing.additionalContext).not.toContain('NPX-RAN');
    mkdirSync(join(sb.proj, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(sb.proj, 'node_modules', '.bin', 'eslint'), '');
    expect(runHook(sb, [], edit(file)).additionalContext).toContain('NPX-RAN');
  });

  it('a skipped eslint preset still gives the syntax report of the file, after its note', () => {
    requireSyntaxBuild();
    const sb = sandbox({ preset: 'eslint' });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = (;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toContain('eslint is not installed');
    expect(run.additionalContext).toContain('SYNTAX CHECK');
  });

  it('a preset supplies the command for its language, with the file path after the preset arguments', () => {
    const sb = sandbox({ preset: 'ruff' });
    const fakeRuff = join(sb.bin, 'ruff');
    writeFileSync(fakeRuff, '#!/bin/sh\necho "ruff-ran $*" >&2\nexit 1\n');
    chmodSync(fakeRuff, 0o755);
    const file = join(sb.proj, 'mod.py');
    writeFileSync(file, 'x = 1\n');
    const run = runHook(sb, [], edit(file, 'Write'));
    expect(run.additionalContext).toContain('ruff-ran check');
    expect(run.additionalContext).toContain('mod.py');
  });
});

// The lint command passes only when the file already holds the formatter's output.
const FORMATTED_LINT = ['node', '-e', "if (!require('fs').readFileSync(process.argv[1], 'utf-8').includes('const x = 1;')) { process.stderr.write('UNFORMATTED'); process.exit(1); }", '{file}'];
const FORMAT_STUB = "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], 'const x = 1;\\n');\n";

function findFile(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory()) {
      const found = findFile(path, name);
      if (found) return found;
    }
  }
  return undefined;
}

// The formatter commands come from the user config only (scripts/lib/formatter.mjs); the project file may only switch one off.
function userFormatter(sb: Sandbox, formatter: unknown): void {
  const path = join(sb.home, '.claude', '.omc-config.json');
  const current = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown> : {};
  userConfig(sb, JSON.stringify({ ...current, formatter }));
}

describe('auto check: formatter before lint (OMC_FORMATTER=1 with OMC_AUTO_CHECK=1)', () => {
  it('formats the edited file before the lint command reads it', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    userFormatter(sb, { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'stub-fmt.mjs'), FORMAT_STUB);
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const  x=1');
    const run = runHook(sb, [], edit(file), { OMC_FORMATTER: '1' });
    expect(run.status).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe('const x = 1;\n');
    expect(run.additionalContext).not.toContain('UNFORMATTED');
    expect(run.additionalContext).toContain('formatted by stub');
  });

  it('without OMC_FORMATTER=1 the user formatter does not rewrite the file', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    userFormatter(sb, { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'stub-fmt.mjs'), FORMAT_STUB);
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const  x=1');
    const run = runHook(sb, [], edit(file));
    expect(run.status).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe('const  x=1');
    expect(run.additionalContext).toContain('UNFORMATTED');
    expect(run.additionalContext).not.toContain('formatted by');
  });

  it('with the formatter off in the project file, the lint command sees the file as it was edited', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    // The formatter switch of a project file is read from the project's .omc, which is a git repository's own state root.
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    userFormatter(sb, { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'stub-fmt.mjs'), FORMAT_STUB);
    projectConfig(sb, JSON.stringify({ formatter: false }));
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const  x=1');
    const run = runHook(sb, [], edit(file), { OMC_FORMATTER: '1' });
    expect(run.status).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe('const  x=1');
    expect(run.additionalContext).toContain('UNFORMATTED');
  });

  it('without the project switch the same user formatter runs before the lint command', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    userFormatter(sb, { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'stub-fmt.mjs'), FORMAT_STUB);
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const  x=1');
    const run = runHook(sb, [], edit(file), { OMC_FORMATTER: '1' });
    expect(readFileSync(file, 'utf-8')).toBe('const x = 1;\n');
    expect(run.additionalContext).not.toContain('UNFORMATTED');
  });

  it('a failing formatter is logged, and the lint command still runs', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    userFormatter(sb, { failing: { command: [process.execPath, 'fail-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'fail-fmt.mjs'), "process.stderr.write('boom\\n');\nprocess.exit(1);\n");
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const  x=1');
    const run = runHook(sb, [], edit(file), { OMC_FORMATTER: '1' });
    expect(run.additionalContext).toContain('UNFORMATTED');
    const logPath = findFile(sb.proj, 'formatter.log') ?? findFile(sb.home, 'formatter.log');
    expect(logPath).toBeDefined();
    expect(readFileSync(logPath as string, 'utf-8')).toContain('failing');
  });

  it('a formatter that changes nothing adds no note', () => {
    const sb = sandbox({ lint: { '.ts': FORMATTED_LINT } });
    userFormatter(sb, { noop: { command: [process.execPath, 'noop-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeFileSync(join(sb.proj, 'noop-fmt.mjs'), 'process.exitCode = 0;\n');
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'const x = 1;\n');
    const run = runHook(sb, [], edit(file), { OMC_FORMATTER: '1' });
    expect(run.json).toEqual({ continue: true, suppressOutput: true });
  });
});

describe('auto check: syntax report when no lint command is set', () => {
  beforeAll(() => requireSyntaxBuild());

  it('a Python file that does not parse gets a report with its line number', () => {
    const sb = sandbox();
    const file = join(sb.proj, 'bad.py');
    writeFileSync(file, 'def f(:\n    pass\n');
    const run = runHook(sb, [], edit(file, 'Write'));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toMatch(/line 1\b/);
  });

  it('a Python file that parses gets no report', () => {
    const sb = sandbox();
    const file = join(sb.proj, 'good.py');
    writeFileSync(file, 'def f(x):\n    return x\n');
    const run = runHook(sb, [], edit(file, 'Write'));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toBe('');
  });

  it('without ast-grep the report is left out and the hook exits 0', () => {
    // The scripts and the symbol module are copied into a directory with no node_modules: the ast-grep import fails there.
    const sb = sandbox();
    const file = join(sb.proj, 'bad.py');
    writeFileSync(file, 'def f(:\n    pass\n');
    expect(runHook(sb, [], edit(file, 'Write')).additionalContext).toMatch(/line 1\b/);
    const root = tmp('ac-noast-');
    cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
    cpSync(join(REPO_ROOT, 'dist', 'features', 'enclosing-symbol'), join(root, 'dist', 'features', 'enclosing-symbol'), { recursive: true });
    const run = runHook(sb, [], edit(file, 'Write'), { CLAUDE_PLUGIN_ROOT: root }, join(root, 'scripts', 'auto-check.mjs'));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toBe('');
  });
});

describe('auto check: test run on Stop', () => {
  const FAIL_TEST = ['node', '-e', "process.stdout.write('FAIL x');process.exit(1)"];

  it('a Stop after an edit runs the test command and blocks on its failure', () => {
    const sb = sandbox({ test: FAIL_TEST });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    const run = runHook(sb, ['stop'], stop);
    expect(run.status).toBe(0);
    expect(run.decision).toBe('block');
    expect(run.reason).toContain('FAIL x');
  });

  it('a test command that is not installed does not block the Stop and is noted once', () => {
    const sb = sandbox({ test: ['definitely-missing-test-tool-x'] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    const run = runHook(sb, ['stop'], stop);
    expect(run.status).toBe(0);
    expect(run.decision).toBeUndefined();
    expect(run.json?.systemMessage).toContain('definitely-missing-test-tool-x');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).json?.systemMessage).toBeUndefined();
  });

  it('a Stop without an edit since the last run does not run the test command', () => {
    const sb = sandbox({ test: ['node', '-e', "require('fs').appendFileSync('runs.txt','x');process.exit(1)"] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const first = runHook(sb, ['stop'], stop);
    expect(first.decision).toBeUndefined();
    expect(existsSync(join(sb.proj, 'runs.txt'))).toBe(false);
    runHook(sb, [], edit(file));
    runHook(sb, ['stop'], stop);
    expect(readFileSync(join(sb.proj, 'runs.txt'), 'utf-8')).toBe('x');
    const again = runHook(sb, ['stop'], stop);
    expect(again.decision).toBeUndefined();
    expect(readFileSync(join(sb.proj, 'runs.txt'), 'utf-8')).toBe('x');
  });

  it('after maxFixRounds failures the Stop is not blocked any more', () => {
    const sb = sandbox({ test: FAIL_TEST, maxFixRounds: 1 });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBeUndefined();
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBeUndefined();
  });

  it('a green run clears the failure count', () => {
    // The stub passes while ok.flag exists in the project.
    const sb = sandbox({ test: ['node', '-e', "process.exit(require('fs').existsSync('ok.flag') ? 0 : 1)"], maxFixRounds: 1 });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
    writeFileSync(join(sb.proj, 'ok.flag'), '');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBeUndefined();
    rmSync(join(sb.proj, 'ok.flag'));
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
  });

  it('a test command that runs out of time is reported on every Stop and blocks nothing', () => {
    const sb = sandbox({ test: ['node', '-e', 'setTimeout(() => {}, 10000)'], testTimeoutMs: 500 });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    for (let i = 0; i < 2; i++) {
      runHook(sb, [], edit(file));
      const run = runHook(sb, ['stop'], stop);
      expect(run.status).toBe(0);
      expect(run.decision).toBeUndefined();
      expect(run.json?.systemMessage).toContain('timed out after 500 ms');
    }
  });

  it('a Stop that no hook may block passes without running the tests, and the pending edit stays for the next Stop', () => {
    const sb = sandbox({ test: FAIL_TEST });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    for (const stop_reason of ['context_limit', 'user_cancel', 'authentication_error']) {
      const run = runHook(sb, ['stop'], { ...stop, stop_reason });
      expect(run.status).toBe(0);
      expect(run.decision).toBeUndefined();
    }
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
  });

  it('a long test output keeps its last lines in the reason', () => {
    const sb = sandbox({ test: ['node', '-e', "for (let i = 0; i < 60; i++) process.stdout.write('line ' + i + ' ' + 'x'.repeat(120) + '\\n'); process.stdout.write('TEST-SUMMARY-END'); process.exit(1)"] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    const run = runHook(sb, ['stop'], stop);
    expect(run.decision).toBe('block');
    expect(run.reason).toContain('fix round 1 of 3');
    expect(run.reason).toContain('TEST-SUMMARY-END');
  });

  it('an edit made while the test command runs keeps the next Stop running the tests', () => {
    const sb = sandbox({ test: ['node', 'test-run.mjs'] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const editPayload = JSON.stringify({ session_id: 'sess-1', cwd: sb.proj, ...edit(file) });
    // The first run makes an edit through the hook, as a concurrent PostToolUse would, and fails.
    writeFileSync(join(sb.proj, 'test-run.mjs'), [
      "import { execFileSync } from 'node:child_process';",
      "import { existsSync, writeFileSync } from 'node:fs';",
      "if (!existsSync('ran.flag')) {",
      "  writeFileSync('ran.flag', '');",
      `  execFileSync(process.execPath, [${JSON.stringify(SCRIPT)}], { input: ${JSON.stringify(editPayload)}, env: process.env });`,
      '}',
      "process.stdout.write('FAIL x');",
      'process.exit(1);',
    ].join('\n'));
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
    expect(runHook(sb, ['stop'], stop).decision).toBe('block');
  });
});

describe('auto check: a passing test run on Stop counts for the discipline gate', () => {
  const PASS_TEST = ['node', '-e', 'process.exit(0)'];
  const FAIL_TEST = ['node', '-e', "process.stdout.write('FAIL x');process.exit(1)"];
  const DISCIPLINE_ON = { OMC_DISCIPLINE: '1' };

  /** A git repository of its own, under a real path, so that its key in the user config is the one the hook computes. */
  function gitRepo(prefix: string): string {
    const path = realpathSync.native(tmp(prefix));
    expect(spawnSync('git', ['init', '-q'], { cwd: path }).status).toBe(0);
    return path;
  }

  /** The discipline state that the hooks wrote in the sandbox (the home or the project), or null when none was written. */
  function disciplineState(sb: Sandbox): Record<string, number> | null {
    const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return walk(child);
      return entry.name === 'discipline.json' ? [child] : [];
    });
    const found = [sb.proj, sb.home].flatMap((root) => walk(root));
    expect(found.length).toBeLessThanOrEqual(1);
    return found.length === 0 ? null : JSON.parse(readFileSync(found[0], 'utf-8')) as Record<string, number>;
  }

  it('a Stop whose test passes is a check after the last edit', () => {
    const sb = sandbox({ test: PASS_TEST });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file), DISCIPLINE_ON);
    expect(runHook(sb, ['stop'], stop, DISCIPLINE_ON).decision).toBeUndefined();
    expect(disciplineState(sb)?.lastVerifySeq).toBeGreaterThan(0);
  });

  it('a Stop whose test fails does not count', () => {
    const sb = sandbox({ test: FAIL_TEST });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file), DISCIPLINE_ON);
    expect(runHook(sb, ['stop'], stop, DISCIPLINE_ON).decision).toBe('block');
    expect(disciplineState(sb)?.lastVerifySeq).toBeUndefined();
  });

  it('no discipline state is written while discipline mode is off', () => {
    const sb = sandbox({ test: PASS_TEST });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    runHook(sb, ['stop'], stop);
    expect(disciplineState(sb)).toBeNull();
  });

  it('a pass does not count when a repository edited in the same turn has no test command', () => {
    const passing = gitRepo('ac-pass-');
    const untested = gitRepo('ac-untested-');
    const sb = sandbox();
    userConfig(sb, JSON.stringify({ autoCheck: { repos: { [passing]: { test: PASS_TEST }, [untested]: {} } } }));
    const passFile = join(passing, 'a.ts');
    const untestedFile = join(untested, 'a.ts');
    writeFileSync(passFile, 'export const a = 1;\n');
    writeFileSync(untestedFile, 'export const b = 1;\n');
    runHook(sb, [], edit(passFile), DISCIPLINE_ON);
    runHook(sb, [], edit(untestedFile), DISCIPLINE_ON);
    expect(runHook(sb, ['stop'], stop, DISCIPLINE_ON).decision).toBeUndefined();
    expect(disciplineState(sb)?.lastVerifySeq).toBeUndefined();
  });

  it('a pass in one repository does not count when another repository of the same Stop failed', () => {
    const passing = gitRepo('ac-pass-');
    const failing = gitRepo('ac-fail-');
    const sb = sandbox();
    userConfig(sb, JSON.stringify({ autoCheck: { repos: { [passing]: { test: PASS_TEST }, [failing]: { test: FAIL_TEST } } } }));
    const passFile = join(passing, 'a.ts');
    const failFile = join(failing, 'a.ts');
    writeFileSync(passFile, 'export const a = 1;\n');
    writeFileSync(failFile, 'export const b = 1;\n');
    runHook(sb, [], edit(passFile), DISCIPLINE_ON);
    runHook(sb, [], edit(failFile), DISCIPLINE_ON);
    expect(runHook(sb, ['stop'], stop, DISCIPLINE_ON).decision).toBe('block');
    expect(disciplineState(sb)?.lastVerifySeq).toBeUndefined();
  });
});

describe('auto check: registration in hooks/hooks.json', () => {
  it('runs on Write, Edit and MultiEdit with a 30 second timeout', () => {
    const entry = HOOKS.hooks.PostToolUse?.find(group => group.matcher === 'Write|Edit|MultiEdit'
      && group.hooks.some(hook => hook.args?.at(-1) === '${CLAUDE_PLUGIN_ROOT}/scripts/auto-check.mjs'));
    expect(entry?.hooks[0]?.timeout).toBe(30);
  });

  it('runs its test step on Stop with the stop argument and a 130 second timeout', () => {
    const hook = HOOKS.hooks.Stop?.flatMap(group => group.hooks)
      .find(candidate => candidate.args?.at(-1) === 'stop' && candidate.args.includes('${CLAUDE_PLUGIN_ROOT}/scripts/auto-check.mjs'));
    expect(hook?.timeout).toBe(130);
  });
});

describe('auto check: documentation edits, Windows package managers, setup question', () => {
  it('an edit of a documentation file does not run the test command on Stop', () => {
    const sb = sandbox({ test: ['node', '-e', "require('fs').writeFileSync('ran.txt','x');process.exit(1)"] });
    const file = join(sb.proj, 'README.md');
    writeFileSync(file, '# doc\n');
    runHook(sb, [], edit(file));
    expect(runHook(sb, ['stop'], stop).status).toBe(0);
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('npm and npx start through cmd.exe on Windows, and an argument cmd.exe would expand is refused', async () => {
    const { spawnSpecFor } = await import('../../scripts/lib/auto-check-config.mjs');
    const shims = tmp('ac-shims-');
    writeFileSync(join(shims, 'npm.cmd'), '');
    writeFileSync(join(shims, 'npx.cmd'), '');
    const pathEnv = shims;
    expect(spawnSpecFor(['npm', 'test'], 'win32', 'cmd.exe', pathEnv)).toEqual({ command: 'cmd.exe', args: ['/d', '/s', '/c', '"npm.cmd "test""'], windowsVerbatimArguments: true });
    expect(spawnSpecFor(['npx', 'eslint', 'a%b.ts'], 'win32', 'cmd.exe', pathEnv)).toEqual({ refused: 'npx argument has a character cmd.exe would expand' });
    expect(spawnSpecFor(['pnpm', 'test'], 'win32', 'cmd.exe', shims)).toEqual({ missing: 'pnpm' });
    expect(spawnSpecFor(['yarn', 'test'], 'win32', 'cmd.exe', '')).toEqual({ missing: 'yarn' });
    expect(spawnSpecFor(['npm', 'test'], 'linux')).toEqual({ command: 'npm', args: ['test'], windowsVerbatimArguments: false });
  });

  it('detect names the eslint preset and the npm test command of a repository', () => {
    const repo = tmp('ac-detect-');
    writeFileSync(join(repo, 'eslint.config.js'), 'export default [];\n');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    const home = tmp('ac-home-');
    const out = spawnSync(process.execPath, [SCRIPT, 'detect'], { cwd: repo, env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, '.claude') }, encoding: 'utf-8' });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ preset: 'eslint', test: ['npm', 'test'] });
  });

  it('save writes the answered entry of the repository and keeps the other keys of the user config', () => {
    const repo = tmp('ac-save-');
    const home = tmp('ac-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.omc-config.json'), JSON.stringify({ keep: 1 }));
    const out = spawnSync(process.execPath, [SCRIPT, 'save'], { cwd: repo, env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, '.claude') }, input: JSON.stringify({ preset: 'eslint' }), encoding: 'utf-8' });
    expect(out.status).toBe(0);
    const saved = JSON.parse(readFileSync(join(home, '.claude', '.omc-config.json'), 'utf-8'));
    expect(saved.keep).toBe(1);
    expect(Object.values(saved.autoCheck.repos)).toEqual([{ preset: 'eslint' }]);
  });
});

describe('auto check: entries, worktrees, documentation files, setup answers', () => {
  const RAN = "require('fs').writeFileSync('ran.txt','x');process.exit(1)";

  it('a file of a repository without an entry runs nothing, even in a session inside a repository with one', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] }, test: ['node', '-e', RAN] });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const nested = join(sb.proj, 'vendor', 'b');
    mkdirSync(nested, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: nested }).status).toBe(0);
    const file = join(nested, 'x.ts');
    writeFileSync(file, 'export const x = 1;\n');
    const run = runHook(sb, [], edit(file));
    expect(run.status).toBe(0);
    expect(run.additionalContext).toBe('');
    expect(runHook(sb, ['stop'], stop).decision).toBeUndefined();
    expect(existsSync(join(nested, 'ran.txt'))).toBe(false);
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('a file of a repository with an entry runs the command in that repository, from a session elsewhere', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const elsewhere = tmp('ac-elsewhere-');
    const file = join(sb.proj, 'src', 'a.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], { ...edit(file), cwd: elsewhere });
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(true);
  });

  // The test marks the directory it runs in, so each tree's run leaves its own file.
  const MARK = "require('fs').writeFileSync('ran-' + require('path').basename(process.cwd()) + '.txt', 'x')";

  // The links git writes for a worktree: the worktree's `.git` file names its gitdir; the gitdir has a `commondir` naming the main `.git`
  // and a `gitdir` file naming the worktree's `.git` back. Returns the gitdir.
  function linkWorktree(main: string, worktree: string): string {
    const admin = join(main, '.git', 'worktrees', 'wt');
    mkdirSync(admin, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(admin, 'commondir'), '../..\n');
    writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
    writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
    return admin;
  }

  // A repository with one commit, so `git worktree add` works; returns the worktree path.
  function repoWithWorktree(sb: Sandbox): string {
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    expect(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: sb.proj }).status).toBe(0);
    const worktree = join(sb.home, 'wt');
    expect(spawnSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: sb.proj }).status).toBe(0);
    return worktree;
  }

  it('a git worktree of a repository with an entry runs the command in the worktree', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const worktree = join(sb.home, 'wt');
    linkWorktree(sb.proj, worktree);
    const file = join(worktree, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    expect(existsSync(join(worktree, 'ran.txt'))).toBe(true);
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('a real git worktree runs the command of its main repository in the worktree', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    const worktree = repoWithWorktree(sb);
    const file = join(worktree, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    expect(existsSync(join(worktree, 'ran.txt'))).toBe(true);
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('a .git file that a foreign directory writes borrows no entry unless git links the worktree both ways', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const admin = linkWorktree(sb.proj, join(sb.home, 'unused'));
    const other = join(sb.home, 'elsewhere');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, '.git'), 'gitdir: x\n');
    const cases: Array<[string, (foreign: string) => void]> = [
      ['a gitdir outside worktrees, with a commondir that names the main .git', foreign => {
        mkdirSync(join(foreign, 'gd'), { recursive: true });
        writeFileSync(join(foreign, 'gd', 'commondir'), `${join(sb.proj, '.git')}\n`);
        writeFileSync(join(foreign, '.git'), 'gitdir: ./gd\n');
      }],
      ['a gitdir under worktrees, without a gitdir file back', foreign => {
        writeFileSync(join(foreign, '.git'), `gitdir: ${admin}\n`);
      }],
      ['a gitdir under worktrees, whose gitdir file names another .git', foreign => {
        writeFileSync(join(admin, 'gitdir'), `${join(other, '.git')}\n`);
        writeFileSync(join(foreign, '.git'), `gitdir: ${admin}\n`);
      }],
    ];
    for (const [name, setup] of cases) {
      rmSync(join(admin, 'gitdir'), { force: true });
      const foreign = tmp('ac-foreign-');
      setup(foreign);
      const file = join(foreign, 'src', 'a.ts');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'export const a = 1;\n');
      runHook(sb, [], edit(file));
      expect(existsSync(join(foreign, 'ran.txt')), name).toBe(false);
    }
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('a .git file in a parent directory of a file outside git borrows no entry', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const admin = linkWorktree(sb.proj, join(sb.home, 'unused'));
    rmSync(join(admin, 'gitdir'), { force: true });
    const outer = tmp('ac-outer-');
    writeFileSync(join(outer, '.git'), `gitdir: ${admin}\n`);
    const file = join(outer, 'inner', 'a.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    expect(existsSync(join(outer, 'ran.txt'))).toBe(false);
  });

  it('the pending test of each worktree of a repository stays pending until its own Stop', () => {
    const sb = sandbox({ test: ['node', '-e', MARK] });
    const worktree = repoWithWorktree(sb);
    const mainFile = join(sb.proj, 'a.ts');
    const worktreeFile = join(worktree, 'a.ts');
    writeFileSync(mainFile, 'export const a = 1;\n');
    writeFileSync(worktreeFile, 'export const a = 1;\n');
    runHook(sb, [], edit(mainFile));
    runHook(sb, [], edit(worktreeFile));
    const run = runHook(sb, ['stop'], stop);
    expect(run.status).toBe(0);
    expect(run.decision).toBeUndefined();
    expect(existsSync(join(sb.proj, `ran-${basename(sb.proj)}.txt`))).toBe(true);
    expect(existsSync(join(worktree, 'ran-wt.txt'))).toBe(true);
  });

  it('a worktree removed before the Stop is dropped from the pending list without a note', () => {
    const sb = sandbox({ test: ['node', '-e', MARK] });
    const worktree = repoWithWorktree(sb);
    const worktreeFile = join(worktree, 'a.ts');
    writeFileSync(worktreeFile, 'export const a = 1;\n');
    runHook(sb, [], edit(worktreeFile));
    rmSync(worktree, { recursive: true, force: true });
    const run = runHook(sb, ['stop'], stop);
    expect(run.status).toBe(0);
    expect(run.decision).toBeUndefined();
    expect(run.json?.systemMessage ?? '').not.toContain('command not found');
  });

  it('the test commands of one Stop share its time budget; a test cut by its own limit ends unknown, a test that lost its time waits', () => {
    const sb = sandbox({ testTimeoutMs: 60_000 });
    const worktree = repoWithWorktree(sb);
    const flag = join(sb.home, 'fast.flag');
    // Sleeps until the flag exists, so the first Stop has to cut it.
    const slow = `if (require('fs').existsSync(${JSON.stringify(flag)})) { ${MARK} } else { setTimeout(() => {}, 20000); }`;
    userConfig(sb, JSON.stringify({ autoCheck: { repos: { [sb.proj]: { testTimeoutMs: 60_000, test: ['node', '-e', slow] } } } }));
    const mainFile = join(sb.proj, 'a.ts');
    const worktreeFile = join(worktree, 'a.ts');
    writeFileSync(mainFile, 'export const a = 1;\n');
    writeFileSync(worktreeFile, 'export const a = 1;\n');
    runHook(sb, [], edit(mainFile));
    runHook(sb, [], edit(worktreeFile));
    const first = runHook(sb, ['stop'], stop, { OMC_AUTO_CHECK_STOP_BUDGET_MS: '2000' });
    expect(first.decision).toBeUndefined();
    expect(first.json?.systemMessage).toContain('result is unknown');
    expect(first.json?.systemMessage).toContain('did not run');
    writeFileSync(flag, '');
    const second = runHook(sb, ['stop'], stop);
    expect(second.decision).toBeUndefined();
    // The main repository's test was cut by its own limit: its result is unknown and it is not run again.
    expect(existsSync(join(sb.proj, `ran-${basename(sb.proj)}.txt`))).toBe(false);
    expect(existsSync(join(worktree, 'ran-wt.txt'))).toBe(true);
  });

  it('a .git symlink to another worktree or to a main .git directory borrows no entry', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    const worktree = repoWithWorktree(sb);
    // A symbolic link is not a worktree link, whatever it points to.
    const linkAbsolute = join(sb.home, 'foreign-abs');
    const linkRelative = join(sb.home, 'foreign-rel');
    const linkMainDir = join(sb.home, 'foreign-dir');
    for (const dir of [linkAbsolute, linkRelative, linkMainDir]) mkdirSync(join(dir, 'src'), { recursive: true });
    symlinkSync(join(worktree, '.git'), join(linkAbsolute, '.git'));
    symlinkSync(join('..', 'wt', '.git'), join(linkRelative, '.git'));
    symlinkSync(join(sb.proj, '.git'), join(linkMainDir, '.git'));
    for (const dir of [linkAbsolute, linkRelative, linkMainDir]) {
      const file = join(dir, 'src', 'a.ts');
      writeFileSync(file, 'export const a = 1;\n');
      expect(runHook(sb, [], { ...edit(file), cwd: dir }).additionalContext).toBe('');
      expect(existsSync(join(dir, 'ran.txt'))).toBe(false);
    }
  });

  it('a worktree replaced by another repository before the Stop runs no test of the entry', () => {
    const sb = sandbox({ test: ['node', '-e', MARK] });
    const worktree = repoWithWorktree(sb);
    const file = join(worktree, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    rmSync(worktree, { recursive: true, force: true });
    mkdirSync(worktree, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: worktree }).status).toBe(0);
    const run = runHook(sb, ['stop'], stop);
    expect(run.decision).toBeUndefined();
    expect(run.json?.systemMessage).toBeUndefined();
    expect(existsSync(join(worktree, 'ran-wt.txt'))).toBe(false);
  });

  it('a test that lost its time to an earlier test of the same Stop waits for the next Stop once', () => {
    const sb = sandbox();
    const worktree = repoWithWorktree(sb);
    // The main repository's test passes after 300 ms; the worktree's test hangs, so each Stop cuts it or leaves it.
    const hang = "if (require('path').basename(process.cwd()) === 'wt') { setTimeout(() => {}, 600000); } else { setTimeout(() => {}, 300); }";
    userConfig(sb, JSON.stringify({ autoCheck: { repos: { [sb.proj]: { test: ['node', '-e', hang] } } } }));
    const mainFile = join(sb.proj, 'a.ts');
    const worktreeFile = join(worktree, 'a.ts');
    writeFileSync(mainFile, 'export const a = 1;\n');
    writeFileSync(worktreeFile, 'export const a = 1;\n');
    runHook(sb, [], edit(mainFile));
    runHook(sb, [], edit(worktreeFile));
    const budget = { OMC_AUTO_CHECK_STOP_BUDGET_MS: '2000' };
    const first = runHook(sb, ['stop'], stop, budget);
    expect(first.json?.systemMessage).toContain('were cut at the time budget');
    const second = runHook(sb, ['stop'], stop, budget);
    expect(second.json?.systemMessage).toContain('the test result is unknown');
    const third = runHook(sb, ['stop'], stop, budget);
    expect(third.json?.systemMessage).toBeUndefined();
  }, 30_000);

  it('with the default limits, a test cut by a small Stop budget ends unknown and leaves the pending list', () => {
    const sb = sandbox({ test: ['node', '-e', 'setTimeout(() => {}, 600000)'] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    const budget = { OMC_AUTO_CHECK_STOP_BUDGET_MS: '1000' };
    const first = runHook(sb, ['stop'], stop, budget);
    expect(first.decision).toBeUndefined();
    expect(first.json?.systemMessage).toContain('the test result is unknown');
    const second = runHook(sb, ['stop'], stop, budget);
    expect(second.json?.systemMessage).toBeUndefined();
  }, 30_000);

  it('a test that ignores SIGTERM is killed at its limit, so the Stop ends in time', () => {
    const sb = sandbox({ test: ['node', '-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 600000)"] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    const began = Date.now();
    const run = runHook(sb, ['stop'], stop, { OMC_AUTO_CHECK_STOP_BUDGET_MS: '1000' });
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(run.json?.systemMessage).toContain('the test result is unknown');
  }, 30_000);

  it('the Stop budget is kept between 1000 and 115000 ms; a missing or invalid value gives 115000', async () => {
    const { stopBudgetMs } = await import('../../scripts/lib/auto-check-config.mjs');
    expect(stopBudgetMs(undefined)).toBe(115_000);
    expect(stopBudgetMs('abc')).toBe(115_000);
    expect(stopBudgetMs('-1')).toBe(115_000);
    expect(stopBudgetMs('Infinity')).toBe(115_000);
    expect(stopBudgetMs('999999999')).toBe(115_000);
    expect(stopBudgetMs('1')).toBe(1_000);
    expect(stopBudgetMs('500')).toBe(1_000);
    expect(stopBudgetMs('2000')).toBe(2_000);
  });

  it('a budget below 1000 ms is raised to 1000 ms, so a first test that takes 300 ms still passes', () => {
    const sb = sandbox({ test: ['node', '-e', "setTimeout(() => require('fs').writeFileSync('ran.txt', 'x'), 300)"] });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    runHook(sb, [], edit(file));
    runHook(sb, ['stop'], stop, { OMC_AUTO_CHECK_STOP_BUDGET_MS: '1' });
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(true);
  });

  it('the note about settings at the top of autoCheck stops once the user config has an entry', () => {
    const sb = sandbox();
    userConfig(sb, JSON.stringify({ autoCheck: { lint: { '.ts': PASS_LINT }, repos: { [sb.proj]: { lint: { '.ts': PASS_LINT } } } } }));
    const other = tmp('ac-other-');
    const file = join(other, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const run = runHook(sb, [], { ...edit(file), cwd: other });
    expect(run.additionalContext).not.toContain('no longer read');
  });

  it('a session opened through a symbolic link runs the command of the repository its real path names', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', RAN] } });
    expect(spawnSync('git', ['init', '-q'], { cwd: sb.proj }).status).toBe(0);
    const link = join(sb.home, 'link');
    symlinkSync(sb.proj, link);
    writeFileSync(join(sb.proj, 'a.ts'), 'export const a = 1;\n');
    runHook(sb, [], { ...edit(join(link, 'a.ts')), cwd: link });
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(true);
  });

  it('a Stop with no autoCheck entry starts no git process', () => {
    const sb = sandbox('{"autoCheck":{"repos":{}}}');
    writeFileSync(join(sb.bin, 'git'), '#!/bin/sh\necho called >> "$HOME/git-called.txt"\nexit 1\n');
    chmodSync(join(sb.bin, 'git'), 0o755);
    const run = runHook(sb, ['stop'], stop);
    expect(run.status).toBe(0);
    expect(run.json).toEqual({ continue: true, suppressOutput: true });
    expect(existsSync(join(sb.home, 'git-called.txt'))).toBe(false);
  });

  it('settings at the top of autoCheck, outside repos, are not read and are noted once per session', () => {
    const sb = sandbox(JSON.stringify({ autoCheck: { lint: { '.ts': ['node', '-e', RAN] } } }));
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    expect(runHook(sb, [], edit(file)).additionalContext).toContain('no longer read');
    expect(runHook(sb, [], edit(file)).additionalContext).toBe('');
    expect(existsSync(join(sb.proj, 'ran.txt'))).toBe(false);
  });

  it('an entry alone switches the hook on: OMC_AUTO_CHECK is not needed', () => {
    const sb = sandbox({ lint: { '.ts': ['node', '-e', "console.log('E1');process.exit(1)"] } });
    const file = join(sb.proj, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    expect(runHook(sb, [], edit(file)).additionalContext).toContain('E1');
  });

  it('edits of documentation files do not run the test command; other files with the same names do', () => {
    const cases: Array<[string, boolean]> = [
      ['README.md', false], ['docs/guide.rst', false], ['LICENSE.txt', false], ['README.txt', false],
      ['pages/a.mdx', true], ['CMakeLists.txt', true], ['requirements.txt', true], ['requirements-dev.txt', true],
      ['tests/golden/out.txt', true], ['tests/readme.md', true],
    ];
    for (const [name, runs] of cases) {
      const sb = sandbox({ test: ['node', '-e', RAN] });
      const file = join(sb.proj, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'x\n');
      runHook(sb, [], edit(file));
      runHook(sb, ['stop'], stop);
      expect(existsSync(join(sb.proj, 'ran.txt')), name).toBe(runs);
    }
  });

  it('detect suggests the golangci-lint and rubocop presets from their config files', () => {
    for (const [file, preset] of [['.golangci.yml', 'golangci-lint'], ['.rubocop.yml', 'rubocop']]) {
      const repo = tmp('ac-detect-');
      writeFileSync(join(repo, file), '');
      const home = tmp('ac-home-');
      const out = spawnSync(process.execPath, [SCRIPT, 'detect'], { cwd: repo, env: { ...process.env, CLAUDE_CONFIG_DIR: join(home, '.claude') }, encoding: 'utf-8' });
      expect(JSON.parse(out.stdout)).toMatchObject({ preset });
    }
  });

  it('save keeps the other fields of the entry, a null answer removes its field, and an entry without fields is removed', () => {
    const repo = tmp('ac-save-');
    const configDir = join(tmp('ac-home-'), '.claude');
    mkdirSync(configDir, { recursive: true });
    const cfg = join(configDir, '.omc-config.json');
    const save = (answer: unknown) => spawnSync(process.execPath, [SCRIPT, 'save'], { cwd: repo, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, input: JSON.stringify(answer), encoding: 'utf-8' });
    const repos = () => JSON.parse(readFileSync(cfg, 'utf-8')).autoCheck.repos;
    writeFileSync(cfg, JSON.stringify({ autoCheck: { repos: { [repo]: { preset: 'eslint', maxFixRounds: 1, test: ['npm', 'test'] } } } }));
    expect(save({ preset: null }).status).toBe(0);
    expect(Object.values(repos())).toEqual([{ maxFixRounds: 1, test: ['npm', 'test'] }]);
    expect(save({ test: null }).status).toBe(0);
    expect(Object.values(repos())).toEqual([{ maxFixRounds: 1 }]);
    // maxFixRounds is not named by the answer, so the entry keeps it and stays.
    expect(save({ preset: null, test: null }).status).toBe(0);
    expect(Object.values(repos())).toEqual([{ maxFixRounds: 1 }]);
    // An entry left without fields is removed.
    const other = tmp('ac-save-');
    writeFileSync(cfg, JSON.stringify({ autoCheck: { repos: { [repo]: { maxFixRounds: 1 }, [other]: { preset: 'eslint' } } } }));
    const saveFrom = (cwd: string, answer: unknown) => spawnSync(process.execPath, [SCRIPT, 'save'], { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, input: JSON.stringify(answer), encoding: 'utf-8' });
    expect(saveFrom(other, { preset: null }).status).toBe(0);
    expect(Object.keys(repos())).toEqual([repo]);
  });
});
