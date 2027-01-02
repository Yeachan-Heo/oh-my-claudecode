import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stateClearTool, stateWriteTool } from '../tools/state-tools.js';
import { activatePromptPrerequisiteState, buildPromptPrerequisiteDenyReason, readPromptPrerequisiteState } from '../hooks/prompt-prerequisites/index.js';
import { clearWorktreeCache } from '../lib/worktree-paths.js';
import { readModeState, withStateFileMutationLock, writeModeState } from '../lib/mode-state-io.js';
import { encodePng } from '../../scripts/lib/png-resize.mjs';

// The real hook scripts run over stdin, with the built package beside them. Every sandbox is a git repository with its own HOME, so no
// config or state of the machine is read or written. Each assertion that a state is gone comes after a check that it was there.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_FILE = 'prompt-prerequisites-state.json';
const SESSION = 'prereq-session';
const RALPH_PROMPT = 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';
// Activation needs the explicit form ("use ultragoal ...", "$ultragoal ..."); a bare leading word does not start the mode.
const ULTRAGOAL_PROMPT = 'use ultragoal to fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';
const EDIT = { file_path: 'src/notes.md', old_string: 'Notes', new_string: 'Notes!' };
const ENABLED = { promptPrerequisites: { enabled: true } };
const AUTOPILOT_PROMPT = 'autopilot fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';
const OFF = { OMC_HOOK_DISPATCHER: 'off' };
// The hook makes no PNG copy where an organization policy source exists (see png-resize.test.ts). The copy tests are skipped there, judged with the
// environment the hook child gets (DOWNSCALE clears the two policy path variables).
const { orgPolicyPresent } = createRequire(import.meta.url)('../../scripts/provider/lib/settings.cjs');
const copyOff = orgPolicyPresent(join(tmpdir(), 'omc-prereq-no-config'), { ...process.env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: '', OMC_PROVIDER_MANAGED_SETTINGS_FILE: '' });

interface Sandbox {
  base: string;
  project: string;
  home: string;
}

interface HookOutput {
  continue?: boolean;
  decision?: string;
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
    updatedInput?: { file_path?: string };
  };
}

interface PromptState {
  required_file_paths: string[];
  completed_file_paths: string[];
  refusals?: number;
}

const sandboxes: string[] = [];

afterAll(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

// The sandbox path is resolved to its real path first: on macOS the temporary directory is a link, and git reports the real path.
function sandbox(config?: unknown, userConfig?: unknown): Sandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'prompt-prereq-')));
  sandboxes.push(base);
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'pipe' });
  writeFileSync(join(project, 'src', 'notes.md'), '# Notes\n');
  if (config !== undefined) writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify(config));
  if (userConfig !== undefined) {
    mkdirSync(join(home, '.config', 'claude-omc'), { recursive: true });
    writeFileSync(join(home, '.config', 'claude-omc', 'config.jsonc'), JSON.stringify(userConfig));
  }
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
    // Empty, so the state of the project sits in its own .omc, as the state tools expect.
    OMC_STATE_DIR: '',
    HOME: sb.home,
    USERPROFILE: sb.home,
    XDG_CONFIG_HOME: join(sb.home, '.config'),
    CLAUDE_CONFIG_DIR: join(sb.home, '.claude'),
    ...extra,
  };
}

function runScript(script: string, input: Record<string, unknown>, sb: Sandbox, extra: Record<string, string> = {}, cwd = sb.project): HookOutput {
  const raw = execFileSync(process.execPath, [join(root, 'scripts', script)], {
    cwd,
    input: JSON.stringify({ cwd, ...input }),
    encoding: 'utf-8',
    env: hookEnv(sb, extra),
    timeout: 30000,
  }).trim();
  return raw ? (JSON.parse(raw) as HookOutput) : {};
}

function runScriptAsync(script: string, input: Record<string, unknown>, sb: Sandbox, extra: Record<string, string> = {}): Promise<HookOutput> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      process.execPath,
      [join(root, 'scripts', script)],
      { cwd: sb.project, env: hookEnv(sb, extra), timeout: 30000, encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolvePromise(stdout.trim() ? (JSON.parse(stdout.trim()) as HookOutput) : {});
      },
    );
    child.stdin?.end(JSON.stringify({ cwd: sb.project, ...input }));
  });
}

function submit(sb: Sandbox, text = RALPH_PROMPT, sessionId = SESSION, extra: Record<string, string> = {}, cwd = sb.project): HookOutput {
  return runScript('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: text }, sb, extra, cwd);
}

function preTool(
  sb: Sandbox,
  toolName: string,
  toolInput: Record<string, unknown>,
  extra: Record<string, string> = {},
  sessionId = SESSION,
  cwd = sb.project,
): HookOutput {
  return runScript(
    'pre-tool-enforcer.mjs',
    { hook_event_name: 'PreToolUse', session_id: sessionId, tool_name: toolName, tool_input: toolInput },
    sb,
    extra,
    cwd,
  );
}

// A PostToolUse call: the tool ran and succeeded (PostToolUse does not fire for a refused or failed call).
function postTool(
  sb: Sandbox,
  toolName: string,
  toolInput: Record<string, unknown>,
  extra: Record<string, string> = {},
  sessionId = SESSION,
  cwd = sb.project,
): HookOutput {
  return runScript(
    'post-tool-verifier.mjs',
    { hook_event_name: 'PostToolUse', session_id: sessionId, tool_name: toolName, tool_input: toolInput, tool_response: 'ok' },
    sb,
    extra,
    cwd,
  );
}

function denied(out: HookOutput): boolean {
  return out.hookSpecificOutput?.permissionDecision === 'deny';
}

function advised(out: HookOutput): string {
  return out.hookSpecificOutput?.additionalContext ?? '';
}

// Every entry under dir, directories included, without following symbolic links.
function entriesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...entriesUnder(path)] : [path];
  });
}

// The prompt state of a session, wherever the project's state root keeps it.
function stateOf(sb: Sandbox, sessionId = SESSION): string | undefined {
  return stateFileNamed(sb, STATE_FILE, sessionId);
}

