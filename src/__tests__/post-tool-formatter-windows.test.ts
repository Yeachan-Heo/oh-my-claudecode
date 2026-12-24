import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The real PostToolUse handler, run from source as the hook is registered: no dist/ build is needed.
const HOOK_PATH = resolve(__dirname, '..', '..', 'scripts', 'post-tool-rules-injector.mjs');
// The bin script of a package that rewrites the file it is given last, as prettier --write does.
const REWRITE_BIN = "require('node:fs').writeFileSync(process.argv.at(-1), 'formatted\\n');\n";
// A bin script that fails with a message on stderr.
const FAILING_BIN = "process.stderr.write('boom\\n');\nprocess.exit(1);\n";
// The extensionless file npm writes beside the .cmd shim. Windows cannot start it, so the formatter must start the .cmd.
const NPM_SH_FILE = '#!/bin/sh\necho "the extensionless file was started" >&2\nexit 1\n';

interface HookOutput {
  continue: boolean;
  hookSpecificOutput?: { hookEventName: string; additionalContext: string };
}

let base: string;
let proj: string;
let home: string;
let configDir: string;
let binDir: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'post-tool-formatter-windows-'));
  home = join(base, 'home');
  configDir = join(base, 'claude-config');
  binDir = join(base, 'bin');
  for (const dir of [home, configDir, binDir]) mkdirSync(dir, { recursive: true });
  setUpProject(join(base, 'proj'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

// A git repository: the project config lives in the state root of its git root.
function setUpProject(dir: string): void {
  proj = dir;
  mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q', proj]);
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// The text of npm's .cmd shim for a package bin, as cmd-shim writes it: the bin script is named with %dp0% relative to the shim.
function npmCmdShim(target: string): string {
  return [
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
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`,
    '',
  ].join('\r\n');
}

// A package bin laid out as npm lays it out: the script under bin/ of packageDir, and the .cmd shim and the extensionless file in
// shimDir, the directory npm writes them to (node_modules/.bin in a project, the prefix for a global install).
function installPrettier(shimDir: string, packageDir: string, bin: string): void {
  const script = join(packageDir, 'bin', 'prettier.cjs');
  write(join(packageDir, 'package.json'), JSON.stringify({ name: 'prettier', bin: { prettier: './bin/prettier.cjs' } }));
  write(script, bin);
  write(join(shimDir, 'prettier.cmd'), npmCmdShim(relative(shimDir, script)));
  write(join(shimDir, 'prettier'), NPM_SH_FILE);
}

// The project declares prettier, so the built-in prettier formatter applies to its .ts files.
function declarePrettier(): void {
  write(join(proj, 'package.json'), JSON.stringify({ devDependencies: { prettier: '3.0.0' } }));
}

function writeUserConfig(formatterSetting: unknown): void {
  write(join(configDir, '.omc-config.json'), JSON.stringify({ formatter: formatterSetting }));
}

function editPayload(file: string) {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
    tool_response: { success: true },
    session_id: 'post-tool-formatter-windows-test',
    cwd: proj,
  };
}

// The hook runs with the environment this process inherits, so cmd.exe, PATHEXT and the profile are the real ones. Its PATH puts
// binDir first and keeps the key case this process reads PATH under.
function runHook(payload: unknown, env: Record<string, string> = {}): HookOutput {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) inherited[key] = value;
  }
  const pathKey = Object.keys(inherited).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const result = spawnSync(process.execPath, [HOOK_PATH], {
    cwd: proj,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...inherited,
      [pathKey]: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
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

function findFiles(dir: string, name: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findFiles(path, name);
    return entry.name === name ? [path] : [];
  });
}

describe.skipIf(process.platform !== 'win32')('post-tool-formatter on real Windows, through the real hook', () => {
  it('runs the package formatter of node_modules/.bin, starting its .cmd shim through node', () => {
    declarePrettier();
    installPrettier(join(proj, 'node_modules', '.bin'), join(proj, 'node_modules', 'prettier'), REWRITE_BIN);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('formatted\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by prettier');
  });

  it('starts a bare command found on PATH through the .cmd shim beside it, not the extensionless file', () => {
    writeUserConfig({ 'prettier-path': { command: ['prettier', '$FILE'], extensions: ['.ts'] } });
    installPrettier(binDir, join(binDir, 'node_modules', 'prettier'), REWRITE_BIN);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('formatted\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by prettier-path');
  });

  it('runs the package formatter from a project path that holds a space', () => {
    setUpProject(join(base, 'my project'));
    declarePrettier();
    installPrettier(join(proj, 'node_modules', '.bin'), join(proj, 'node_modules', 'prettier'), REWRITE_BIN);
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('formatted\n');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by prettier');
  });

  it('reports a package bin that exits non-zero, with its error text in formatter.log, and leaves the file alone', () => {
    declarePrettier();
    installPrettier(join(proj, 'node_modules', '.bin'), join(proj, 'node_modules', 'prettier'), FAILING_BIN);
    write(join(proj, 'a.ts'), 'const  x=1');

    expect(runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' })).toEqual({ continue: true });
    expect(readFileSync(join(proj, 'a.ts'), 'utf8')).toBe('const  x=1');
    const logs = findFiles(base, 'formatter.log');
    expect(logs).toHaveLength(1);
    expect(JSON.parse(readFileSync(logs[0]!, 'utf8').trimEnd()).error).toBe('prettier: exit 1: boom');
  });

  it('starts a .cmd file with no node script through cmd.exe, and the file it writes is the result', () => {
    writeUserConfig({ cmdtool: { command: ['cmdtool', '$FILE'], extensions: ['.ts'] } });
    write(join(binDir, 'cmdtool.cmd'), '@echo off\r\necho formatted>"%~1"\r\n');
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8').trim()).toBe('formatted');
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by cmdtool');
  });

  it('runs a formatter with the PATH its entry sets, as the only PATH key the child reads', () => {
    const entryDir = join(base, 'entry bin');
    mkdirSync(entryDir);
    write(join(proj, 'path-probe.cjs'), "require('node:fs').writeFileSync(process.argv.at(-1), process.env.PATH + '\\n');\n");
    writeUserConfig({
      pathprobe: { command: [process.execPath, 'path-probe.cjs', '$FILE'], extensions: ['.ts'], environment: { PATH: entryDir } },
    });
    write(join(proj, 'a.ts'), 'const  x=1');

    const out = runHook(editPayload('a.ts'), { OMC_FORMATTER: '1' });

    expect(readFileSync(join(proj, 'a.ts'), 'utf8').trimEnd()).toBe(entryDir);
    expect(out.hookSpecificOutput?.additionalContext).toContain('formatted by pathprobe');
  });
});
