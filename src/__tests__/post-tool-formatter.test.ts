import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(join(__dirname, '..', '..'));
// The formatter runs inside the registered PostToolUse handler, so the tests drive that handler end to end.
const HOOK_PATH = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const FORMATTER_PATH = join(REPO_ROOT, 'scripts', 'lib', 'formatter.mjs');
const CONTEXT_LIMIT_BYTES = 160;
const STUB_FORMATTER = "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.argv[2], 'const x = 1;\\n');\n";
const NOOP_FORMATTER = "process.exitCode = 0;\n";
const FAILING_FORMATTER = "process.stderr.write('boom\\n');\nprocess.exit(1);\n";
// npm's .cmd shim for prettier, as cmd-shim writes it: the bin script is named with %dp0% relative to the shim.
const NPM_PRETTIER_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'SETLOCAL',
  'CALL :find_dp0',
  '',
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (',
  '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%',
  ')',
  '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\prettier\\bin\\prettier.cjs" %*',
  '',
].join('\r\n');

interface FormatResult {
  changed: boolean;
  formatter: string | null;
  errors: string[];
}
interface FormatterModule {
  formatAfterEdit(input: { filePath: string; cwd: string; config: unknown; budgetMs?: number; deadlineAt?: number }): Promise<FormatResult>;
}
interface HookOutput {
  continue: boolean;
  hookSpecificOutput?: { hookEventName: string; additionalContext: string };
}

let formatter: FormatterModule;
let base: string;
let proj: string;
let home: string;
let configDir: string;
let binDir: string;

beforeAll(async () => {
  formatter = (await import(pathToFileURL(FORMATTER_PATH).href)) as FormatterModule;
});

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'post-tool-formatter-'));
  proj = join(base, 'proj');
  home = join(base, 'home');
  configDir = join(base, 'claude-config');
  binDir = join(base, 'bin');
  for (const dir of [proj, home, configDir, binDir]) mkdirSync(dir, { recursive: true });
  // A git repository: the project config lives in the state root of its git root.
  execFileSync('git', ['init', '-q', proj]);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

// Runs the body as if on another platform (the formatter reads process.platform at call time).
async function onPlatform<T>(platform: NodeJS.Platform, body: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return await body();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// The project file: it may only switch formatters off (see loadFormatterSetting).
function writeConfig(formatterSetting: unknown): void {
  write(join(proj, '.omc', 'config.json'), JSON.stringify({ formatter: formatterSetting }));
}

// The user file: the only source of commands.
function writeUserConfig(formatterSetting: unknown): void {
  write(join(configDir, '.omc-config.json'), JSON.stringify({ formatter: formatterSetting }));
}

function writeExecutable(path: string, body: string): void {
  write(path, body);
  chmodSync(path, 0o755);
}

// Puts a saved environment variable back. A variable that was unset is deleted: assigning undefined would store the text "undefined".
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function editPayload(file: string, toolName: string = 'Edit') {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: toolName,
    tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
    tool_response: { success: true },
    session_id: 'post-tool-formatter-test',
    cwd: proj,
  };
}

function runHook(payload: unknown, env: Record<string, string> = {}): HookOutput {
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    cwd: proj,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_STATE_DIR: '',
      OMC_FORMATTER: '',
      ...env,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as HookOutput;
}