// A state file of the session under the project's state root, by its name (for the run states the requirements belong to).
function stateFileNamed(sb: Sandbox, fileName: string, sessionId = SESSION): string | undefined {
  const suffix = `${sep}sessions${sep}${sessionId}${sep}${fileName}`;
  return entriesUnder(sb.project).find((path) => path.endsWith(suffix));
}

// The named workflow needs Linux with flock, as the hook itself requires (isWorkflowRuntimeSupported).
function flockAvailable(): boolean {
  try {
    execFileSync('flock', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const NAMED_WORKFLOW_RUNTIME = process.platform === 'linux' && flockAvailable();

function stateJson(path: string): PromptState {
  return JSON.parse(readFileSync(path, 'utf8')) as PromptState;
}

describe('prompt prerequisites on the plugin hooks', () => {
  it('writes no state and no advice without the key', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox();
    submit(sb);
    expect(entriesUnder(sb.project).filter((path) => path.includes('prompt-prerequisites'))).toEqual([]);
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
    expect(advised(out)).not.toContain('PROMPT PREREQUISITES');
  });

  it('advises before a blocking tool by default, names the way out, and does not refuse', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT);
    expect(denied(out)).toBe(false);
    expect(advised(out)).toContain('Advice only');
    expect(advised(out)).toContain('src/notes.md');
    expect(advised(out)).toContain('state_clear');
  });

  it.each([
    ['OMC_HOOK_DISPATCHER', 'off'],
    ['OMC_HOOK_ROLLBACK', 'PreToolUse'],
  ])('refuses a blocking tool when %s=%s', (name, value) => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT, { [name]: value });
    expect(denied(out)).toBe(true);
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('Blocking Edit');
  });

  it('refuses three times, names the way out, and then only advises', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const out = preTool(sb, 'Edit', EDIT, OFF);
      expect(denied(out)).toBe(true);
      expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('state_clear');
      expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('cancel');
    }
    const fourth = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(fourth)).toBe(false);
    expect(advised(fourth)).toContain('Advice only');
    expect(stateOf(sb)).toBeDefined();
  });

  // The hook cannot tell whether the session has the required tool, so a refusal names the way out. A call of the tool releases the gate.
  it('names the way out of a refusal for a required tool, and a call of that tool releases the gate', () => {
    const sb = sandbox(ENABLED);
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## MEMORY\nCall notepad_read before editing.\n');
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(true);
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('notepad_read');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('state_clear');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('cancel');
    postTool(sb, 'mcp__omx_notepad__notepad_read', {});
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
  });

  it('lets the edit through after the required file is read, and removes the state once all is read', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    preTool(sb, 'Read', { file_path: 'src/notes.md' });
    postTool(sb, 'Read', { file_path: 'src/notes.md' });
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('does not count a Read that only reached PreToolUse', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    preTool(sb, 'Read', { file_path: 'src/notes.md' });
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(true);
    expect(stateJson(stateOf(sb) as string).completed_file_paths).toEqual([]);
  });

  // read-budget (warn-then-deny): the first full Read of an over-budget file warns and runs, the next one is refused. The refused Read is never
  // followed by PostToolUse, so it does not count the file as read.
  it('does not count a Read that read-budget refuses', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    const budget = { OMC_READ_BUDGET_MAX_BYTES: '4' };
    expect(denied(preTool(sb, 'Read', { file_path: 'src/notes.md' }, budget))).toBe(false);
    const refused = preTool(sb, 'Read', { file_path: 'src/notes.md' }, budget);
    expect(denied(refused)).toBe(true);
    expect(refused.hookSpecificOutput?.permissionDecisionReason).toContain('src/notes.md');
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(true);
    expect(stateJson(stateOf(sb) as string).completed_file_paths).toEqual([]);
  });

  it('counts a Read that read-budget let through, once PostToolUse sees it succeed', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    const budget = { OMC_READ_BUDGET_MAX_BYTES: '4' };
    const first = preTool(sb, 'Read', { file_path: 'src/notes.md' }, budget);
    expect(denied(first)).toBe(false);
    expect(stateJson(stateOf(sb) as string).completed_file_paths).toEqual([]);
    postTool(sb, 'Read', { file_path: 'src/notes.md' }, budget);
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  // OMC_READ_SKELETON redirects a full Read to the skeleton of the file, a file named by a hash. PostToolUse gets that path. The skeleton's
  // first line names the file it shows, so the read counts for that file and for no other.
  describe('a Read that OMC_READ_SKELETON redirected', () => {
    const SKELETON = { OMC_READ_SKELETON: '1', OMC_READ_BUDGET_MAX_BYTES: '64' };
    const PROMPT = 'ralph fix src/big.ts, ok?\n\n## CONTEXT\nRead `src/big.ts` and `src/notes.md` before editing.\n';
    const bigSource = (): string => ['one', 'two'].map((name) => [
      `export function ${name}(a: number): number {`,
      ...Array.from({ length: 8 }, (_, i) => `  const v${i + 1} = a * ${i + 1} + ${name.length};`),
      '  return a;',
      '}',
      '',
    ].join('\n')).join('\n');
    const completedNames = (path: string): string[] => stateJson(path).completed_file_paths.map((file) => basename(file));

    it('counts the file the skeleton shows', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'big.ts'), bigSource());
      submit(sb, PROMPT);
      const first = preTool(sb, 'Read', { file_path: 'src/big.ts' }, SKELETON);
      const skeletonPath = String(first.hookSpecificOutput?.updatedInput?.file_path);
      expect(skeletonPath).toMatch(/[\\/]skeleton[\\/][0-9a-f]{12}\.ts$/);
      expect(completedNames(stateOf(sb) as string)).toEqual([]);
      postTool(sb, 'Read', { file_path: skeletonPath }, SKELETON);
      expect(completedNames(stateOf(sb) as string)).toEqual(['big.ts']);
      postTool(sb, 'Read', { file_path: 'src/notes.md' });
      expect(stateOf(sb)).toBeUndefined();
    });

    it('does not count the skeleton of a file that is not required', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'big.ts'), bigSource());
      writeFileSync(join(sb.project, 'src', 'other.ts'), bigSource());
      submit(sb, PROMPT);
      const first = preTool(sb, 'Read', { file_path: 'src/other.ts' }, SKELETON);
      const skeletonPath = String(first.hookSpecificOutput?.updatedInput?.file_path);
      expect(skeletonPath).toMatch(/[\\/]skeleton[\\/][0-9a-f]{12}\.ts$/);
      postTool(sb, 'Read', { file_path: skeletonPath }, SKELETON);
      expect(stateJson(stateOf(sb) as string).completed_file_paths).toEqual([]);
    });

    it('leaves the required file open when the skeleton file is missing before PostToolUse', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'big.ts'), bigSource());
      submit(sb, PROMPT);
      const first = preTool(sb, 'Read', { file_path: 'src/big.ts' }, SKELETON);
      const skeletonPath = String(first.hookSpecificOutput?.updatedInput?.file_path);
      expect(skeletonPath).toMatch(/[\\/]skeleton[\\/][0-9a-f]{12}\.ts$/);
      const before = stateJson(stateOf(sb) as string);
      rmSync(skeletonPath);
      const out = postTool(sb, 'Read', { file_path: skeletonPath }, SKELETON);
      expect(out.continue).not.toBe(false);
      expect(stateJson(stateOf(sb) as string)).toEqual(before);
    });

    it('records the read under the skeleton path when the skeleton file is gone', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'big.ts'), bigSource());
      submit(sb, PROMPT);
      const first = preTool(sb, 'Read', { file_path: 'src/big.ts' }, SKELETON);
      const skeletonPath = String(first.hookSpecificOutput?.updatedInput?.file_path);
      const statePath = stateOf(sb) as string;
      const state = stateJson(statePath);
      writeFileSync(statePath, JSON.stringify({ ...state, required_file_paths: [...state.required_file_paths, skeletonPath] }));
      expect(existsSync(skeletonPath)).toBe(true);
      rmSync(skeletonPath);
      postTool(sb, 'Read', { file_path: skeletonPath }, SKELETON);
      expect(stateJson(statePath).completed_file_paths).toEqual([skeletonPath]);
    });

    it('leaves the required file open when the skeleton header is invalid', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'big.ts'), bigSource());
      submit(sb, PROMPT);
      const first = preTool(sb, 'Read', { file_path: 'src/big.ts' }, SKELETON);
      const skeletonPath = String(first.hookSpecificOutput?.updatedInput?.file_path);
      expect(skeletonPath).toMatch(/[\\/]skeleton[\\/][0-9a-f]{12}\.ts$/);
      writeFileSync(skeletonPath, '// skeleton of src/big.ts\nexport function one(): void {}\n');
      const before = stateJson(stateOf(sb) as string);
      const out = postTool(sb, 'Read', { file_path: skeletonPath }, SKELETON);
      expect(out.continue).not.toBe(false);
      expect(stateJson(stateOf(sb) as string)).toEqual(before);
    });
  });

  it('saves no requirement on a binary file that Read does not open, and keeps the images Read shows and PDFs', () => {
    const sb = sandbox(ENABLED);
    writeFileSync(join(sb.project, 'src', 'app.db'), Buffer.from([0x53, 0x51, 0x4c, 0x00]));
    writeFileSync(join(sb.project, 'src', 'scan.bmp'), Buffer.from([0x42, 0x4d, 0x00, 0x00]));
    writeFileSync(join(sb.project, 'src', 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(sb.project, 'src', 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(sb.project, 'src', 'guide.pdf'), '%PDF-1.4\n');
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/notes.md`, `src/app.db`, `src/scan.bmp`, `src/shot.png`, `src/photo.jpg` and `src/guide.pdf` before editing.\n');
    const required = stateJson(stateOf(sb) as string).required_file_paths.map((path) => basename(path)).sort();
    expect(required).toEqual(['guide.pdf', 'notes.md', 'photo.jpg', 'shot.png']);
  });

  // A file whose extension is not on the binary-extension list is judged by its first 8 KB: a NUL byte there makes it binary, so no
  // requirement is saved for it. A NUL byte after those 8 KB does not.
  it('saves no requirement on a file with a NUL byte in its first 8 KB, and keeps a text file or one whose NUL comes later', () => {
    const sb = sandbox(ENABLED);
    writeFileSync(join(sb.project, 'src', 'blob.raw'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    writeFileSync(join(sb.project, 'src', 'plain.txt'), 'just text\n');
    writeFileSync(join(sb.project, 'src', 'late-nul.txt'), Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0x00])]));
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/notes.md`, `src/blob.raw`, `src/plain.txt` and `src/late-nul.txt` before editing.\n');
    const required = stateJson(stateOf(sb) as string).required_file_paths.map((path) => basename(path)).sort();
    expect(required).toEqual(['late-nul.txt', 'notes.md', 'plain.txt']);
  });

  // UTF-16 text with a byte order mark is text, though its ASCII characters carry NUL bytes. Without the mark the same bytes are binary.
  it('saves the requirement on UTF-16 text with a byte order mark and no requirement on UTF-16 without one', () => {
    const sb = sandbox(ENABLED);
    writeFileSync(join(sb.project, 'src', 'wide.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('notes\n', 'utf16le')]));
    writeFileSync(join(sb.project, 'src', 'big.txt'), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('notes\n', 'utf16le').swap16()]));
    writeFileSync(join(sb.project, 'src', 'nobom.txt'), Buffer.from('notes\n', 'utf16le'));
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/notes.md`, `src/wide.txt`, `src/big.txt` and `src/nobom.txt` before editing.\n');
    const required = stateJson(stateOf(sb) as string).required_file_paths.map((path) => basename(path)).sort();
    expect(required).toEqual(['big.txt', 'notes.md', 'wide.txt']);
  });

  // OMC_IMAGE_DOWNSCALE: a full Read of a large PNG runs on its copy in <state>/images, named by a hash of the bytes it was made from. PostToolUse
  // gets the copy's path. The copy counts for the PNG it was made from, and for no other picture.
  describe('a Read that OMC_IMAGE_DOWNSCALE copied', () => {
    const DOWNSCALE = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_CODE_MANAGED_SETTINGS_PATH: '', OMC_PROVIDER_MANAGED_SETTINGS_FILE: '' };
    const PROMPT = 'ralph fix src/wide.png, ok?\n\n## CONTEXT\nRead `src/wide.png` and `src/notes.md` before editing.\n';
    const completedNames = (path: string): string[] => stateJson(path).completed_file_paths.map((file) => basename(file));
    const picture = (value: number): Buffer => encodePng({ width: 1200, height: 800, data: new Uint8Array(1200 * 800 * 4).fill(value) });
    const copyOf = (out: HookOutput): string => String(out.hookSpecificOutput?.updatedInput?.file_path);

    it.skipIf(copyOff)('counts the required PNG read as its copy', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'wide.png'), picture(180));
      submit(sb, PROMPT);
      const copyPath = copyOf(preTool(sb, 'Read', { file_path: 'src/wide.png' }, DOWNSCALE));
      expect(copyPath).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);
      expect(completedNames(stateOf(sb) as string)).toEqual([]);
      postTool(sb, 'Read', { file_path: copyPath }, DOWNSCALE);
      expect(completedNames(stateOf(sb) as string)).toEqual(['wide.png']);
      postTool(sb, 'Read', { file_path: 'src/notes.md' });
      expect(stateOf(sb)).toBeUndefined();
    });

    it.skipIf(copyOff)('does not count the copy of another picture', () => {
      const sb = sandbox(ENABLED);
      writeFileSync(join(sb.project, 'src', 'wide.png'), picture(180));
      writeFileSync(join(sb.project, 'src', 'other.png'), picture(90));
      submit(sb, PROMPT);
      const otherCopy = copyOf(preTool(sb, 'Read', { file_path: 'src/other.png' }, DOWNSCALE));
      expect(otherCopy).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);
      postTool(sb, 'Read', { file_path: otherCopy }, DOWNSCALE);
      expect(completedNames(stateOf(sb) as string)).toEqual([]);
    });

    it.skipIf(copyOff)('does not count the copy of a picture that changed after it was read', () => {
      const sb = sandbox(ENABLED);
      const source = join(sb.project, 'src', 'wide.png');
      writeFileSync(source, picture(180));
      submit(sb, PROMPT);
      const copyPath = copyOf(preTool(sb, 'Read', { file_path: 'src/wide.png' }, DOWNSCALE));
      writeFileSync(source, picture(90));
      postTool(sb, 'Read', { file_path: copyPath }, DOWNSCALE);
      expect(completedNames(stateOf(sb) as string)).toEqual([]);
    });
  });

  it('does not hold the run on a required file that does not exist', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/missing.md` before editing.\n');
    expect(stateOf(sb)).toBeUndefined();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
  });

  it('drops a required file that disappears after the prompt, and removes the state when nothing is left', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    rmSync(join(sb.project, 'src', 'notes.md'));
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('never blocks on a state file it cannot read', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    writeFileSync(path as string, '{not json');
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
  });

  it('does not cover another session', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF, 'another-session'))).toBe(false);
    expect(stateOf(sb)).toBeDefined();
  });

  it('lets the call through when the built package cannot be loaded', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT, { ...OFF, CLAUDE_PLUGIN_ROOT: join(sb.home, 'no-such-plugin') });
    expect(denied(out)).toBe(false);
  });

  it('uses the built package of CLAUDE_PLUGIN_ROOT from a subdirectory of the repository', () => {
    const sb = sandbox(ENABLED);
    const sub = join(sb.project, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    submit(sb, RALPH_PROMPT, SESSION, {}, sub);
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT, { ...OFF, CLAUDE_PLUGIN_ROOT: root }, SESSION, sub);
    expect(denied(out)).toBe(true);
  });

  // A required path is looked up from the session directory first. Here the file exists only at the project root, so the root copy is saved.
  it('falls back to the project root for a required path the session directory does not have', () => {
    const sb = sandbox(ENABLED);
    const sub = join(sb.project, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    submit(sb, RALPH_PROMPT, SESSION, {}, sub);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    expect(stateJson(path as string).required_file_paths).toEqual([join(sb.project, 'src', 'notes.md')]);
  });

  // The same relative path exists in the session directory too: that copy is the one saved, not the root copy.
  it('prefers the copy in the session directory when the path exists there', () => {
    const sb = sandbox(ENABLED);
    const sub = join(sb.project, 'src', 'deep');
    mkdirSync(join(sub, 'src'), { recursive: true });
    writeFileSync(join(sub, 'src', 'notes.md'), 'deep\n');
    submit(sb, RALPH_PROMPT, SESSION, {}, sub);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    expect(stateJson(path as string).required_file_paths).toEqual([join(sub, 'src', 'notes.md')]);
  });

  it('joins sectionNames field by field across the user and project files', () => {
    const sb = sandbox(
      { promptPrerequisites: { sectionNames: { memory: ['NOTES'] } } },
      { promptPrerequisites: { enabled: true, sectionNames: { skills: ['LEGACY SKILLS'] } } },
    );
    writeFileSync(join(sb.project, 'src', 'other.md'), '# Other\n');
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## LEGACY SKILLS\nRead `src/notes.md`.\n\n## NOTES\nRead `src/other.md`.\n');
    const path = stateOf(sb);
    expect(path).toBeDefined();
    expect(stateJson(path as string).required_file_paths).toHaveLength(2);
  });

  it('keeps the progress of two parallel reads', async () => {
    const sb = sandbox(ENABLED);
    writeFileSync(join(sb.project, 'src', 'a.md'), 'a\n');
    writeFileSync(join(sb.project, 'src', 'b.md'), 'b\n');
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/a.md`, `src/b.md` and `src/notes.md` before editing.\n');
    expect(stateOf(sb)).toBeDefined();
    await Promise.all([
      runScriptAsync('post-tool-verifier.mjs', { hook_event_name: 'PostToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: 'src/a.md' }, tool_response: 'ok' }, sb),
      runScriptAsync('post-tool-verifier.mjs', { hook_event_name: 'PostToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: 'src/b.md' }, tool_response: 'ok' }, sb),
    ]);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    expect(stateJson(path as string).completed_file_paths).toHaveLength(2);
  });

  // Another process holds the state lock: the hook gives the call up without refusing it, and writes nothing to the state.
  it('does not refuse while another process holds the state lock, and writes nothing', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    const path = stateOf(sb) as string;
    expect(path).toBeDefined();
    const locked = withStateFileMutationLock(path, () => denied(preTool(sb, 'Edit', EDIT, OFF)));
    expect(locked.acquired).toBe(true);
    expect(locked.value).toBe(false);
    expect(stateJson(path).refusals ?? 0).toBe(0);
  });

  // Two reads that finish while another process holds the state lock record nothing, and the saved state stays as it was. Once the lock is
  // free, the next read is recorded.
  it('records no read while another process holds the state lock, and records the next read once it is free', () => {
    const sb = sandbox(ENABLED);
    writeFileSync(join(sb.project, 'src', 'a.md'), 'a\n');
    writeFileSync(join(sb.project, 'src', 'b.md'), 'b\n');
    submit(sb, 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/a.md`, `src/b.md` and `src/notes.md` before editing.\n');
    const path = stateOf(sb) as string;
    expect(path).toBeDefined();
    const before = readFileSync(path, 'utf8');
    const held = withStateFileMutationLock(path, () => {
      postTool(sb, 'Read', { file_path: 'src/a.md' });
      postTool(sb, 'Read', { file_path: 'src/b.md' });
    });
    expect(held.acquired).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(stateJson(path).completed_file_paths).toEqual([]);
    postTool(sb, 'Read', { file_path: 'src/a.md' });
    expect(stateJson(path).completed_file_paths).toEqual([join(sb.project, 'src', 'a.md')]);
  });

  it('starts no prerequisites when the gate that does not implement removes ralph', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox(ENABLED);
    submit(sb, "ralph fix src/notes.md, don't implement, ok?\n\n## CONTEXT\nRead `src/notes.md` before editing.\n");
    expect(stateOf(sb)).toBeUndefined();
  });

  // "fix it" is a ralph invocation (fix is a command verb) with no path, symbol or other well-specified signal, so the ralplan gate redirects
  // it. The control is the same sections with a path in the task: the gate lets it through and the run starts.
  it('starts no prerequisites when the ralplan gate redirects an underspecified ralph', () => {
    const control = sandbox(ENABLED);
    const controlOut = submit(control);
    expect(stateFileNamed(control, 'ralph-state.json')).toBeDefined();
    expect(stateOf(control)).toBeDefined();
    expect(controlOut.hookSpecificOutput?.additionalContext ?? '').not.toContain('RALPLAN GATE');

    const sb = sandbox(ENABLED);
    const out = submit(sb, 'ralph fix it\n\n## MEMORY\nsupermemory search\n');
    expect(out.hookSpecificOutput?.additionalContext ?? '').toContain('RALPLAN GATE');
    expect(stateFileNamed(sb, 'ralph-state.json')).toBeUndefined();
    expect(stateOf(sb)).toBeUndefined();
  });

  it('starts no prerequisites for a ralph the user disabled', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox({ promptPrerequisites: { enabled: true }, keywordDetector: { disabled: ['ralph'] } });
    submit(sb);
    expect(stateOf(sb)).toBeUndefined();
  });

  it.each(['cancelomc', '/cancel', '/oh-my-claudecode:cancel'])('the prompt %s ends the prompt prerequisites', (exitPrompt) => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    submit(sb, exitPrompt);
    expect(stateOf(sb)).toBeUndefined();
  });

  it.each([
    ['a Skill call of cancel', 'Skill', { skill: 'cancel' }],
    ['a state_clear call', 'mcp__plugin_oh-my-claudecode_t__state_clear', { mode: 'ralph' }],
  ])('%s ends the prompt prerequisites', (_label, toolName, toolInput) => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    preTool(sb, toolName, toolInput, OFF);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('an ordinary prompt keeps the state, and a new run without requirements replaces it', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    submit(sb, 'kontynuuj');
    expect(stateOf(sb)).toBeDefined();
    submit(sb, 'ralph fix src/notes.md, ok?');
    expect(stateOf(sb)).toBeUndefined();
  });

  it('saves the prerequisites when a plain autopilot keyword starts a run', () => {
    const sb = sandbox(ENABLED);
    submit(sb, 'autopilot fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n');
    expect(stateFileNamed(sb, 'autopilot-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
  });

  // A named workflow run is started by the hook with its transcript (read from the config directory), as the workflow hook requires. The
  // plain autopilot prompt that follows finds that run active: it keeps the run's state and starts nothing, so the requirements stay the run's.
  it.skipIf(!NAMED_WORKFLOW_RUNTIME)('saves the prerequisites of a named autopilot workflow, and a plain autopilot prompt keeps them', () => {
    const sb = sandbox({
      promptPrerequisites: { enabled: true },
      autopilot: { workflows: { 'release-flow': { version: 1, stages: ['ralplan', 'execution'] } } },
    });
    writeFileSync(join(sb.project, 'src', 'other.md'), '# Other\n');
    const configDir = join(sb.base, 'claude-config');
    const transcript = join(configDir, 'projects', `${SESSION}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '');
    const env = { CLAUDE_CONFIG_DIR: configDir };
    const input = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt, transcript_path: transcript });

    runScript('keyword-detector.mjs', input('/autopilot --workflow release-flow ship the release\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'), sb, env);
    const run = stateFileNamed(sb, 'autopilot-state.json');
    expect(run).toBeDefined();
    expect(JSON.parse(readFileSync(run as string, 'utf8')).workflow?.workflowName).toBe('release-flow');
    expect(stateOf(sb)).toBeDefined();
    expect(stateJson(stateOf(sb) as string).required_file_paths).toEqual([join(sb.project, 'src', 'notes.md')]);

    runScript('keyword-detector.mjs', input('autopilot fix src/other.md\n\n## CONTEXT\nRead `src/other.md` before editing.\n'), sb, env);
    expect(stateJson(stateOf(sb) as string).required_file_paths).toEqual([join(sb.project, 'src', 'notes.md')]);

    // The same plain prompt without a section starts nothing either, so it does not clear the run's requirements.
    runScript('keyword-detector.mjs', input('autopilot fix src/other.md\n'), sb, env);
    expect(stateJson(stateOf(sb) as string).required_file_paths).toEqual([join(sb.project, 'src', 'notes.md')]);

    // Starting the same named run again while it is active is refused, so its requirements stay as they are too.
    runScript('keyword-detector.mjs', input('/autopilot --workflow release-flow ship it again\n\n## CONTEXT\nRead `src/other.md` before editing.\n'), sb, env);
    expect(JSON.parse(readFileSync(run as string, 'utf8')).active).toBe(true);
    expect(stateJson(stateOf(sb) as string).required_file_paths).toEqual([join(sb.project, 'src', 'notes.md')]);
  });

  // A named run that is paused and invoked again starts its requirements again, from the new prompt, as a new run does.
  it.skipIf(!NAMED_WORKFLOW_RUNTIME)('saves the prerequisites again when a paused named autopilot workflow resumes', () => {
    const sb = sandbox({
      promptPrerequisites: { enabled: true },
      autopilot: { workflows: { 'release-flow': { version: 1, stages: ['ralplan', 'execution'] } } },
    });
    writeFileSync(join(sb.project, 'src', 'other.md'), '# Other\n');
    const configDir = join(sb.base, 'claude-config');
    const transcript = join(configDir, 'projects', `${SESSION}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '');
    const env = { CLAUDE_CONFIG_DIR: configDir };
    const input = (prompt: string) => ({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt, transcript_path: transcript });

    runScript('keyword-detector.mjs', input('/autopilot --workflow release-flow ship the release\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'), sb, env);
    const run = stateFileNamed(sb, 'autopilot-state.json') as string;
    expect(run).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
    const paused = JSON.parse(readFileSync(run, 'utf8'));
    paused.active = false;
    writeFileSync(run, JSON.stringify(paused, null, 2));
    rmSync(stateOf(sb) as string);
    expect(stateOf(sb)).toBeUndefined();

    runScript('keyword-detector.mjs', input('/autopilot --workflow release-flow resume the release\n\n## CONTEXT\nRead `src/other.md` before editing.\n'), sb, env);
    expect(JSON.parse(readFileSync(run, 'utf8')).active).toBe(true);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    expect(stateJson(path as string).required_file_paths).toEqual([join(sb.project, 'src', 'other.md')]);
  });

  // activateState keeps an autopilot state it cannot read: no run starts, the file is left as it is, and no error is reported.
  it('keeps an unreadable autopilot state, starts no run, and saves no prerequisites', () => {
    const control = sandbox(ENABLED);
    submit(control, AUTOPILOT_PROMPT);
    expect(stateFileNamed(control, 'autopilot-state.json')).toBeDefined();

    const sb = sandbox(ENABLED);
    const dir = join(sb.project, '.omc', 'state', 'sessions', SESSION);
    mkdirSync(dir, { recursive: true });
    const unreadable = join(dir, 'autopilot-state.json');
    writeFileSync(unreadable, '{not json');
    const out = submit(sb, AUTOPILOT_PROMPT);
    expect(readFileSync(unreadable, 'utf8')).toBe('{not json');
    expect(stateOf(sb)).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('OMC STATE ERROR');
  });

  // activateState cannot create the session directory: the write throws, no run starts, and no error is reported.
  it('starts no run and saves no prerequisites when the session state directory cannot be created', () => {
    const control = sandbox(ENABLED);
    submit(control, AUTOPILOT_PROMPT);
    expect(stateFileNamed(control, 'autopilot-state.json')).toBeDefined();

    const sb = sandbox(ENABLED);
    mkdirSync(join(sb.project, '.omc', 'state'), { recursive: true });
    writeFileSync(join(sb.project, '.omc', 'state', 'sessions'), 'a file, not a directory\n');
    const out = submit(sb, AUTOPILOT_PROMPT);
    expect(stateFileNamed(sb, 'autopilot-state.json')).toBeUndefined();
    expect(stateOf(sb)).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('OMC STATE ERROR');
  });

  it('starts the requirements of a mode that executionKeywords names: ultragoal', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true, executionKeywords: ['ultragoal'] } });
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateFileNamed(sb, 'ultragoal-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
  });

  it('starts no requirements for ultragoal under the default executionKeywords (ralph and autopilot)', () => {
    const sb = sandbox(ENABLED);
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateFileNamed(sb, 'ultragoal-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeUndefined();
  });

  // The project root's enabled holds under a subdirectory section that does not name it: the sections merge key by key.
  it('keeps the project root enabled under a subdirectory section that does not name it', () => {
    const sb = sandbox(ENABLED);
    const web = join(sb.project, 'web');
    mkdirSync(join(web, '.claude'), { recursive: true });
    writeFileSync(join(web, '.claude', 'omc.jsonc'), JSON.stringify({ promptPrerequisites: { blockingTools: ['Write'] } }));
    submit(sb, RALPH_PROMPT, SESSION, {}, web);
    expect(stateOf(sb)).toBeDefined();
  });

  it('lets the subdirectory enabled: false win over the project root', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox(ENABLED);
    const web = join(sb.project, 'web');
    mkdirSync(join(web, '.claude'), { recursive: true });
    writeFileSync(join(web, '.claude', 'omc.jsonc'), JSON.stringify({ promptPrerequisites: { enabled: false } }));
    submit(sb, RALPH_PROMPT, SESSION, {}, web);
    expect(stateOf(sb)).toBeUndefined();
  });
});

