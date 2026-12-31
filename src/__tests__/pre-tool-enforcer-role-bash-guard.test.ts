/**
 * Role Bash guard of scripts/pre-tool-enforcer.mjs (OMC_ROLE_BASH_GUARD=shadow|deny, OMC_ROLE_BASH_GUARD_ROLES).
 * Every hook run gets its own temporary home, state and log directories.
 */

import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../scripts/lib/team-api-text-command.mjs';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXPLORE = 'oh-my-claudecode:explore';
const SCIENTIST = 'oh-my-claudecode:scientist';
const VERIFIER = 'oh-my-claudecode:verifier';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let logPath = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'role-bash-guard-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  logPath = join(logDir, 'role-bash-guard.jsonl');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runHook(payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'ses-role-bash', cwd: projectDir, ...payload }),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function callBash(command: string, agentType: string | null = EXPLORE, extraEnv: Record<string, string | undefined> = {}) {
  return callTool('Bash', { command }, agentType, extraEnv);
}

function callTool(toolName: string, toolInput: Record<string, unknown>, agentType: string | null, extraEnv: Record<string, string | undefined> = {}) {
  const payload: Record<string, unknown> = {
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
  };
  if (agentType !== null) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  return runHook(payload, { OMC_ROLE_BASH_GUARD: 'deny', ...extraEnv });
}

