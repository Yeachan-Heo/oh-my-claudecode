import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

interface FormatResult {
  changed: boolean;
  formatter: string | null;
  errors: string[];
}
interface FormatterModule {
  formatAfterEdit(input: { filePath: string; cwd: string; config: unknown }): FormatResult;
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

function editPayload(file: string, toolName = 'Edit') {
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
      OMC_AUTO_CHECK: '',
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

  it('leaves formatting to the auto-check when OMC_AUTO_CHECK=1 and formats directly through the module', () => {
    writeUserConfig({ stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } });
    write(join(proj, 'stub-fmt.mjs'), STUB_FORMATTER);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1', OMC_AUTO_CHECK: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');

    const direct = formatter.formatAfterEdit({ filePath: 'a.ts', cwd: proj, config: { stub: { command: [process.execPath, 'stub-fmt.mjs', '$FILE'], extensions: ['.ts'] } } });
    expect(direct).toEqual({ changed: true, formatter: 'stub', errors: [] });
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