describe('state_clear on prompt prerequisites', () => {
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
  });

  // The state tools resolve the project from the working directory, so the test runs from inside the sandbox, as a session does.
  function enter(sb: Sandbox): void {
    process.env.HOME = sb.home;
    process.env.USERPROFILE = sb.home;
    process.chdir(sb.project);
    clearWorktreeCache();
  }

  it('removes the prompt state of the session it names', async () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    enter(sb);
    const result = await stateClearTool.handler({ mode: 'ralph', session_id: SESSION, workingDirectory: sb.project });
    expect(result.isError).toBeFalsy();
    expect(stateOf(sb)).toBeUndefined();
  });

  // The session lives only in the home directory, and the project has no state for it. Without a session, state_clear visits the session of
  // the home directory; the old code then took a lock in the project for it, which created the project's session directory. This one creates
  // nothing there. The home state is removed first, so the visit is shown to have happened. Its project_path names this project, which is what
  // ties a home state to a project (isStateCandidateForProject); without it the state belongs to no project and is kept.
  it('creates no session directory in the project without the key, when state_clear runs without a session', async () => {
    const sb = sandbox();
    enter(sb);
    const homeState = join(sb.home, '.omc', 'state', 'sessions', SESSION, 'ralph-state.json');
    mkdirSync(dirname(homeState), { recursive: true });
    writeFileSync(homeState, JSON.stringify({ active: true, session_id: SESSION, project_path: sb.project }));
    const projectSession = join(sb.project, '.omc', 'state', 'sessions', SESSION);
    expect(existsSync(homeState)).toBe(true);
    expect(existsSync(projectSession)).toBe(false);
    const result = await stateClearTool.handler({ mode: 'ralph', workingDirectory: sb.project });
    expect(result.isError).toBeFalsy();
    expect(existsSync(homeState)).toBe(false);
    expect(existsSync(projectSession)).toBe(false);
  });

  // Without a session, the modes ralph and autopilot clear every session of the root; another mode clears none of them.
  it('without a session clears every session for ralph and autopilot only', async () => {
    const sb = sandbox(ENABLED);
    submit(sb, RALPH_PROMPT, 'session-a');
    submit(sb, RALPH_PROMPT, 'session-b');
    expect(stateOf(sb, 'session-a')).toBeDefined();
    expect(stateOf(sb, 'session-b')).toBeDefined();
    enter(sb);

    const team = await stateClearTool.handler({ mode: 'team', workingDirectory: sb.project });
    expect(team.isError).toBeFalsy();
    expect(stateOf(sb, 'session-a')).toBeDefined();
    expect(stateOf(sb, 'session-b')).toBeDefined();

    const ralph = await stateClearTool.handler({ mode: 'ralph', workingDirectory: sb.project });
    expect(ralph.isError).toBeFalsy();
    expect(stateOf(sb, 'session-a')).toBeUndefined();
    expect(stateOf(sb, 'session-b')).toBeUndefined();
  });

  it('leaves a symbolic link in place of the state file alone', async () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    const target = join(sb.base, 'elsewhere.json');
    writeFileSync(target, '{"active":true}');
    rmSync(path as string);
    symlinkSync(target, path as string);
    enter(sb);
    const result = await stateClearTool.handler({ mode: 'ralph', session_id: SESSION, workingDirectory: sb.project });
    expect(result.isError).toBeFalsy();
    expect(lstatSync(path as string).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
  });
});