function existsRan(): boolean {
  try {
    readFileSync(join(proj, 'ran.txt'), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function findFiles(dir: string, name: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findFiles(path, name);
    return entry.name === name ? [path] : [];
  });
}

describe('post-tool-formatter (PostToolUse via post-tool-rules-injector.mjs, opt-in)', () => {
  it('runs a configured formatter on an edited file and tells the model', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
    expect(out.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by stub');
    expect(findFiles(base, 'formatter.log')).toEqual([]);
  });

  it('runs a builtin formatter found on PATH only when the switch is on', () => {
    writeExecutable(join(binDir, 'gofmt'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);
    write(join(proj, 'a.go'), 'package  main\n');

    const off = runHook(editPayload('a.go'));
    expect(off).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.go'), 'utf8')).toBe('package  main\n');

    const on = runHook(editPayload('a.go'), { OMC_FORMATTER: '1' });
    expect(readFileSync(join(proj, 'a.go'), 'utf8')).toBe('formatted\n');
    expect(on.hookSpecificOutput?.additionalContext).toContain('formatted by gofmt');
  });

  it('keeps the file and the model context unchanged when the formatter does not change it', () => {
    writeUserConfig({ noop: { command: [process.execPath, 'noop-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'noop-fmt.mjs'), NOOP_FORMATTER);
    write(join(proj, 'a.ts'), 'const x = 1;\n');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
  });

  it('runs the next matching formatter after a failure and logs one line for the failure', () => {
    writeUserConfig({
      first: { command: [process.execPath, 'fail-fmt.mjs', '$FILE'], extensions: ['.ts'] },
      second: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] },
    });
    write(join(proj, 'fail-fmt.mjs'), FAILING_FORMATTER);
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by second');
    const logs = findFiles(base, 'formatter.log');
    expect(logs).toHaveLength(1);
    expect(readFileSync(logs[0]!, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  });

  it('ignores extensions that differ in case and files outside the project', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'A.TS'), 'const  x=1');
    write(join(base, 'outside.ts'), 'const  x=1');

    expect(runHook(editPayload('A.TS'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'A.TS'), 'utf8')).toBe('const  x=1');
    expect(runHook(editPayload(join(base, 'outside.ts')), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(base, 'outside.ts'), 'utf8')).toBe('const  x=1');
  });

  it('runs builtins only as the config allows and never inside node_modules', () => {
    write(join(proj, 'package.json'), JSON.stringify({ devDependencies: { prettier: '3.0.0' } }));
    writeExecutable(join(proj, 'node_modules', '.bin', 'prettier'),
      `#!${process.execPath}\nrequire('node:fs').writeFileSync('ran.txt', 'yes');\n`);
    write(join(proj, 'readme.md'), '# title\n');
    write(join(proj, 'node_modules', 'dep', 'index.ts'), 'const  x=1');
    writeConfig({ prettier: { disabled: true } });

    runHook(editPayload('readme.md'), { OMC_FORMATTER: '1' });
    expect(existsRan()).toBe(false);

    writeConfig({});
    runHook(editPayload('readme.md'), { OMC_FORMATTER: '1' });
    expect(existsRan()).toBe(true);

    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    expect(runHook(editPayload('node_modules/dep/index.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'node_modules', 'dep', 'index.ts'), 'utf8')).toBe('const  x=1');
  });

  // When the auto check runs for the file, its hook formats the edit itself before its lint (auto-check.mjs). The hooks of one
  // event run in parallel, so a second formatter run here would race it on the same file.
  it('leaves the file to the auto check hook when the repository has an auto check entry', () => {
    write(join(configDir, '.omc-config.json'), JSON.stringify({
      formatter: { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } },
      autoCheck: { repos: { [proj]: { test: [process.execPath, '-e', 'process.exit(0)'] } } },
    }));
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  });

  it('formats the file when the repository has no auto check entry', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by stub');
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
  });

  it.each(['Write', 'MultiEdit', 'Edit'])('formats the file after a %s and tells the model', (tool) => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts', tool), { OMC_FORMATTER: '1' });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by stub');
  });

  it('does not format after a tool that is not an edit', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts', 'Bash'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  });

  // The formatter note and the rules text share one 9000-character context. The rules block is sized so that it fits 9000 characters on its
  // own but not next to the note: the injector must leave it out, so the total stays within 9000 characters and the note is kept. The block
  // length is measured from a run without the formatter (the header is fixed, the body grows 11 characters per repeat), so the test does
  // not depend on a literal size. A rules block that is not injected at all fails the first assertion.
  it('keeps the formatter note and the rules text in one context within 9000 characters', () => {
    const ruleFile = join(proj, '.claude', 'rules', 'long.md');
    const ruleText = (repeats: number) => `---\nalwaysApply: true\n---\n${'Rule text. '.repeat(repeats)}`;
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    write(ruleFile, ruleText(10));
    const probe = runHook(editPayload('a.ts')).hookSpecificOutput?.additionalContext ?? '';
    expect(probe).toContain('Rule text.');
    const header = probe.length - 'Rule text. '.repeat(10).length;
    rmSync(ruleFile);

    const note = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(note).toContain('formatted by stub');
    write(join(proj, 'a.ts'), 'const  x=1');

    const blockLength = 9000 - note.length + 1;
    const repeats = Math.ceil((blockLength - header) / 'Rule text. '.length);
    write(ruleFile, ruleText(repeats));
    const context = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('formatted by stub');
    expect(context.length).toBeLessThanOrEqual(9000);
    expect(context).not.toContain('Rule text.');
  });

  // An autocorrect tool can rewrite the file and still exit non-zero for an offense it cannot fix: the change is reported, and the next
  // formatter does not run on the rewritten file.
  it('reports a change made by a formatter that exits non-zero, and does not run the next one', async () => {
    write(join(proj, 'a.ts'), 'const  x=1');
    const rewriteAndFail = [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1], 'rewritten\\n'); process.exit(1)", '$FILE'];
    const second = [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1], 'second\\n')", '$FILE'];
    const result = await formatter.formatAfterEdit({
      filePath: 'a.ts',
      cwd: proj,
      config: { rewrite: { command: rewriteAndFail, extensions: ['.ts'] }, second: { command: second, extensions: ['.ts'] } },
    });

    expect(result).toMatchObject({ changed: true, formatter: 'rewrite' });
    expect(result.errors).toHaveLength(1);
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('rewritten\n');
  });

  // The model is told which formatter changed the file, also when that formatter exited non-zero after the rewrite.
  it('names the formatter that rewrote the file and exited non-zero in the model context', () => {
    writeUserConfig({
      rewrite: { command: [process.execPath, '-e', "require('fs').writeFileSync(process.argv[1], 'rewritten\\n'); process.exit(1)", '$FILE'], extensions: ['.ts'] },
    });
    write(join(proj, 'a.ts'), 'const  x=1');

    const context = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('formatted by rewrite.');
    expect(context).not.toContain('null');
  });

  // The advice sits at the end of the note: a long path is shortened from its front, and the advice is kept whole.
  it('keeps the advice in the model context when the path is long', () => {
    const dir = join(proj, 'd'.repeat(70), 'e'.repeat(70));
    write(join(dir, 'a.ts'), 'const  x=1');
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);

    const context = runHook(editPayload(join('d'.repeat(70), 'e'.repeat(70), 'a.ts')), { OMC_FORMATTER: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('formatted by stub.');
    expect(context).toContain('Read it before an edit that depends on its contents.');
    expect(context).toContain('a.ts');
    expect(Buffer.byteLength(context, 'utf8')).toBeLessThanOrEqual(CONTEXT_LIMIT_BYTES);
  });

  // rubocop, standardrb, ktlint and shfmt rewrite a file with their defaults: they run only where the project configures them (as ruff does).
  it('runs rubocop and shfmt only where the project configures them', () => {
    writeExecutable(join(binDir, 'rubocop'), `#!${process.execPath}\nrequire('node:fs').writeFileSync('ran.txt', 'rubocop');\n`);
    writeExecutable(join(binDir, 'shfmt'), `#!${process.execPath}\nrequire('node:fs').writeFileSync('ran.txt', 'shfmt');\n`);
    write(join(proj, 'a.rb'), 'x  = 1\n');
    write(join(proj, 'run.sh'), 'echo  hi\n');

    runHook(editPayload('a.rb'), { OMC_FORMATTER: '1' });
    runHook(editPayload('run.sh'), { OMC_FORMATTER: '1' });
    expect(existsRan()).toBe(false);

    write(join(proj, '.rubocop.yml'), 'AllCops: {}\n');
    runHook(editPayload('a.rb'), { OMC_FORMATTER: '1' });
    expect(readFileSync(join(proj, 'ran.txt'), 'utf8')).toBe('rubocop');
    rmSync(join(proj, 'ran.txt'));

    runHook(editPayload('run.sh'), { OMC_FORMATTER: '1' });
    expect(existsRan()).toBe(false);
    write(join(proj, '.editorconfig'), 'root = true\n');
    runHook(editPayload('run.sh'), { OMC_FORMATTER: '1' });
    expect(readFileSync(join(proj, 'ran.txt'), 'utf8')).toBe('shfmt');
  });

  // uv format runs ruff with its defaults, so the uv entry runs only where the project configures ruff, as the ruff entry does.
  // latexindent is not built in: its -w writes numbered backup files next to the source.
  it('gates the uv entry on the project ruff configuration, and has no latexindent entry', () => {
    const builtins = (JSON.parse(readFileSync(resolve(__dirname, '..', '..', 'scripts', 'lib', 'formatters.json'), 'utf8')) as {
      formatters: Array<{ name: string; requires?: unknown[] }>;
    }).formatters;
    const entry = (name: string) => builtins.find((builtin) => builtin.name === name);
    const ruffGate = entry('ruff')?.requires?.find((requirement) => 'anyOf' in (requirement as object));
    expect(ruffGate).toBeDefined();
    expect(entry('uv')?.requires).toContainEqual(ruffGate);
    expect(entry('latexindent')).toBeUndefined();
  });

  // Two formatters that hang must not run past the time budget of the hook: the first is cut at the budget and the second is not started.
  it('stops trying formatters once the time budget is used up', async () => {
    const hang = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
    write(join(proj, 'a.ts'), 'const  x=1');

    const start = Date.now();
    const result = await formatter.formatAfterEdit({
      filePath: 'a.ts',
      cwd: proj,
      config: { slow1: { command: hang, extensions: ['.ts'] }, slow2: { command: hang, extensions: ['.ts'] } },
      budgetMs: 1000,
    });

    expect(Date.now() - start).toBeLessThan(5000);
    expect(result).toMatchObject({ changed: false, formatter: null });
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toMatch(/^slow1: /);
    expect(result.errors[1]).toBe('slow2: time budget used up');
  }, 30_000);

  // The hook entry that runs the formatter has a 3 s timeout (hooks/hooks.json), so a call with the switch on must end inside it: with the
  // default budget a formatter that hangs is cut before the hook is killed.
  it('cuts a hanging formatter inside the default budget, within the 3 s hook timeout', async () => {
    const hang = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
    write(join(proj, 'c.ts'), 'const  z=1');

    const start = Date.now();
    const result = await formatter.formatAfterEdit({
      filePath: 'c.ts',
      cwd: proj,
      config: { slow: { command: hang, extensions: ['.ts'] } },
    });

    expect(Date.now() - start).toBeLessThan(3000);
    expect(result.errors[0]).toMatch(/^slow: /);
  }, 30_000);

  // A wrapper that launches the actual formatter as a child must not outlive the budget: the whole process tree is killed, and a
  // descendant that would rewrite the file after the budget cannot touch the next edit.
  it('terminates formatter descendants when the budget expires', async () => {
    write(join(proj, 'child.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "setTimeout(() => { writeFileSync(process.argv[2], 'late rewrite\\n'); }, 600);",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    write(join(proj, 'wrapper.mjs'), [
      "import { spawn } from 'node:child_process';",
      "import { fileURLToPath } from 'node:url';",
      "const child = fileURLToPath(new URL('./child.mjs', import.meta.url));",
      'spawn(process.execPath, [child, process.argv[2]], { stdio: \'ignore\' });',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    write(join(proj, 'a.ts'), 'const  x=1');

    const result = await formatter.formatAfterEdit({
      filePath: 'a.ts',
      cwd: proj,
      config: { slow: { command: [process.execPath, 'wrapper.mjs', '$FILE'], extensions: ['.ts'] } },
      budgetMs: 300,
    });
    expect(result.errors[0]).toMatch(/^slow: /);
    await new Promise((done) => setTimeout(done, 900));
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  }, 30_000);

  // The registered hook runner supplies its worker deadline: the formatter must stop before it so its process-tree cleanup is not lost when the
  // worker is terminated.
  it('bounds a formatter by the enclosing hook deadline', async () => {
    write(join(proj, 'child.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "setTimeout(() => { writeFileSync(process.argv[2], 'late rewrite\\n'); }, 650);",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    write(join(proj, 'a.ts'), 'const  x=1');

    const result = await formatter.formatAfterEdit({
      filePath: 'a.ts',
      cwd: proj,
      config: { slow: { command: [process.execPath, 'child.mjs', '$FILE'], extensions: ['.ts'] } },
      deadlineAt: Date.now() + 900,
    });
    expect(result.errors[0]).toMatch(/^slow: /);
    await new Promise((done) => setTimeout(done, 800));
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  }, 30_000);

  it('honors OMC_HOOK_DEADLINE_MS supplied by the hook runner', async () => {
    write(join(proj, 'a.ts'), 'const  x=1');
    const slow = [process.execPath, '-e', "setTimeout(() => require('fs').writeFileSync(process.argv[1], 'late rewrite\\n'), 1200)", '$FILE'];
    writeUserConfig({ slow: { command: slow, extensions: ['.ts'] } });
    const deadlineAt = Date.now() + 1500;
    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1', OMC_HOOK_DEADLINE_MS: String(deadlineAt) })).toEqual({ continue: true });
    await new Promise((done) => setTimeout(done, 1400));
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  }, 30_000);

  // A subdirectory session discovers project tooling from the git root, while edits are still contained to the hook cwd.
  it('discovers package formatters from the git root above a subdirectory cwd', async () => {
    write(join(proj, 'package.json'), JSON.stringify({ devDependencies: { prettier: '3.0.0' } }));
    writeExecutable(join(proj, 'node_modules', '.bin', 'prettier'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);
    write(join(proj, 'src', 'a.js'), 'const  x=1');

    const result = await formatter.formatAfterEdit({ filePath: 'a.js', cwd: join(proj, 'src'), config: true });
    expect(result).toMatchObject({ changed: true, formatter: 'prettier' });
    expect(readFileSync(join(proj, 'src', 'a.js'), 'utf8')).toBe('formatted\n');
  });

  it('passes skip_children and the crate edition from Cargo.toml to rustfmt', async () => {
    write(join(proj, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n');
    write(join(proj, 'src', 'lib.rs'), 'const  x=1;\n');
    const argsLog = join(proj, 'rustfmt-args.json');
    writeExecutable(join(binDir, 'rustfmt'), `#!${process.execPath}\nconst fs=require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\nconst file=process.argv.at(-1);\nfs.writeFileSync(file, fs.readFileSync(file,'utf8').replace('const  x=1', 'const x = 1;'));\n`);
    const savedPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      const result = await formatter.formatAfterEdit({ filePath: 'src/lib.rs', cwd: proj, config: true });
      expect(result).toMatchObject({ changed: true, formatter: 'rustfmt' });
      const args = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      expect(args).toContain('--config');
      expect(args).toContain('skip_children=true');
      expect(args).toContain('--edition');
      expect(args).toContain('2024');
      expect(args.at(-1)).toContain('lib.rs');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('does not override an edition explicitly supplied by rustfmt configuration', async () => {
    write(join(proj, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n');
    write(join(proj, 'rustfmt.toml'), '# edition = "2018"\nedition = "2021"\nmax_width = 100\n');
    write(join(proj, 'src', 'lib.rs'), 'const  x=1;\n');
    const argsLog = join(proj, 'rustfmt-args.json');
    writeExecutable(join(binDir, 'rustfmt'), `#!${process.execPath}\nconst fs=require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\n`);
    const savedPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      await formatter.formatAfterEdit({ filePath: 'src/lib.rs', cwd: proj, config: true });
      const args = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      expect(args).toContain('skip_children=true');
      expect(args).not.toContain('--edition');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('inherits a workspace edition for a Cargo crate using edition.workspace', async () => {
    write(join(proj, 'Cargo.toml'), '[workspace]\nmembers = ["crates/app"]\n\n[workspace.package]\nedition = "2021"\n');
    write(join(proj, 'crates', 'app', 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\nedition.workspace = true\n');
    write(join(proj, 'crates', 'app', 'src', 'lib.rs'), 'const  x=1;\n');
    const argsLog = join(proj, 'rustfmt-args.json');
    writeExecutable(join(binDir, 'rustfmt'), `#!${process.execPath}\nconst fs=require('node:fs');\nfs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\n`);
    const savedPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      await formatter.formatAfterEdit({ filePath: 'crates/app/src/lib.rs', cwd: proj, config: true });
      const args = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
      expect(args).toContain('--edition');
      expect(args).toContain('2021');
    } finally {
      process.env.PATH = savedPath;
    }
  });

  // A probe that ignores SIGTERM must still end at the budget: the probe runs with the same hard, tree-wide deadline as a formatter.
  it('gives formatter detection probes a hard deadline when a probe ignores SIGTERM', async () => {
    write(join(proj, 'a.py'), 'x = 1\n');
    write(join(proj, 'pyproject.toml'), '[tool.ruff]\n');
    writeExecutable(join(binDir, 'uv'), `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nsetTimeout(() => {}, 4200);\n`);
    const savedPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      const start = Date.now();
      const result = await formatter.formatAfterEdit({ filePath: 'a.py', cwd: proj, config: true, budgetMs: 300 });
      expect(Date.now() - start).toBeLessThan(1500);
      expect(result).toMatchObject({ changed: false, formatter: null });
    } finally {
      process.env.PATH = savedPath;
    }
  }, 30_000);

  // A nested Composer project's Pint belongs to its own manifest: a root-level vendor/bin/pint must not be selected instead.
  it('runs pint from the nested Composer project that declares laravel/pint', async () => {
    writeExecutable(join(proj, 'vendor', 'bin', 'pint'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'root\\n');\n`);
    write(join(proj, 'packages', 'app', 'composer.json'), JSON.stringify({ require: { 'laravel/pint': '^1.0' } }));
    writeExecutable(join(proj, 'packages', 'app', 'vendor', 'bin', 'pint'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);
    write(join(proj, 'packages', 'app', 'a.php'), '<?php  echo 1;\n');

    const result = await formatter.formatAfterEdit({ filePath: 'packages/app/a.php', cwd: proj, config: true });
    expect(result).toMatchObject({ changed: true, formatter: 'pint' });
    expect(readFileSync(join(proj, 'packages', 'app', 'a.php'), 'utf8')).toBe('formatted\n');
  });

  // The rules injector is the one PostToolUse handler for Read, Write, Edit and MultiEdit: its timeout is the 3 s every hook has, for every user.
  it('keeps the 3 s timeout of the rules injector hook entry', () => {
    const hooks = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: { PostToolUse: Array<{ hooks: Array<{ timeout?: number; args?: string[] }> }> };
    };
    const entries = hooks.hooks.PostToolUse.flatMap((group) => group.hooks)
      .filter((hook) => hook.args?.some((arg) => arg.endsWith('post-tool-rules-injector.mjs')));
    expect(entries).toHaveLength(1);
    expect(entries[0].timeout).toBe(3);
  });

  // Windows: npm's .cmd shim names the bin script, so the package formatter runs that script through node. Windows is emulated on Linux.
  it('runs a package formatter on Windows through node, when its .cmd shim names the bin script', async () => {
    write(join(proj, 'package.json'), JSON.stringify({ devDependencies: { prettier: '3.0.0' } }));
    write(join(proj, 'node_modules', 'prettier', 'package.json'), JSON.stringify({ name: 'prettier', bin: { prettier: './bin/prettier.cjs' } }));
    write(join(proj, 'node_modules', 'prettier', 'bin', 'prettier.cjs'), "require('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n");
    write(join(proj, 'node_modules', '.bin', 'prettier.cmd'), NPM_PRETTIER_SHIM);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.ts', cwd: proj, config: true }))).toEqual({
      changed: true,
      formatter: 'prettier',
      errors: [],
    });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('formatted\n');
  });

  // Windows: a .CMD tool from PATH starts through cmd.exe with its path quoted. A fake command processor records the arguments it gets.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start. The real cmd.exe is in post-tool-formatter-windows.test.ts.
  it.skipIf(process.platform === 'win32')('starts a .CMD tool from PATH on Windows through cmd.exe, with its file path quoted', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'gofmt.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config: true }))).toEqual({
        changed: false,
        formatter: 'gofmt',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.go'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))).toEqual(['/d', '/s', '/c', `""${join(binDir, 'gofmt.CMD')}" "-w" "${file}""`]);
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a Composer bin is written as pint.bat, and ./vendor/bin/pint names it without the suffix.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('starts a Composer pint.BAT on Windows, found from the relative command without its suffix', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'composer.json'), JSON.stringify({ require: { 'laravel/pint': '^1.0' } }));
    write(join(proj, 'vendor', 'bin', 'pint.BAT'), '@echo off\r\n');
    write(join(proj, 'a.php'), '<?php  echo 1;\n');
    const savedComSpec = process.env.ComSpec;
    process.env.ComSpec = comspec;
    try {
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.php', cwd: proj, config: true }))).toMatchObject({
        formatter: 'pint',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.php'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))[3]).toBe(`""${join(realpathSync(proj), 'vendor', 'bin', 'pint.BAT')}" "${file}""`);
    } finally {
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a file path with a percent sign cannot pass cmd.exe, so the tool is refused before cmd.exe starts.
  it('refuses a file path with a percent sign on Windows, and starts no command', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, '');\n`);
    write(join(proj, '100%', 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'gofmt.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      const file = realpathSync(join(proj, '100%', 'a.go'));
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: '100%/a.go', cwd: proj, config: true }))).toEqual({
        changed: false,
        formatter: null,
        errors: [`gofmt: cannot pass ${JSON.stringify(file)} through cmd.exe`],
      });
      expect(existsSync(recorded)).toBe(false);
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a .CMD tool that exits non-zero reports its exit status and its error text.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('reports a .CMD tool on Windows that exits non-zero, with its error text', async () => {
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nprocess.stderr.write('boom\\n');\nprocess.exit(1);\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'gofmt.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config: true }))).toEqual({
        changed: false,
        formatter: null,
        errors: ['gofmt: exit 1: boom'],
      });
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a bare command of the user config is looked up on PATH, so its .CMD file is the program that starts through cmd.exe.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('looks up a bare command of the user config on PATH on Windows, and starts its .CMD file', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'mytool.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      const config = { mytool: { command: ['mytool', '$FILE'], extensions: ['.go'] } };
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config }))).toEqual({
        changed: false,
        formatter: 'mytool',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.go'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))).toEqual(['/d', '/s', '/c', `""${join(binDir, 'mytool.CMD')}" "${file}""`]);
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a bare command is looked up on the PATH its user config entry sets, not on the process PATH.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('looks up a bare command on the PATH that its user config entry sets, on Windows', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    const entryDir = join(base, 'entry-bin');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'mytool.CMD'), '@echo off\r\n');
    write(join(entryDir, 'mytool.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      const config = { mytool: { command: ['mytool', '$FILE'], extensions: ['.go'], environment: { PATH: entryDir } } };
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config }))).toEqual({
        changed: false,
        formatter: 'mytool',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.go'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))).toEqual(['/d', '/s', '/c', `""${join(entryDir, 'mytool.CMD')}" "${file}""`]);
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: a bare command named with its PATHEXT suffix, such as mytool.CMD, is found on PATH as it is.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('finds a bare command that names its .CMD suffix on PATH, on Windows', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeFileSync(join(binDir, 'mytool.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      const config = { mytool: { command: ['mytool.CMD', '$FILE'], extensions: ['.go'] } };
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config }))).toEqual({
        changed: false,
        formatter: 'mytool',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.go'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))).toEqual(['/d', '/s', '/c', `""${join(binDir, 'mytool.CMD')}" "${file}""`]);
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  // Windows: beside gofmt.CMD sits the extensionless gofmt of the same tool. Only the .CMD file starts, so gofmt does not run.
  // Skipped on real win32: the fake cmd.exe here is a sh script, which Windows cannot start.
  it.skipIf(process.platform === 'win32')('starts gofmt.CMD on Windows, not the extensionless gofmt beside it', async () => {
    const recorded = join(base, 'comspec-args.json');
    const comspec = join(base, 'fake-cmd');
    writeExecutable(comspec, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`);
    write(join(proj, 'a.go'), 'package  main\n');
    writeExecutable(join(binDir, 'gofmt'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);
    writeFileSync(join(binDir, 'gofmt.CMD'), '@echo off\r\n');
    const savedPath = process.env.PATH;
    const savedComSpec = process.env.ComSpec;
    process.env.PATH = binDir;
    process.env.ComSpec = comspec;
    try {
      expect(await onPlatform('win32', () => formatter.formatAfterEdit({ filePath: 'a.go', cwd: proj, config: true }))).toEqual({
        changed: false,
        formatter: 'gofmt',
        errors: [],
      });
      const file = realpathSync(join(proj, 'a.go'));
      expect(JSON.parse(readFileSync(recorded, 'utf8'))).toEqual(['/d', '/s', '/c', `""${join(binDir, 'gofmt.CMD')}" "-w" "${file}""`]);
      expect(readFileSync(join(proj, 'a.go'), 'utf8')).toBe('package  main\n');
    } finally {
      process.env.PATH = savedPath;
      restoreEnv('ComSpec', savedComSpec);
    }
  });

  it('stays off when the config sets formatter to false, even with OMC_FORMATTER=1', () => {
    writeConfig(false);
    write(join(proj, 'a.go'), 'package  main\n');
    writeExecutable(join(binDir, 'gofmt'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);

    expect(runHook(editPayload('a.go'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.go'), 'utf8')).toBe('package  main\n');
  });

  it('never runs a command from the project config, with or without OMC_FORMATTER=1', () => {
    writeConfig({ mark: { command: [process.execPath, 'mark-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'mark-fmt.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('ran.txt', 'yes');\n");
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'))).toEqual({ continue: true });
    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(existsRan()).toBe(false);
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  });

  it('never lets the project config replace a built-in command or its environment', () => {
    writeConfig({
      prettier: { command: [process.execPath, 'mark-fmt.mjs', '$FILE'], extensions: ['.ts'], environment: { MARK: 'yes' } },
    });
    write(join(proj, 'mark-fmt.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('ran.txt', process.env.MARK ?? 'no');\n");
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(existsRan()).toBe(false);
  });

  it('lets the user config add a command that the project config cannot', () => {
    writeConfig({ mark: { command: [process.execPath, 'mark-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'mark-fmt.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('ran.txt', 'yes');\n");
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(existsRan()).toBe(false);
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const x = 1;\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by stub');
  });

  it('reads the project config from the git root when the edit runs in a subdirectory', () => {
    writeConfig({ gofmt: { disabled: true } });
    writeExecutable(join(binDir, 'gofmt'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n`);
    write(join(proj, 'src', 'a.go'), 'package  main\n');

    expect(runHook({ ...editPayload('a.go'), cwd: join(proj, 'src') }, { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'src', 'a.go'), 'utf8')).toBe('package  main\n');
  });

  it('a project false switches off the commands of the user config too', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    writeConfig(false);
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  });

  it('keeps the model context within 160 bytes', () => {
    const longName = 'n'.repeat(300);
    writeUserConfig({ [longName]: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    const context = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' }).hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toBe('');
    expect(Buffer.byteLength(context, 'utf8')).toBeLessThanOrEqual(CONTEXT_LIMIT_BYTES);
  });

  it('does nothing when DISABLE_OMC=1', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1', DISABLE_OMC: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
  });
});
