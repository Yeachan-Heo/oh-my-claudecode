import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stateClearTool } from '../tools/state-tools.js';
import { clearWorktreeCache } from '../lib/worktree-paths.js';
import { withStateFileMutationLock } from '../lib/mode-state-io.js';

// The real hook scripts run over stdin, with the built package beside them. Every sandbox is a git repository with its own HOME, so no
// config or state of the machine is read or written. Each assertion that a state is gone comes after a check that it was there.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_FILE = 'prompt-prerequisites-state.json';
const SESSION = 'prereq-session';
const RALPH_PROMPT = 'ralph fix src/notes.md, ok?\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';
const EDIT = { file_path: 'src/notes.md', old_string: 'Notes', new_string: 'Notes!' };
const ENABLED = { promptPrerequisites: { enabled: true } };
const OFF = { OMC_HOOK_DISPATCHER: 'off' };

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
  const suffix = `${sep}sessions${sep}${sessionId}${sep}${STATE_FILE}`;
  return entriesUnder(sb.project).find((path) => path.endsWith(suffix));
}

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

  it('lets the edit through after the required file is read, and removes the state once all is read', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    expect(stateOf(sb)).toBeDefined();
    preTool(sb, 'Read', { file_path: 'src/notes.md' });
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
    expect(stateOf(sb)).toBeUndefined();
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
      runScriptAsync('pre-tool-enforcer.mjs', { hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: 'src/a.md' } }, sb),
      runScriptAsync('pre-tool-enforcer.mjs', { hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'Read', tool_input: { file_path: 'src/b.md' } }, sb),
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

  it('starts no prerequisites when the gate that does not implement removes ralph', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox(ENABLED);
    submit(sb, "ralph fix src/notes.md, don't implement, ok?\n\n## CONTEXT\nRead `src/notes.md` before editing.\n");
    expect(stateOf(sb)).toBeUndefined();
  });

  it('starts no prerequisites when the ralplan gate redirects an underspecified ralph', () => {
    const control = sandbox(ENABLED);
    submit(control);
    expect(stateOf(control)).toBeDefined();

    const sb = sandbox(ENABLED);
    submit(sb, 'ralph make it better\n\n## CONTEXT\nRead `src/notes.md` before editing.\n');
    expect(stateOf(sb)).toBeUndefined();
    expect(existsSync(join(sb.project, '.omc', 'state', 'sessions', SESSION, 'ralph-state.json'))).toBe(false);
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

  it('clears the requirements once the run is no longer active, even without a cancel', () => {
    const sb = sandbox(ENABLED);
    submit(sb);
    const state = stateOf(sb);
    expect(state).toBeDefined();
    const ralph = join(dirname(state as string), 'ralph-state.json');
    expect(existsSync(ralph)).toBe(true);
    writeFileSync(ralph, JSON.stringify({ active: false, session_id: SESSION }));
    const out = preTool(sb, 'Edit', EDIT, OFF);
    expect(denied(out)).toBe(false);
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

  // The session has no requirements file. The old code locked and created files for the prompt state here; this one creates none.
  it('creates no prompt-prerequisites file or lock without the key, when the session has no requirements file', async () => {
    const sb = sandbox();
    enter(sb);
    const session = join(sb.project, '.omc', 'state', 'sessions', SESSION);
    mkdirSync(session, { recursive: true });
    writeFileSync(join(session, 'ralph-state.json'), JSON.stringify({ active: true, session_id: SESSION }));
    expect(existsSync(join(session, 'ralph-state.json'))).toBe(true);
    const before = new Set([...entriesUnder(sb.project), ...entriesUnder(sb.home)]);
    const result = await stateClearTool.handler({ mode: 'ralph', session_id: SESSION, workingDirectory: sb.project });
    expect(result.isError).toBeFalsy();
    expect(existsSync(join(session, 'ralph-state.json'))).toBe(false);
    const created = [...entriesUnder(sb.project), ...entriesUnder(sb.home)].filter((path) => !before.has(path));
    expect(created.filter((path) => path.includes('prompt-prerequisites'))).toEqual([]);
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