// The run modes end their requirements through the real tools: state_write and state_clear run as the model calls them, and the next
// PreToolUse sees the run is over. No test writes a state file by hand.
describe('run requirements end with their run, through the real tools', () => {
  const RALPLAN_SETTINGS = { promptPrerequisites: { enabled: true, executionKeywords: ['ralplan'] } };
  const ULTRAGOAL_SETTINGS = { promptPrerequisites: { enabled: true, executionKeywords: ['ultragoal'] } };
  const RALPLAN_PROMPT = 'use ralplan to fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';

  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
  });

  function enter(sb: Sandbox): void {
    process.env.HOME = sb.home;
    process.env.USERPROFILE = sb.home;
    process.chdir(sb.project);
    clearWorktreeCache();
  }

  // The Stop hook reads the plan's goals.json in the state root when the state names no plan (the legacy layout).
  function writePlanGoals(sb: Sandbox, complete: boolean): string {
    const dir = join(sb.project, '.omc', 'ultragoal');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'goals.json');
    writeFileSync(file, JSON.stringify({ goals: [{ status: complete ? 'complete' : 'in_progress' }] }));
    return file;
  }

  it.each([
    ['a ralplan keyword', RALPLAN_PROMPT],
    ['the /ralplan slash command', '/ralplan fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'],
    ['the /oh-my-claudecode:ralplan slash command', '/oh-my-claudecode:ralplan fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'],
  ])('saves the requirements of a ralplan run started by %s', (_label, text) => {
    const sb = sandbox(RALPLAN_SETTINGS);
    submit(sb, text);
    expect(stateFileNamed(sb, 'ralplan-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
  });

  it('starts no requirements for ralplan under the default executionKeywords', () => {
    const sb = sandbox(ENABLED);
    submit(sb, RALPLAN_PROMPT);
    expect(stateFileNamed(sb, 'ralplan-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeUndefined();
  });

  // The namespaced slash starts the run the same way the bare slash does: the hook writes the run's state once and saves its requirements.
  it.each([
    ['the /ultragoal slash command', '/ultragoal fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'],
    ['the /oh-my-claudecode:ultragoal slash command', '/oh-my-claudecode:ultragoal fix src/notes.md\n\n## CONTEXT\nRead `src/notes.md` before editing.\n'],
  ])('saves the requirements of an ultragoal run started by %s', (_label, text) => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    submit(sb, text);
    expect(stateFileNamed(sb, 'ultragoal-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
  });

  it('ends the requirements of a ralph run once state_write marks it inactive, without a cancel', async () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    enter(sb);
    const written = await stateWriteTool.handler({ mode: 'ralph', active: false, session_id: SESSION, workingDirectory: sb.project });
    expect(written.isError).toBeFalsy();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('ends the requirements of a ralplan run once state_write marks it inactive', async () => {
    const sb = sandbox(RALPLAN_SETTINGS);
    submit(sb, RALPLAN_PROMPT);
    expect(stateOf(sb)).toBeDefined();
    enter(sb);
    const written = await stateWriteTool.handler({ mode: 'ralplan', active: false, session_id: SESSION, workingDirectory: sb.project });
    expect(written.isError).toBeFalsy();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('ends the requirements of an ultragoal run once state_clear removes it', async () => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateFileNamed(sb, 'ultragoal-state.json')).toBeDefined();
    expect(stateOf(sb)).toBeDefined();
    enter(sb);
    const cleared = await stateClearTool.handler({ mode: 'ultragoal', session_id: SESSION, workingDirectory: sb.project });
    expect(cleared.isError).toBeFalsy();
    expect(stateFileNamed(sb, 'ultragoal-state.json')).toBeUndefined();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  it('ends the requirements of an ultragoal run whose plan finished after the run started', () => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateOf(sb)).toBeDefined();
    writePlanGoals(sb, true);
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  // Without a plan_id the Stop hook reads the legacy goals.json, so a finished plan under plans/ does not end the run.
  it('keeps the requirements of an ultragoal run without a plan_id when only a plans/ goals.json is finished', () => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateOf(sb)).toBeDefined();
    const dir = join(sb.project, '.omc', 'ultragoal', 'plans', 'only-plan');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'goals.json'), JSON.stringify({ goals: [{ status: 'complete' }] }));
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(true);
    expect(stateOf(sb)).toBeDefined();
  });

  // With a plan_id in the run's state the Stop hook judges the plan under plans/<planId>. The legacy goals.json, finished now, does not count.
  it('judges the plan the run names by its plan_id, not the legacy goals.json', () => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    submit(sb, ULTRAGOAL_PROMPT);
    const planDir = join(sb.project, '.omc', 'ultragoal', 'plans', 'plan-a');
    mkdirSync(planDir, { recursive: true });
    writeFileSync(join(planDir, 'goals.json'), JSON.stringify({ goals: [{ status: 'in_progress' }] }));
    writePlanGoals(sb, true);
    enter(sb);
    const run = readModeState('ultragoal', sb.project, SESSION) ?? {};
    writeModeState('ultragoal', { ...run, plan_id: 'plan-a' }, sb.project, SESSION);
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(true);
    expect(stateOf(sb)).toBeDefined();
    writeFileSync(join(planDir, 'goals.json'), JSON.stringify({ goals: [{ status: 'complete' }] }));
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
  });

  // A goals.json finished by an earlier run is older than this run's start: it must not end the new run or its requirements.
  it('keeps the requirements of a new ultragoal run when the plan was finished before the run started', () => {
    const sb = sandbox(ULTRAGOAL_SETTINGS);
    const file = writePlanGoals(sb, true);
    const earlier = new Date('2020-01-01T00:00:00Z');
    utimesSync(file, earlier, earlier);
    submit(sb, ULTRAGOAL_PROMPT);
    expect(stateOf(sb)).toBeDefined();
    expect(denied(preTool(sb, 'Edit', EDIT, OFF))).toBe(true);
    expect(stateOf(sb)).toBeDefined();
  });

  it('clears the requirements of every session with ralplan state when state_clear names ralplan without a session', async () => {
    const sb = sandbox(RALPLAN_SETTINGS);
    submit(sb, RALPLAN_PROMPT, 'session-a');
    submit(sb, RALPLAN_PROMPT, 'session-b');
    expect(stateOf(sb, 'session-a')).toBeDefined();
    expect(stateOf(sb, 'session-b')).toBeDefined();
    enter(sb);
    const cleared = await stateClearTool.handler({ mode: 'ralplan', workingDirectory: sb.project });
    expect(cleared.isError).toBeFalsy();
    expect(stateOf(sb, 'session-a')).toBeUndefined();
    expect(stateOf(sb, 'session-b')).toBeUndefined();
  });
});

describe('prompt prerequisites as the module saves and words them', () => {
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
  });

  // A relative required path is saved against the session directory it was written in, even when the process runs from the project root.
  it('saves a relative required path against the session directory, not the working directory', () => {
    const sb = sandbox(ENABLED);
    const sub = join(sb.project, 'src', 'deep');
    mkdirSync(join(sub, 'src'), { recursive: true });
    writeFileSync(join(sub, 'src', 'notes.md'), 'deep\n');
    process.env.HOME = sb.home;
    process.env.USERPROFILE = sb.home;
    process.chdir(sb.project);
    clearWorktreeCache();
    activatePromptPrerequisiteState(sub, SESSION, ['ralph'], {
      sections: [],
      requiredToolCalls: [],
      requiredFilePaths: ['src/notes.md'],
    });
    expect(readPromptPrerequisiteState(sub, SESSION)?.required_file_paths).toEqual([join(sub, 'src', 'notes.md')]);
  });

  it('names the way out in the deny reason of a required tool the session may lack', () => {
    const reason = buildPromptPrerequisiteDenyReason({
      active: true,
      session_id: SESSION,
      execution_keywords: ['ralph'],
      required_tool_calls: ['supermemory.search'],
      required_file_paths: [],
      completed_tool_calls: [],
      completed_file_paths: [],
      created_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
    }, 'Edit');
    expect(reason).toContain('supermemory.search');
    expect(reason).toContain('state_clear');
    expect(reason).toContain('cancel');
  });
});
