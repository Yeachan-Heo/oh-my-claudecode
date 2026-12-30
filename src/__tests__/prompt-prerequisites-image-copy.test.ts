import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { downscaledSourceStateName, encodePng } from '../../scripts/lib/png-resize.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_FILE = 'prompt-prerequisites-state.json';
const SESSION = 'prereq-image-copy-session';
const ENABLED = { promptPrerequisites: { enabled: true } };
const DOWNSCALE = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_CODE_MANAGED_SETTINGS_PATH: '', OMC_PROVIDER_MANAGED_SETTINGS_FILE: '' };
const { orgPolicyPresent } = createRequire(import.meta.url)('../../scripts/provider/lib/settings.cjs');
const copyOff = orgPolicyPresent(join(tmpdir(), 'omc-prereq-image-no-config'), {
  ...process.env,
  CLAUDE_CODE_MANAGED_SETTINGS_PATH: '',
  OMC_PROVIDER_MANAGED_SETTINGS_FILE: '',
});

interface Sandbox {
  base: string;
  project: string;
  home: string;
}

interface HookOutput {
  continue?: boolean;
  hookSpecificOutput?: {
    additionalContext?: string;
    updatedInput?: { file_path?: string };
  };
}

interface PromptState {
  required_file_paths: string[];
  completed_file_paths: string[];
}

const sandboxes: string[] = [];

afterAll(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

function sandbox(): Sandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'prompt-prereq-image-')));
  sandboxes.push(base);
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'pipe' });
  writeFileSync(join(project, 'src', 'notes.md'), '# Notes\n');
  writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify(ENABLED));
  return { base, project, home };
}

function hookEnv(sb: Sandbox, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_TEAM_WORKER: '',
    OMC_HOOK_DISPATCHER: '',
    OMC_HOOK_CUTOVER: '',
    OMC_HOOK_ROLLBACK: '',
    OMC_HOOK_DISPATCHER_ROLLBACK: '',
    CLAUDE_PLUGIN_ROOT: '',
    OMC_STATE_DIR: '',
    HOME: sb.home,
    USERPROFILE: sb.home,
    XDG_CONFIG_HOME: join(sb.home, '.config'),
    CLAUDE_CONFIG_DIR: join(sb.home, '.claude'),
    ...extra,
  };
}

function runScript(script: string, input: Record<string, unknown>, sb: Sandbox, extra: Record<string, string> = {}): HookOutput {
  const raw = execFileSync(process.execPath, [join(root, 'scripts', script)], {
    cwd: sb.project,
    input: JSON.stringify({ cwd: sb.project, ...input }),
    encoding: 'utf-8',
    env: hookEnv(sb, extra),
    timeout: 30000,
  }).trim();
  return raw ? (JSON.parse(raw) as HookOutput) : {};
}

function submit(sb: Sandbox, text: string): void {
  runScript('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: text }, sb);
}

function preTool(sb: Sandbox, toolName: string, toolInput: Record<string, unknown>, extra: Record<string, string> = {}, toolUseId = 'toolu_1'): HookOutput {
  return runScript(
    'pre-tool-enforcer.mjs',
    { hook_event_name: 'PreToolUse', session_id: SESSION, tool_use_id: toolUseId, tool_name: toolName, tool_input: toolInput },
    sb,
    extra,
  );
}

function postTool(sb: Sandbox, toolName: string, toolInput: Record<string, unknown>, extra: Record<string, string> = {}, toolUseId = 'toolu_1'): HookOutput {
  return runScript(
    'post-tool-verifier.mjs',
    { hook_event_name: 'PostToolUse', session_id: SESSION, tool_use_id: toolUseId, tool_name: toolName, tool_input: toolInput, tool_response: 'ok' },
    sb,
    extra,
  );
}

function entriesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...entriesUnder(path)] : [path];
  });
}

function stateOf(sb: Sandbox): string | undefined {
  const suffix = `${sep}sessions${sep}${SESSION}${sep}${STATE_FILE}`;
  return entriesUnder(sb.project).find((path) => path.endsWith(suffix));
}

