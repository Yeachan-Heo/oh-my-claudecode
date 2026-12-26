import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// Runs the real hook scripts over stdin, with the built package beside them. The sandbox is a plain directory with its own HOME and
// OMC_STATE_DIR, so no state or config of the machine is read or written.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_FILE_NAME = 'prompt-prerequisites-state.json';
const SESSION = 'prereq-session';
const EDIT = { file_path: 'src/notes.md', old_string: 'Notes', new_string: 'Notes!' };
const PROMPT = 'ralph: tidy the notes.\n\n## CONTEXT\nRead `src/notes.md` before editing.\n';

interface Sandbox {
  project: string;
  home: string;
  stateDir: string;
}

interface HookOutput {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
}

const sandboxes: string[] = [];

afterAll(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

function sandbox(config?: unknown): Sandbox {
  const base = mkdtempSync(join(tmpdir(), 'prompt-prereq-'));
  sandboxes.push(base);
  const project = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, 'src', 'notes.md'), '# Notes\n');
  if (config !== undefined) writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify(config));
  return { project, home, stateDir: join(base, 'omc-state') };
}

function hookEnv(sb: Sandbox, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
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
    HOME: sb.home,
    USERPROFILE: sb.home,
    XDG_CONFIG_HOME: join(sb.home, '.config'),
    CLAUDE_CONFIG_DIR: join(sb.home, '.claude'),
    OMC_STATE_DIR: sb.stateDir,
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

function prompt(sb: Sandbox, text = PROMPT, sessionId = SESSION): HookOutput {
  return runScript('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: text }, sb);
}

function preTool(
  sb: Sandbox,
  toolName: string,
  toolInput: Record<string, unknown>,
  extra: Record<string, string> = {},
  sessionId = SESSION,
): HookOutput {
  return runScript(
    'pre-tool-enforcer.mjs',
    { hook_event_name: 'PreToolUse', session_id: sessionId, tool_name: toolName, tool_input: toolInput },
    sb,
    extra,
  );
}

function stateFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return stateFilesUnder(path);
    return entry.name === STATE_FILE_NAME ? [path] : [];
  });
}

// The session's state file, wherever the state root of the sandbox puts it.
function stateOf(sb: Sandbox, sessionId = SESSION): string | undefined {
  return stateFilesUnder(sb.stateDir).find((path) => path.split(sep).includes(sessionId));
}

describe('prompt prerequisites on the plugin hooks', () => {
  it('writes no state and adds no advice without the key', () => {
    const sb = sandbox();
    prompt(sb);
    expect(stateOf(sb)).toBeUndefined();
    const out = preTool(sb, 'Edit', EDIT);
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(out.hookSpecificOutput?.additionalContext ?? '').not.toContain('PROMPT PREREQUISITES');
  });

  it('advises before a blocking tool by default and does not refuse', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    expect(stateOf(sb)).toBeDefined();
    const out = preTool(sb, 'Edit', EDIT);
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(out.hookSpecificOutput?.additionalContext).toContain('Advice only');
    expect(out.hookSpecificOutput?.additionalContext).toContain('src/notes.md');
  });

  it.each([
    ['OMC_HOOK_DISPATCHER', 'off'],
    ['OMC_HOOK_ROLLBACK', 'PreToolUse'],
  ])('refuses a blocking tool when %s=%s', (name, value) => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    const out = preTool(sb, 'Edit', EDIT, { [name]: value });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput?.permissionDecisionReason).toContain('Blocking Edit');
  });

  it('lets the edit through once the required file has been read, and removes the state', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    preTool(sb, 'Read', { file_path: 'src/notes.md' });
    const out = preTool(sb, 'Edit', EDIT, { OMC_HOOK_DISPATCHER: 'off' });
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(stateOf(sb)).toBeUndefined();
  });

  it('drops a required file that does not exist, so it never holds the run', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb, 'ralph: tidy.\n\n## CONTEXT\nRead `src/missing.md` first.\n');
    expect(stateOf(sb)).toBeUndefined();
    const out = preTool(sb, 'Edit', EDIT, { OMC_HOOK_DISPATCHER: 'off' });
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('drops a required file that disappears after the prompt, and removes the state', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    rmSync(join(sb.project, 'src', 'notes.md'));
    const out = preTool(sb, 'Edit', EDIT, { OMC_HOOK_DISPATCHER: 'off' });
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(stateOf(sb)).toBeUndefined();
  });

  it('never blocks on a state file it cannot read', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    const path = stateOf(sb);
    expect(path).toBeDefined();
    writeFileSync(path as string, '{not json');
    const out = preTool(sb, 'Edit', EDIT, { OMC_HOOK_DISPATCHER: 'off' });
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('does not cover another session', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    const out = preTool(sb, 'Edit', EDIT, { OMC_HOOK_DISPATCHER: 'off' }, 'another-session');
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    expect(stateOf(sb)).toBeDefined();
  });

  it('lets the call through when the built package is missing', () => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    const out = preTool(sb, 'Edit', EDIT, {
      OMC_HOOK_DISPATCHER: 'off',
      CLAUDE_PLUGIN_ROOT: join(sb.home, 'no-such-plugin'),
    });
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it.each(['cancelomc', '/cancel', '/oh-my-claudecode:cancel'])('the prompt %s ends the prompt prerequisites', (exitPrompt) => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    expect(stateOf(sb)).toBeDefined();
    prompt(sb, exitPrompt);
    expect(stateOf(sb)).toBeUndefined();
  });

  it.each([
    ['a Skill call of cancel', 'Skill', { skill: 'cancel' }],
    ['a state_clear call', 'mcp__plugin_oh-my-claudecode_t__state_clear', { mode: 'ralph' }],
  ])('%s ends the prompt prerequisites', (_label, toolName, toolInput) => {
    const sb = sandbox({ promptPrerequisites: { enabled: true } });
    prompt(sb);
    preTool(sb, toolName, toolInput, { OMC_HOOK_DISPATCHER: 'off' });
    expect(stateOf(sb)).toBeUndefined();
  });
});