function parseOutput(result: ReturnType<typeof runHook>): Record<string, any> | null {
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

function verdictOf(result: ReturnType<typeof runHook>): 'allow' | 'deny' {
  expect(result.status, result.stderr).toBe(0);
  return parseOutput(result)?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : 'allow';
}

function logRows(): Array<Record<string, any>> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resetLog() {
  rmSync(logPath, { force: true });
}

describe('role Bash guard (pre-tool-enforcer.mjs)', () => {
  it('off: does nothing and writes no row', () => {
    resetLog();
    expect(verdictOf(callBash('rm -rf x', EXPLORE, { OMC_ROLE_BASH_GUARD: 'off' }))).toBe('allow');
    expect(logRows()).toEqual([]);
  });

  it('unset: the guard is shadow, so an explore rm passes with a would-deny row', () => {
    resetLog();
    expect(verdictOf(callBash('rm -rf x', EXPLORE, { OMC_ROLE_BASH_GUARD: undefined }))).toBe('allow');
    expect(logRows()).toEqual([expect.objectContaining({ decision: 'would-deny' })]);
  });

  it('shadow: lets an explore rm through and leaves one would-deny row', () => {
    resetLog();
    expect(verdictOf(callBash('rm -rf x', EXPLORE, { OMC_ROLE_BASH_GUARD: 'shadow' }))).toBe('allow');
    const rows = logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ point: 'role-bash-guard', agent_type: EXPLORE, profile: 'readonly', decision: 'would-deny' });
  });

  it('deny: offload_task with a target is refused for a read-only role, and a call without a target passes', () => {
    resetLog();
    const tool = 'mcp__omc__offload_task';
    expect(verdictOf(callTool(tool, { task: 'gen', text: 'spec', files: ['tpl.md'], target: 'out.md' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool(tool, { task: 'sum', text: 'q', files: ['package.json'] }, EXPLORE))).toBe('allow');
  });

  it('shadow: a call without agent_type passes without a row', () => {
    resetLog();
    expect(verdictOf(callBash('rm -rf x', null, { OMC_ROLE_BASH_GUARD: 'shadow' }))).toBe('allow');
    expect(logRows()).toEqual([]);
  });

  it('deny: refuses an explore rm with the role message and a deny row', () => {
    resetLog();
    const result = callBash('rm -rf x', EXPLORE, { OMC_ROLE_BASH_GUARD: 'deny' });
    expect(verdictOf(result)).toBe('deny');
    const reason = parseOutput(result)?.hookSpecificOutput?.permissionDecisionReason as string;
    expect(reason).toMatch(/^\[ROLE BASH\] oh-my-claudecode:explore runs with a read-only shell: rm is not read-only\. Allowed: /);
    expect(logRows()[0]).toMatchObject({ decision: 'deny' });
  });

  it('deny: a PowerShell call passes with a would-deny row, though its text is not read', () => {
    resetLog();
    expect(verdictOf(callTool('PowerShell', { command: 'Remove-Item x' }, EXPLORE))).toBe('allow');
    expect(logRows()).toEqual([expect.objectContaining({ decision: 'would-deny', tool_name: 'PowerShell' })]);
  });

  it.skipIf(process.platform === 'win32')('deny: a /tmp redirect is allowed only to a plain file that resolves under /tmp', () => {
    const scratch = mkdtempSync('/tmp/omc-role-guard-');
    try {
      const plain = join(scratch, 'review.diff');
      writeFileSync(plain, '');
      const hardSource = join(scratch, 'hard-source.diff');
      writeFileSync(hardSource, '');
      const hardLink = join(scratch, 'hard-link.diff');
      linkSync(hardSource, hardLink);
      const symlinkFile = join(scratch, 'symlink-file.diff');
      symlinkSync(SCRIPT_PATH, symlinkFile);
      const symlinkDir = join(scratch, 'symlink-dir');
      symlinkSync(process.cwd(), symlinkDir);
      expect(verdictOf(callBash(`git diff > ${plain}`, EXPLORE))).toBe('allow');
      expect(verdictOf(callBash(`git diff >> ${join(scratch, 'new.diff')}`, EXPLORE))).toBe('allow');
      expect(verdictOf(callBash(`git diff > ${symlinkFile}`, EXPLORE))).toBe('deny');
      expect(verdictOf(callBash(`git diff > ${hardLink}`, EXPLORE))).toBe('deny');
      expect(verdictOf(callBash(`git diff > ${symlinkDir}/x.diff`, EXPLORE))).toBe('deny');
      expect(verdictOf(callBash(`git diff > ${scratch}`, EXPLORE))).toBe('deny');
      expect(verdictOf(callBash(`git diff > ${join(process.cwd(), 'out.diff')}`, EXPLORE))).toBe('deny');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('deny: a brace expansion that turns into find options is refused', () => {
    expect(verdictOf(callBash('find . {-delete,-print}', EXPLORE))).toBe('deny');
    expect(verdictOf(callBash("find . -name '*.{ts,js}' -print", EXPLORE))).toBe('allow');
  });

  it('deny: a parse error is refused', () => {
    expect(verdictOf(callBash('echo $(rm x)', EXPLORE))).toBe('deny');
  });

  it('deny: lets a read-only command through and writes an allow row', () => {
    resetLog();
    expect(verdictOf(callBash('git log --oneline -5', EXPLORE))).toBe('allow');
    expect(logRows()[0]).toMatchObject({ decision: 'allow' });
  });

  it('deny: the Allowed list leaves out the commands that OMC_BASH_INTERCEPT refuses', () => {
    const allowedNames = (result: ReturnType<typeof runHook>) => {
      const reason = parseOutput(result)?.hookSpecificOutput?.permissionDecisionReason as string;
      return (reason.match(/read-only commands \(([^)]*)\)/)?.[1] ?? '').split(', ');
    };
    const withoutRule = allowedNames(callBash('rm x', EXPLORE, { OMC_BASH_INTERCEPT: undefined }));
    expect(withoutRule).toEqual(expect.arrayContaining(['cat', 'head', 'tail', 'grep']));
    const withCat = allowedNames(callBash('rm x', EXPLORE, { OMC_BASH_INTERCEPT: 'cat' }));
    expect(withCat).not.toEqual(expect.arrayContaining(['cat']));
    expect(withCat).not.toEqual(expect.arrayContaining(['head']));
    expect(withCat).not.toEqual(expect.arrayContaining(['tail']));
    expect(withCat).toEqual(expect.arrayContaining(['grep', 'ls']));
  });

  it('deny: a role outside the default map is not guarded', () => {
    expect(verdictOf(callBash('rm -rf x', 'oh-my-claudecode:executor'))).toBe('allow');
  });

  it('deny: OMC_ROLE_BASH_GUARD_ROLES replaces the map', () => {
    const roles = { OMC_ROLE_BASH_GUARD_ROLES: 'oh-my-claudecode:executor=readonly' };
    expect(verdictOf(callBash('rm x', 'oh-my-claudecode:executor', roles))).toBe('deny');
    expect(verdictOf(callBash('rm x', EXPLORE, roles))).toBe('allow');
  });

  it('deny: the verify profile runs the tests and refuses the removals', () => {
    expect(verdictOf(callBash('npm test', VERIFIER))).toBe('allow');
    expect(verdictOf(callBash('rm -rf dist', SCIENTIST))).toBe('deny');
  });

  it('deny: refuses NotebookEdit, MultiEdit and ast_grep_replace with dryRun false for the read-only profile only', () => {
    expect(verdictOf(callTool('NotebookEdit', { notebook_path: 'a.ipynb' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('MultiEdit', { file_path: 'a.md' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__ast_grep_replace', { dryRun: false }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__plugin_oh-my-claudecode_t__ast_grep_replace', { dryRun: false }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__ast_grep_replace', { dryRun: true }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__ast_grep_replace', { dryRun: false }, SCIENTIST))).toBe('allow');
  });

  it('deny: refuses binary_edit and binary_script for the read-only profile only', () => {
    expect(verdictOf(callTool('mcp__t__binary_edit', { name: 'add', rename: 'sum' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__binary_script', { code: 'print(1)' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__binary_list', { kind: 'functions' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__binary_script', { code: 'print(1)' }, SCIENTIST))).toBe('allow');
  });

  it('deny: refuses lsp_replace_symbol and lsp_rename with apply true for the read-only profile only', () => {
    expect(verdictOf(callTool('mcp__t__lsp_replace_symbol', { file: 'a.ts', symbol: 'add', new_body: 'x' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__plugin_oh-my-claudecode_t__lsp_replace_symbol', { file: 'a.ts', symbol: 'add', new_body: 'x' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__lsp_rename', { file: 'a.ts', line: 1, character: 0, newName: 'b', apply: true }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__lsp_rename', { file: 'a.ts', line: 1, character: 0, newName: 'b', apply: false }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__lsp_rename', { file: 'a.ts', line: 1, character: 0, newName: 'b' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__lsp_replace_symbol', { file: 'a.ts', symbol: 'add', new_body: 'x' }, SCIENTIST))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__lsp_rename', { file: 'a.ts', line: 1, character: 0, newName: 'b', apply: true }, SCIENTIST))).toBe('allow');
  });

  it('deny: refuses oc_path set unless dryRun is true, for the read-only profile only', () => {
    const set = { action: 'set', address: 'oc://a.json/x', value: '1' };
    expect(verdictOf(callTool('mcp__t__oc_path', set, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__plugin_oh-my-claudecode_t__oc_path', { ...set, dryRun: false }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__oc_path', { ...set, dryRun: true }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__oc_path', { action: 'resolve', address: 'oc://a.json/x' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__oc_path', { action: 'find', address: 'oc://a.json/*' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__oc_path', { action: 'validate', address: 'oc://a.json' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__oc_path', set, SCIENTIST))).toBe('allow');
  });

  it('deny: the debug tool of the read-only profile allows only the inspection actions', () => {
    for (const name of ['mcp__t__debug', 'mcp__plugin_oh-my-claudecode_t__debug', 'debug']) {
      expect(verdictOf(callTool(name, { action: 'launch', program: 'x' }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'evaluate', expression: '1' }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'continue' }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'terminate' }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'set_breakpoint', file: 'a.ts', line: 1 }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'remove_breakpoint' }, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, {}, EXPLORE))).toBe('deny');
      expect(verdictOf(callTool(name, { action: 'variables', variable_ref: 1 }, EXPLORE))).toBe('allow');
      expect(verdictOf(callTool(name, { action: 'stack_trace' }, EXPLORE))).toBe('allow');
    }
    expect(verdictOf(callTool('mcp__t__debug', { action: 'launch', program: 'x' }, VERIFIER))).toBe('allow');
  });

  it('deny: refuses the tools that always write, for the read-only profile only', () => {
    for (const tool of ['apply_patch', 'apply_patch_undo', 'text_edit', 'edit_file', 'store_add', 'github_publish', 'message_channel', 'room_send', 'telegram_send_file', 'ha_call_service']) {
      expect(verdictOf(callTool(`mcp__t__${tool}`, {}, EXPLORE)), tool).toBe('deny');
      expect(verdictOf(callTool(`mcp__plugin_oh-my-claudecode_t__${tool}`, {}, EXPLORE)), tool).toBe('deny');
      expect(verdictOf(callTool(`mcp__t__${tool}`, {}, SCIENTIST)), tool).toBe('allow');
    }
  });

  it('deny: refuses conflict_resolve, which rewrites a conflict block, for the read-only profile only', () => {
    const resolve = { path: 'a.ts', block: 1, hash: 'h', take: 'ours' };
    expect(verdictOf(callTool('mcp__t__conflict_resolve', resolve, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__plugin_oh-my-claudecode_t__conflict_resolve', { ...resolve, content: 'x' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__conflict_list', { path: 'a.ts' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__conflict_resolve', resolve, SCIENTIST))).toBe('allow');
  });

  it('deny: python_repl stays allowed (the bridge refuses open() without the strict sandbox)', () => {
    expect(verdictOf(callTool('mcp__t__python_repl', { code: "open('x.txt','w').write('1')" }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('mcp__t__python_repl', { code: '1+1' }, SCIENTIST))).toBe('allow');
  });

  it('deny: PowerShell passes in both profiles and is only logged as would-deny', () => {
    resetLog();
    expect(verdictOf(callTool('PowerShell', { command: 'Get-ChildItem' }, EXPLORE))).toBe('allow');
    expect(verdictOf(callTool('PowerShell', { command: 'Get-ChildItem' }, VERIFIER))).toBe('allow');
    expect(logRows()).toEqual([
      expect.objectContaining({ decision: 'would-deny', tool_name: 'PowerShell' }),
      expect.objectContaining({ decision: 'would-deny', tool_name: 'PowerShell' }),
    ]);
  });

  it('deny: the Monitor command is read like a Bash command', () => {
    expect(verdictOf(callTool('Monitor', { command: 'rm x' }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('Monitor', { command: 'tail -f log.txt' }, EXPLORE))).toBe('allow');
  });

  it('deny: a python or node sandbox run is refused for a guarded role; its bash run is read under the profile', () => {
    const sandbox = (language: string, code: string, agentType: string) => callTool('mcp__t__sandbox_run', { language, code }, agentType);
    expect(verdictOf(sandbox('python', "open('src/a.ts','w').write('x')", EXPLORE))).toBe('deny');
    expect(verdictOf(sandbox('node', "require('fs').writeFileSync('a.txt','x')", VERIFIER))).toBe('deny');
    expect(verdictOf(sandbox('bash', 'echo x > src/a.ts', EXPLORE))).toBe('deny');
    expect(verdictOf(sandbox('bash', 'ls', EXPLORE))).toBe('allow');
    expect(verdictOf(sandbox('python', '1+1', SCIENTIST))).toBe('deny');
    expect(verdictOf(sandbox('node', '1+1', EXPLORE))).toBe('deny');
    expect(verdictOf(sandbox('bash', 'rm -rf src', VERIFIER))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__sandbox_batch', { commands: ['rm -rf src'] }, EXPLORE))).toBe('deny');
    expect(verdictOf(callTool('mcp__t__sandbox_batch', { commands: ['ls'] }, EXPLORE))).toBe('allow');
  });
});

// A team worker of a read role: OMC_TEAM_ROLE names it, OMC_TEAM_WORKER and OMC_TEAM_STATE_ROOT place its worker directory, and OMC_TEAM_READ_GUARD=1
// (set by the launch under the guarded or probe switch) makes the check judge it. OMC_ROLE_BASH_GUARD is unset in these calls. worker null leaves
// OMC_TEAM_WORKER unset (a default parameter would not: it replaces undefined).
function teamEnv(role: string, worker: string | null = 'team-a/w1'): Record<string, string | undefined> {
  return {
    OMC_ROLE_BASH_GUARD: undefined,
    OMC_TEAM_READ_GUARD: '1',
    OMC_TEAM_ROLE: role,
    OMC_TEAM_WORKER: worker ?? undefined,
    OMC_TEAM_STATE_ROOT: join(projectDir, 'team-state'),
  };
}

describe('team worker of a read role (pre-tool-enforcer.mjs)', () => {
  const ownStatus = () => join(projectDir, 'team-state', 'workers', 'w1', 'status.json');

  it('refuses Edit and Write outside the worker directory, and logs the refusal with the team role', () => {
    resetLog();
    expect(verdictOf(callTool('Edit', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callTool('Write', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callTool('NotebookEdit', { notebook_path: join(projectDir, 'n.ipynb') }, null, teamEnv('architect')))).toBe('deny');
    expect(logRows()).toEqual([
      expect.objectContaining({ point: 'role-bash-guard', team_role: 'architect', profile: 'readonly', decision: 'deny' }),
      expect.objectContaining({ team_role: 'architect', decision: 'deny' }),
      expect.objectContaining({ team_role: 'architect', decision: 'deny' }),
    ]);
  });

  it('lets Edit of its own status file through', () => {
    expect(verdictOf(callTool('Edit', { file_path: ownStatus() }, null, teamEnv('architect')))).toBe('allow');
  });

  it('refuses Edit when the worker name is missing, since there is no worker directory', () => {
    expect(verdictOf(callTool('Edit', { file_path: ownStatus() }, null, teamEnv('architect', null)))).toBe('deny');
  });

  it('refuses Bash writes and lets the team API and the read commands through', () => {
    expect(verdictOf(callBash('rm -rf x', null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash('ls > out.txt', null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash('omc team api claim-task --json', null, teamEnv('architect')))).toBe('allow');
    expect(verdictOf(callBash('git status && rg foo src', null, teamEnv('architect')))).toBe('allow');
  });

  it.each(['guarded', 'probe'])('lets a read-role worker run both rendered stdin team API forms under %s, and refuses other here-documents', (mode) => {
    const env = { ...teamEnv('architect'), OMC_TEAM_WORKER_PERMISSIONS: mode };
    const input = { team_name: 'demo', from_worker: 'worker-1', to_worker: 'leader-fixed' };
    for (const prefix of ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs']) {
      const text = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: 'hello' });
      const json = renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { ...input, body: 'hi' } });
      expect(verdictOf(callBash(text, null, env)), text).toBe('allow');
      expect(verdictOf(callBash(json, null, env)), json).toBe('allow');
      const expandable = renderTeamApiText({ prefix, operation: 'send-message', input, field: 'body', text: '$(touch pwned)' });
      expect(verdictOf(callBash(expandable.replace("<<'OMC_TEXT'", '<<OMC_TEXT'), null, env))).toBe('deny');
      expect(verdictOf(callBash(json.replace("<<'OMC_TEXT'", '<<OMC_TEXT'), null, env))).toBe('deny');
      expect(verdictOf(callBash(`echo x && ${text}`, null, env))).toBe('deny');
      expect(verdictOf(callBash(`${json}\necho x`, null, env))).toBe('deny');
    }
  });

  it('refuses Monitor and PowerShell writes', () => {
    expect(verdictOf(callTool('Monitor', { command: 'rm x' }, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callTool('PowerShell', { command: 'Remove-Item x' }, null, teamEnv('architect')))).toBe('deny');
  });

  it('reads the Read, Grep and Glob tools as allowed', () => {
    expect(verdictOf(callTool('Read', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('architect')))).toBe('allow');
    expect(verdictOf(callTool('Grep', { pattern: 'x' }, null, teamEnv('architect')))).toBe('allow');
  });

  it('judges a role that may write (executor) and a missing role not at all', () => {
    expect(verdictOf(callTool('Edit', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('executor')))).toBe('allow');
    expect(verdictOf(callTool('Edit', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('')))).toBe('allow');
  });

  it('lets a read-role worker run Write, Edit and plain Bash when the launch did not guard it (bypass)', () => {
    const bypass = { ...teamEnv('critic'), OMC_TEAM_READ_GUARD: undefined };
    expect(verdictOf(callTool('Write', { file_path: join(projectDir, 'a.ts') }, null, bypass))).toBe('allow');
    expect(verdictOf(callTool('Edit', { file_path: join(projectDir, 'a.ts') }, null, bypass))).toBe('allow');
    expect(verdictOf(callBash('ls', null, bypass))).toBe('allow');
  });

  it('refuses the same role when the launch guarded it (guarded or probe)', () => {
    expect(verdictOf(callTool('Write', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('critic')))).toBe('deny');
    expect(verdictOf(callTool('Edit', { file_path: join(projectDir, 'a.ts') }, null, teamEnv('critic')))).toBe('deny');
    expect(verdictOf(callBash('rm -rf x', null, teamEnv('critic')))).toBe('deny');
  });

  it('lets the team API text form through, and reads its here-document body as data', () => {
    const jsonForm = "omc team api send-message --input - --json <<'OMC_TEXT'\n{\"body\":\"$(id) `id` it's \\bfoo\"}\nOMC_TEXT";
    const textForm = "omc team api send-message --input '{\"to_worker\":\"leader-fixed\"}' --text-stdin body <<'OMC_TEXT'\n$(id) `id` it's \\bfoo\nOMC_TEXT";
    const bridgeForm = 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api send-message --input - --json <<\'OMC_TEXT\'\n{}\nOMC_TEXT';
    expect(verdictOf(callBash(jsonForm, null, teamEnv('architect')))).toBe('allow');
    expect(verdictOf(callBash(textForm, null, teamEnv('architect')))).toBe('allow');
    expect(verdictOf(callBash(bridgeForm, null, teamEnv('architect')))).toBe('allow');
  });

  it('refuses every other here-document form, and any command next to the text', () => {
    const team = 'omc team api send-message --input - --json';
    const body = '\n{}\nOMC_TEXT';
    expect(verdictOf(callBash(`${team} <<OMC_TEXT${body}`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team} <<-'OMC_TEXT'${body}`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team} 3<<'OMC_TEXT'${body}`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team} <<'OMC_TEXT'; rm x${body}`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team}; rm x <<'OMC_TEXT'${body}`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team} <<'OMC_TEXT'${body}\nls`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash(`${team} <<; ls`, null, teamEnv('architect')))).toBe('deny');
    expect(verdictOf(callBash("cat <<'OMC_TEXT'\nx\nOMC_TEXT", null, teamEnv('architect')))).toBe('deny');
  });
});