function stateJson(path: string): PromptState {
  return JSON.parse(readFileSync(path, 'utf8')) as PromptState;
}

function completedNames(path: string): string[] {
  return stateJson(path).completed_file_paths.map((file) => basename(file));
}

function picture(value: number): Buffer {
  return encodePng({ width: 1200, height: 800, data: new Uint8Array(1200 * 800 * 4).fill(value) });
}

function copyOf(out: HookOutput): string {
  return String(out.hookSpecificOutput?.updatedInput?.file_path);
}

describe('OMC_IMAGE_DOWNSCALE copies and prompt prerequisites', () => {
  it.skipIf(copyOff)('counts each of two required PNGs with identical contents as read', () => {
    const sb = sandbox();
    const bytes = picture(180);
    writeFileSync(join(sb.project, 'src', 'first.png'), bytes);
    writeFileSync(join(sb.project, 'src', 'second.png'), bytes);
    submit(sb, 'ralph fix src/first.png, ok?\n\n## CONTEXT\nRead `src/first.png`, `src/second.png` and `src/notes.md` before editing.\n');

    const firstCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE));
    expect(firstCopy).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);
    postTool(sb, 'Read', { file_path: firstCopy }, DOWNSCALE);
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png']);

    const secondCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/second.png' }, DOWNSCALE));
    expect(secondCopy).toBe(firstCopy);
    postTool(sb, 'Read', { file_path: secondCopy }, DOWNSCALE);
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png', 'second.png']);

    postTool(sb, 'Read', { file_path: 'src/notes.md' });
    expect(stateOf(sb)).toBeUndefined();
  });

  it.skipIf(copyOff)('counts both of two identical required PNGs that are read in parallel', () => {
    const sb = sandbox();
    writeFileSync(join(sb.project, 'src', 'first.png'), picture(180));
    writeFileSync(join(sb.project, 'src', 'second.png'), picture(180));
    submit(sb, 'ralph fix src/first.png, ok?\n\n## CONTEXT\nRead `src/first.png`, `src/second.png` and `src/notes.md` before editing.\n');

    const firstCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE, 'toolu_a'));
    const secondCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/second.png' }, DOWNSCALE, 'toolu_b'));
    expect(secondCopy).toBe(firstCopy);
    const records = () => readdirSync(join(dirname(dirname(firstCopy)), 'sessions', SESSION)).filter((name) => name.startsWith('image-source-'));
    expect(records()).toHaveLength(2);
    postTool(sb, 'Read', { file_path: firstCopy }, DOWNSCALE, 'toolu_a');
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png']);
    postTool(sb, 'Read', { file_path: secondCopy }, DOWNSCALE, 'toolu_b');
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png', 'second.png']);
    expect(records()).toEqual([]);
  });

  it.skipIf(copyOff)('keeps the records of two parallel Reads of different pictures apart when the calls carry no id', () => {
    const sb = sandbox();
    writeFileSync(join(sb.project, 'src', 'first.png'), picture(180));
    writeFileSync(join(sb.project, 'src', 'second.png'), picture(90));
    submit(sb, 'ralph fix src/first.png, ok?\n\n## CONTEXT\nRead `src/first.png`, `src/second.png` and `src/notes.md` before editing.\n');

    // An empty id is a payload without one: both Reads are picked before either is read back.
    const firstCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE, ''));
    const secondCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/second.png' }, DOWNSCALE, ''));
    expect(secondCopy).not.toBe(firstCopy);
    postTool(sb, 'Read', { file_path: firstCopy }, DOWNSCALE, '');
    postTool(sb, 'Read', { file_path: secondCopy }, DOWNSCALE, '');
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png', 'second.png']);
  });

  it.skipIf(copyOff)('leaves the Read on the original when its source cannot be recorded', () => {
    const sb = sandbox();
    writeFileSync(join(sb.project, 'src', 'first.png'), picture(180));
    submit(sb, 'ralph fix src/first.png, ok?\n\n## CONTEXT\nRead `src/first.png` and `src/notes.md` before editing.\n');
    // A directory at the record path makes the write fail.
    mkdirSync(join(dirname(stateOf(sb) as string), `${downscaledSourceStateName('toolu_1')}-state.json`));

    const output = preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE);
    expect(output.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('OMC IMAGE DOWNSCALE');
    postTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE);
    expect(completedNames(stateOf(sb) as string)).toEqual(['first.png']);
  });

  it.skipIf(copyOff || process.platform === 'win32')('does not open a recorded source that became a FIFO after the Read was rewritten', () => {
    const sb = sandbox();
    const source = join(sb.project, 'src', 'first.png');
    writeFileSync(source, picture(180));
    submit(sb, 'ralph fix src/first.png, ok?\n\n## CONTEXT\nRead `src/first.png` and `src/notes.md` before editing.\n');

    const copy = copyOf(preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE));
    expect(existsSync(copy)).toBe(true);
    rmSync(source);
    execFileSync('mkfifo', [source]);
    // Opening a FIFO without a writer blocks, so a hook that opens it runs into the timeout of runScript.
    postTool(sb, 'Read', { file_path: copy }, DOWNSCALE);
    expect(completedNames(stateOf(sb) as string)).toEqual([]);
    expect(entriesUnder(dirname(dirname(copy))).filter((path) => basename(path).startsWith('image-source-'))).toEqual([]);
  }, 60_000);

  it.skipIf(copyOff)('keeps no source record in a session without prerequisites', () => {
    const sb = sandbox();
    writeFileSync(join(sb.project, 'src', 'first.png'), picture(180));

    const copy = copyOf(preTool(sb, 'Read', { file_path: 'src/first.png' }, DOWNSCALE));
    const records = () => entriesUnder(dirname(dirname(copy))).filter((path) => basename(path).startsWith('image-source-'));
    expect(records()).toEqual([]);
    postTool(sb, 'Read', { file_path: copy }, DOWNSCALE);
    expect(records()).toEqual([]);
  });

  it.skipIf(copyOff)('does not read an oversized required PNG before the image copy being read', () => {
    const sb = sandbox();
    const oversized = join(sb.project, 'src', 'oversized.png');
    writeFileSync(oversized, picture(180));
    truncateSync(oversized, 64 * 1024 * 1024 + 1);
    writeFileSync(join(sb.project, 'src', 'wide.png'), picture(180));
    submit(sb, 'ralph fix src/wide.png, ok?\n\n## CONTEXT\nRead `src/oversized.png`, `src/wide.png` and `src/notes.md` before editing.\n');
    expect(stateJson(stateOf(sb) as string).required_file_paths).toContain(oversized);

    const copyPath = copyOf(preTool(sb, 'Read', { file_path: 'src/wide.png' }, DOWNSCALE));
    expect(copyPath).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);

    const preload = join(sb.base, 'log-reads.cjs');
    const log = join(sb.base, 'reads.log');
    writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const original = fs.readFileSync;',
      'fs.readFileSync = function (path, ...args) {',
      '  try { fs.appendFileSync(process.env.OMC_TEST_READ_LOG, `${String(path)}\\n`); } catch {}',
      '  return original.call(this, path, ...args);',
      '};',
      '',
    ].join('\n'));
    postTool(sb, 'Read', { file_path: copyPath }, {
      ...DOWNSCALE,
      NODE_OPTIONS: `--require="${preload.replace(/\\/g, '/')}"`,
      OMC_TEST_READ_LOG: log,
    });

    const reads = existsSync(log) ? readFileSync(log, 'utf8').split('\n') : [];
    expect(reads.some((line) => line.includes('wide.png'))).toBe(true);
    expect(reads.some((line) => line.includes('oversized.png'))).toBe(false);
    expect(completedNames(stateOf(sb) as string)).toEqual(['wide.png']);
  });
});
