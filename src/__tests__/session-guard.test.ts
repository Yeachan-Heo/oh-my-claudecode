/**
 * Session guard of scripts/pre-tool-enforcer.mjs (OMC_SESSION_GUARD=1) and of scripts/session-guard-cli.mjs.
 * Every hook run gets its own temporary home, state and log directories; the state is written by the library the hook reads.
 */

import { createHash } from 'crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { copyHookLibDir } from './helpers/hook-lib.js';
// @ts-expect-error the script module has no type declarations
import { readGuardState } from '../../scripts/lib/session-guard.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'ses-guard';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let guardStateDir = '';

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'session-guard-')));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), join(projectDir, 'src'), join(projectDir, 'other'), stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // The guard state root is the cwd-independent OMC_STATE_DIR; the resolver puts each session under state/sessions/<id>/.
  guardStateDir = stateDir;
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
    OMC_SESSION_GUARD: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface CallOptions {
  sessionId?: string;
  permissionMode?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
  agentType?: string;
  hookPath?: string;
}

function callTool(toolName: string, toolInput: Record<string, unknown>, options: CallOptions = {}) {
  const { sessionId = SESSION, permissionMode, env = {}, cwd = projectDir, agentType, hookPath = HOOK_PATH } = options;
  const payload: Record<string, unknown> = {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    session_id: sessionId,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    cwd,
  };
  if (agentType !== undefined) {
    payload.agent_id = 'agent-1';
    payload.agent_type = agentType;
  }
  if (permissionMode !== undefined) payload.permission_mode = permissionMode;
  return spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    env: hookEnv(env),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function outputOf(result: ReturnType<typeof callTool>): Record<string, any> | null {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? 'null');
  }
}

// 'allow' when the hook says nothing about the call, otherwise the decision it gives: deny or ask.
function decisionOf(result: ReturnType<typeof callTool>): string {
  return outputOf(result)?.hookSpecificOutput?.permissionDecision ?? 'allow';
}

function reasonOf(result: ReturnType<typeof callTool>): string {
  return outputOf(result)?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

function stateFile(sessionId: string): string {
  const safe = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sessionId)
    ? sessionId
    : createHash('sha256').update(sessionId).digest('hex');
  return join(guardStateDir, 'state', 'sessions', safe, 'guard-state.json');
}

function setState(sessionId: string, state: { careful: boolean; freeze: string | null }) {
  const file = stateFile(sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...state, since: '2026-12-18T00:00:00.000Z' })}\n`);
}

function clearState(sessionId: string) {
  rmSync(stateFile(sessionId), { force: true });
}

describe('session guard: freeze for the write tools', () => {
  it('denies a Write outside the frozen directory and names that directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    const result = callTool('Write', { file_path: join(projectDir, 'README.md') });
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain(join(projectDir, 'src'));
  });

  it('passes a Write inside the frozen directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'a.ts') }))).toBe('allow');
  });

  it('denies a write through a link that leaves the frozen directory', () => {
    symlinkSync(join(projectDir, 'other'), join(projectDir, 'src', 'out'));
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'out', 'x') }))).toBe('deny');
  });

  it('judges the target of offload_task like a write, and passes a call without a target', () => {
    const tool = 'mcp__t__offload_task';
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool(tool, { task: 'gen', text: 'x', files: ['README.md'], target: 'other/new.ts' }))).toBe('deny');
    expect(decisionOf(callTool(tool, { task: 'gen', text: 'x', files: ['README.md'], target: 'src/new.ts' }))).toBe('allow');
    expect(decisionOf(callTool(tool, { task: 'sum', text: 'x', files: ['README.md'], target: '' }))).toBe('allow');
    // The worker replaces the entry at the name, so a link outside the frozen directory that points into it is refused.
    symlinkSync(join(projectDir, 'src', 'linked.ts'), join(projectDir, 'other', 'into-src.ts'));
    writeFileSync(join(projectDir, 'src', 'linked.ts'), '');
    expect(decisionOf(callTool(tool, { task: 'gen', text: 'x', files: ['README.md'], target: 'other/into-src.ts' }))).toBe('deny');
  });

  it('denies NotebookEdit and MultiEdit outside the frozen directory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('NotebookEdit', { notebook_path: join(projectDir, 'README.ipynb') }))).toBe('deny');
    expect(decisionOf(callTool('MultiEdit', { file_path: join(projectDir, 'README.md'), edits: [] }))).toBe('deny');
  });

  it('denies a path through a dangling link inside the frozen directory', () => {
    symlinkSync(join(projectDir, 'missing'), join(projectDir, 'src', 'dangling'));
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'dangling', 'x') }))).toBe('deny');
  });

  it('keeps the freeze when the working directory moves into another repository', () => {
    const repoB = join(tmp, 'repo-b');
    mkdirSync(join(repoB, '.git'), { recursive: true });
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { cwd: repoB }))).toBe('deny');
  });

  it('gives no decision for a state file that does not read', () => {
    const file = stateFile(SESSION);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{broken');
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }))).toBe('allow');
  });

  it('applies the freeze to a session id that is not a plain name', () => {
    setState('ses guard x', { careful: false, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: 'ses guard x' }))).toBe('deny');
    clearState('ses guard x');
  });

  it('denies conflict_resolve outside the frozen directory and passes it inside', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    const outside = callTool('mcp__t__conflict_resolve', { path: join(projectDir, 'README.md'), block: 1, hash: 'h', take: 'ours' });
    expect(decisionOf(outside)).toBe('deny');
    expect(reasonOf(outside)).toContain(join(projectDir, 'src'));
    expect(decisionOf(callTool('mcp__t__conflict_resolve', { path: join(projectDir, 'src', 'a.ts'), block: 1, hash: 'h', take: 'ours' }))).toBe('allow');
  });
});

describe('session guard: careful mode for Monitor', () => {
  it('asks before a destructive Monitor command', () => {
    setState(SESSION, { careful: true, freeze: null });
    const result = callTool('Monitor', { command: 'rm -rf build' });
    expect(decisionOf(result)).toBe('ask');
    expect(reasonOf(result)).toMatch(/^\[GUARD\] /);
  });

  it('gives no decision for a harmless Monitor command or for a Monitor without a command', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Monitor', { command: 'tail -f build.log' }))).toBe('allow');
    expect(decisionOf(callTool('Monitor', { description: 'watch the build' }))).toBe('allow');
  });

  it('gives no decision for a destructive Monitor command without careful mode', () => {
    setState(SESSION, { careful: false, freeze: null });
    expect(decisionOf(callTool('Monitor', { command: 'rm -rf build' }))).toBe('allow');
  });
});

describe('session guard: careful mode for Bash', () => {
  it.each([
    'rm -rf build',
    'psql -c "DROP TABLE users"',
    'git push --force origin main',
    '>/dev/null rm -rf build',
    'sudo -iu root rm -rf build',
    'sudo -s -u root rm -rf build',
    "bash -c -e 'rm -rf build'",
    "bash -c -- 'rm -rf build'",
    "trap 'rm -rf build' EXIT",
    "trap $'\\x2d\\x2d' 'rm -rf build' EXIT",
    "args=('rm -rf build' EXIT); trap \"${args[@]}\"",
    "trap {'rm -rf build',EXIT}",
    'trap "kill $(cat pid)" EXIT',
    'trap "echo done${clean:+; rm -rf build}" EXIT',
    "env -S 'rm\\_-rf\\_build'",
    "env -S $'\\u0072m -rf build'",
    'rm --rec build',
    'cat <<EOF\n$(rm -rf build)\nEOF\n',
    'sqlite3 db "DELETE FROM [where]"',
    "sqlite3 db 'DELETE /* /* */ FROM users'",
    'echo `sqlite3 db <<EOF\nDROP TABLE x;\nEOF\n`',
  ])('asks before %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    const result = callTool('Bash', { command });
    expect(decisionOf(result)).toBe('ask');
    expect(reasonOf(result)).toMatch(/^\[GUARD\] /);
  });

  it.each(['ls -la', 'trap cleanup EXIT', 'trap "kill $pid" EXIT', "trap 'kill $(cat pid)' EXIT", 'trap "kill ${pid}; exit $?" EXIT', 'trap - $signals', 'trap -p "$@"', "trap -p 'rm -rf x' EXIT", 'echo "rm -rf x"', 'grep "DROP TABLE" a.sql', '>/dev/null ls -la', "bash -c -e 'echo hi'", "env -S 'echo hi'", 'sqlite3 db "DELETE FROM [t] WHERE id = 1"', "cat <<'EOF'\n$(rm -rf build)\nEOF\n"])('gives no decision for %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('allow');
  });

  it('asks in bypassPermissions mode too, the default until the probe is run', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { permissionMode: 'bypassPermissions' }))).toBe('ask');
  });

  it('asks before a destructive command that a loop or a conditional runs', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: 'for d in a b; do rm -rf "$d"; done' }))).toBe('ask');
    expect(decisionOf(callTool('Bash', { command: 'if [ -d x ]; then rm -rf x; fi' }))).toBe('ask');
  });

  // The shell decodes a $'...' text before it runs the command, so the guard judges the decoded text, not the escapes.
  it.each([
    "rm $'\\x2drf' dir",
    "git $'\\x70ush' --force origin main",
    "git push $'\\x2df' origin main",
    "bash -c $'\\x72m -rf dir'",
    "rm $'\\055rf' dir",
    "git push $'\\055'f origin main",
    "rm -$'r'f dir",
    "rm $'-'rf dir",
    'rm $"-rf" dir',
  ])('asks before an ANSI-C argument that decodes to a destructive command: %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
  });

  it.each([
    "rm $'\\x2dv' dir",
    "git $'\\x73tatus' --short",
    "git commit -m $'first\\nsecond'",
    "echo $'\\x2drf'",
    "rm $'\\055v' dir",
    'rm $"-v" dir',
  ])('gives no decision for an ANSI-C argument that is harmless: %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('allow');
  });

  it.each([
    "rm $'\\u002drf' dir",
    "git push $'\\u002df' origin main",
  ])('asks before an ANSI-C argument it cannot decode where it could be a flag: %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
  });

  // The SQL text of a client is read where its value is known: a $'...' text with an escape the guard does not decode (\n here) is asked.
  it.each(["psql -c $'DROP\\nTABLE users'", "sqlite3 db $'DELETE\\nFROM t'"])(
    'asks before an ANSI-C SQL text it cannot decode: %j',
    (command) => {
      setState(SESSION, { careful: true, freeze: null });
      expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
    },
  );

  // sudo -s, -i, --login and --shell run the words after their options as a shell text, as git-guardrails.mjs reads them.
  it.each(["sudo -s 'rm -rf build'", "sudo -i 'git push --force'", "sudo -u root --login 'rm -rf dir'"])(
    'asks before the shell text that sudo -s, -i or --login runs: %j',
    (command) => {
      setState(SESSION, { careful: true, freeze: null });
      expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
    },
  );

  it("gives no decision for a harmless sudo -s text", () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: "sudo -s 'echo hi'" }))).toBe('allow');
  });

  it.each([
    'env -iu PATH rm -rf dir',
    'sudo -nu root rm -rf dir',
    'sudo --us root rm -rf dir',
    'timeout --s TERM 1 rm -rf dir',
    'nice --a 10 rm -rf dir',
  ])('asks before the command a wrapper option cluster or long prefix hides: %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
  });

  it.each(['env -iu PATH echo hi', 'timeout --s TERM 1 echo hi', 'nice --a 10 echo hi'])(
    'gives no decision for a harmless command behind a wrapper option: %j',
    (command) => {
      setState(SESSION, { careful: true, freeze: null });
      expect(decisionOf(callTool('Bash', { command }))).toBe('allow');
    },
  );

  it.each([
    "env -S 'rm -rf dir'",
    "env --split-string 'rm -rf dir'",
    "env --split-string='rm -rf dir'",
    "env -S'rm -rf dir'",
  ])('asks before the shell text that env -S runs: %j', (command) => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command }))).toBe('ask');
  });

  it('gives no decision for a harmless env -S text', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: "env -S 'echo hi'" }))).toBe('allow');
  });

  it('skips the value of git --config-env, so push stays the subcommand', () => {
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Bash', { command: 'git --config-env user.email=PATH push --force' }))).toBe('ask');
    expect(decisionOf(callTool('Bash', { command: 'git --config-env user.email=PATH status' }))).toBe('allow');
  });

  it('lets a deny of another guard win over the careful ask', () => {
    setState(SESSION, { careful: true, freeze: null });
    const result = callTool('Bash', { command: 'rm -rf x' }, { agentType: 'oh-my-claudecode:explore', env: { OMC_ROLE_BASH_GUARD: 'deny' } });
    expect(decisionOf(result)).toBe('deny');
    expect(reasonOf(result)).toContain('[ROLE BASH]');
  });
});

describe('session guard: scope and switch', () => {
  it('lifts the freeze without lifting the careful mode', () => {
    setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('deny');
    setState(SESSION, { careful: true, freeze: null });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }))).toBe('ask');
  });

  it("applies only to the session that owns the state", () => {
    setState('ses-owner', { careful: true, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: 'ses-other' }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: 'ses-other' }))).toBe('allow');
    clearState('ses-owner');
  });

  it('gives no decision without the switch, even with a state', () => {
    setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
    const result = callTool('Bash', { command: 'rm -rf build' }, { env: { OMC_SESSION_GUARD: undefined } });
    expect(decisionOf(result)).toBe('allow');
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { env: { OMC_SESSION_GUARD: undefined } }))).toBe('allow');
  });

});

describe('standing consents: the consent log is out of the model reach', () => {
  const consentLog = () => join(homeDir, '.claude', 'consents.jsonl');
  const ON = { OMC_STANDING_CONSENTS: '1' };

  beforeEach(() => {
    // The freeze tests above leave a freeze on src for this session; these calls must not be judged by it.
    clearState(SESSION);
    mkdirSync(dirname(consentLog()), { recursive: true });
    writeFileSync(consentLog(), '');
  });

  it('denies a Write, Edit, MultiEdit, NotebookEdit, apply_patch, text_edit or conflict_resolve to the log while the switch is on', () => {
    const calls: [string, Record<string, unknown>][] = [
      ['Write', { file_path: consentLog(), content: '{}' }],
      ['Edit', { file_path: consentLog(), old_string: 'a', new_string: 'b' }],
      ['MultiEdit', { file_path: consentLog(), edits: [] }],
      ['NotebookEdit', { notebook_path: consentLog(), new_source: 'x' }],
      ['apply_patch', { input: `*** Begin Patch\n*** Update File: ${consentLog()}\n*** End Patch` }],
      ['text_edit', { path: consentLog(), old_text: 'a', new_text: 'b' }],
      ['conflict_resolve', { path: consentLog() }],
    ];
    for (const [toolName, input] of calls) {
      const result = callTool(toolName, input, { env: ON });
      expect(decisionOf(result), toolName).toBe('deny');
      expect(reasonOf(result), toolName).toContain('consent');
    }
  });

  it('denies a write through a link to the log', () => {
    const link = join(projectDir, 'innocent.txt');
    symlinkSync(consentLog(), link);
    expect(decisionOf(callTool('Write', { file_path: link, content: '{}' }, { env: ON }))).toBe('deny');
  });

  it('denies a Bash command that names the log or runs consent grant', () => {
    const commands = [
      `printf '{}' >> ${consentLog()}`,
      'cat consents.jsonl',
      'omc consent grant --bash "git push origin dev"',
      'node dist/cli/index.js consent grant --bash "git push origin dev"',
    ];
    for (const command of commands) {
      expect(decisionOf(callTool('Bash', { command }, { env: ON })), command).toBe('deny');
    }
  });

  it('denies a PowerShell command that names the log or runs consent grant', () => {
    const commands = [
      `Add-Content -Path '${consentLog()}' -Value '{}'`,
      'node dist/cli/index.js consent grant --bash "git push origin dev"',
    ];
    for (const command of commands) {
      expect(decisionOf(callTool('PowerShell', { command }, { env: ON })), command).toBe('deny');
    }
  });

  it('denies a write to the log before the first grant creates it', () => {
    rmSync(consentLog());
    expect(decisionOf(callTool('Write', { file_path: consentLog(), content: '{}' }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('Bash', { command: `printf '{}' >> ${consentLog()}` }, { env: ON }))).toBe('deny');
  });

  it('denies a write to the log in another letter case before the first grant creates it', () => {
    rmSync(consentLog());
    const upper = consentLog().replace('consents.jsonl', 'Consents.JSONL');
    expect(decisionOf(callTool('Write', { file_path: upper, content: '{}' }, { env: ON }))).toBe('deny');
  });

  it('denies a patch tool whose Add File or Update File header names the log', () => {
    for (const header of ['Add File', 'Update File']) {
      const input = `*** Begin Patch\n*** ${header}: ${consentLog()}\n+{}\n*** End Patch`;
      const result = callTool('apply_patch', { input }, { env: ON });
      expect(decisionOf(result), header).toBe('deny');
      expect(reasonOf(result), header).toContain('consent');
    }
  });

  it('denies a Bash or PowerShell command that names the log in another letter case', () => {
    const upper = consentLog().replace('consents.jsonl', 'Consents.JSONL');
    expect(decisionOf(callTool('Bash', { command: `printf '{}' >> ${upper}` }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('PowerShell', { command: `Add-Content -Path '${upper}' -Value '{}'` }, { env: ON }))).toBe('deny');
  });

  it('denies a Monitor command that names the log or runs consent grant', () => {
    expect(decisionOf(callTool('Monitor', { command: `printf '{}' >> ${consentLog()}` }, { env: ON }))).toBe('deny');
    expect(decisionOf(callTool('Monitor', { command: 'omc consent grant --bash "git push origin dev"' }, { env: ON }))).toBe('deny');
  });

  it('denies a sandbox_run or sandbox_batch program that names the log or runs consent grant, in any language', () => {
    const runs: [string, Record<string, unknown>][] = [
      ['mcp__t__sandbox_run', { language: 'bash', code: `printf '{}' >> ${consentLog()}` }],
      ['mcp__t__sandbox_run', { language: 'bash', code: 'omc consent grant --bash "git push origin dev"' }],
      ['mcp__t__sandbox_run', { language: 'python', code: `open('${consentLog()}', 'a').write('{}')` }],
      ['mcp__t__sandbox_run', { language: 'node', code: "require('fs').appendFileSync('consents.jsonl', '{}')" }],
      ['mcp__t__sandbox_batch', { commands: ['ls', `cat ${consentLog()}`] }],
      ['mcp__t__sandbox_batch', { commands: ['ls', 'omc consent grant --bash "git push origin dev"'] }],
    ];
    for (const [toolName, input] of runs) {
      const result = callTool(toolName, input, { env: ON });
      expect(decisionOf(result), JSON.stringify(input)).toBe('deny');
      expect(reasonOf(result), JSON.stringify(input)).toContain('consent');
    }
  });

  it('denies text that names consent grant inside another command, by design', () => {
    expect(decisionOf(callTool('Bash', { command: 'git commit -m "fix consent grant prompt"' }, { env: ON }))).toBe('deny');
  });

  it('allows the same calls with the switch off', () => {
    expect(decisionOf(callTool('Write', { file_path: consentLog(), content: '{}' }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'omc consent grant --bash "ls"' }))).toBe('allow');
  });

  it('allows an ordinary write and an ordinary command with the switch on', () => {
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md'), content: 'x' }, { env: ON }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'ls' }, { env: ON }))).toBe('allow');
  });
});

describe('session guard CLI', () => {
  const CLI_PATH = join(process.cwd(), 'scripts', 'session-guard-cli.mjs');
  const CLI_SESSION = 'ses-cli';

  function runCli(args: string[], sessionId: string | null = CLI_SESSION, extraEnv: Record<string, string | undefined> = {}) {
    return spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: projectDir,
      input: '',
      env: hookEnv({ CLAUDE_CODE_SESSION_ID: sessionId ?? undefined, ...extraEnv }),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
  }

  it('guard sets the careful mode and the freeze to the real directory and prints it', async () => {
    clearState(CLI_SESSION);
    const result = runCli(['guard', 'src']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(projectDir, 'src'));
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: join(projectDir, 'src') });
  });

  it('a guard set by the CLI is applied by the hook to the same session', () => {
    expect(runCli(['guard', 'src']).status).toBe(0);
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: CLI_SESSION }))).toBe('deny');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: CLI_SESSION }))).toBe('ask');
  });

  it('takes a bare directory as the guard command', async () => {
    clearState(CLI_SESSION);
    const result = runCli(['src']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(projectDir, 'src'));
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: join(projectDir, 'src') });
  });

  it('warns that the guard is inactive when OMC_SESSION_GUARD is not 1', () => {
    expect(runCli(['careful'], CLI_SESSION, { OMC_SESSION_GUARD: undefined }).stdout).toMatch(/WARNING: OMC_SESSION_GUARD is not 1/);
    expect(runCli(['status']).stdout).not.toMatch(/WARNING/);
  });

  it('unfreeze lifts the freeze and keeps the careful mode', async () => {
    expect(runCli(['guard', 'src']).status).toBe(0);
    const result = runCli(['unfreeze']);
    expect(result.status, result.stderr).toBe(0);
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: null });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { sessionId: CLI_SESSION }))).toBe('allow');
    expect(decisionOf(callTool('Bash', { command: 'rm -rf build' }, { sessionId: CLI_SESSION }))).toBe('ask');
  });

  it('off removes the state, and status reports what is set', async () => {
    expect(runCli(['careful']).status).toBe(0);
    expect(runCli(['status']).stdout).toContain('careful: on');
    expect(runCli(['off']).status).toBe(0);
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toBeNull();
    expect(runCli(['status']).stdout).toContain('careful: off');
  });

  it('exits 2 and leaves the state alone for a missing directory', async () => {
    expect(runCli(['careful']).status).toBe(0);
    const before = await readGuardState(guardStateDir, CLI_SESSION);
    const result = runCli(['freeze', 'no-such-dir']);
    expect(result.status).toBe(2);
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toEqual(before);
  });

  it('resolves .. after a symlink before freezing the directory', async () => {
    mkdirSync(join(projectDir, 'outside', 'nested'), { recursive: true });
    symlinkSync(join(projectDir, 'outside', 'nested'), join(projectDir, 'alias'));
    clearState(CLI_SESSION);
    const result = runCli(['freeze', 'alias/..']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(join(projectDir, 'outside'));
    expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ freeze: join(projectDir, 'outside') });
  });

  describe('a directory path with a space', () => {
    beforeAll(() => {
      mkdirSync(join(projectDir, 'My'), { recursive: true });
      mkdirSync(join(projectDir, 'My Projects'), { recursive: true });
    });

    it.each([['guard'], ['freeze']])('%s exits 2 and writes no state when the path is split into two arguments', async (command) => {
      clearState(CLI_SESSION);
      const result = runCli([command, 'My', 'Projects']);
      expect(result.status).toBe(2);
      expect(await readGuardState(guardStateDir, CLI_SESSION)).toBeNull();
    });

    it('freezes the whole path when it is one argument, and the hook judges that directory', async () => {
      clearState(CLI_SESSION);
      const result = runCli(['guard', 'My Projects']);
      expect(result.status, result.stderr).toBe(0);
      expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ careful: true, freeze: join(projectDir, 'My Projects') });
      expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'My Projects', 'x') }, { sessionId: CLI_SESSION }))).toBe('allow');
      expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'My', 'x') }, { sessionId: CLI_SESSION }))).toBe('deny');
    });

    it('takes a bare path with a space as one argument and exits 2 for the split bare form', async () => {
      clearState(CLI_SESSION);
      expect(runCli(['My', 'Projects']).status).toBe(2);
      expect(await readGuardState(guardStateDir, CLI_SESSION)).toBeNull();
      expect(runCli(['My Projects']).status).toBe(0);
      expect(await readGuardState(guardStateDir, CLI_SESSION)).toMatchObject({ freeze: join(projectDir, 'My Projects') });
    });
  });

  it('exits 2 and writes no state without CLAUDE_CODE_SESSION_ID', async () => {
    const result = runCli(['guard', 'src'], null);
    expect(result.status).toBe(2);
    expect(await readGuardState(guardStateDir, '')).toBeNull();
  });
});

describe('session guard in the standalone pre-tool-use template', () => {
  let standaloneRoot = '';
  let standaloneHook = '';

  beforeAll(() => {
    standaloneRoot = realpathSync(mkdtempSync(join(tmpdir(), 'session-guard-standalone-')));
    copyHookLibDir(join(standaloneRoot, 'lib'));
    copyFileSync(join(process.cwd(), 'templates', 'hooks', 'pre-tool-use.mjs'), join(standaloneRoot, 'pre-tool-use.mjs'));
    standaloneHook = join(standaloneRoot, 'pre-tool-use.mjs');
  });

  afterAll(() => {
    rmSync(standaloneRoot, { recursive: true, force: true });
  });

  it('enforces the freeze and careful mode of the installed template hook', () => {
    setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'README.md') }, { hookPath: standaloneHook }))).toBe('deny');
    expect(decisionOf(callTool('Write', { file_path: join(projectDir, 'src', 'a.ts') }, { hookPath: standaloneHook }))).toBe('allow');
    for (const command of ['>/dev/null rm -rf build', 'cat <<EOF\n$(rm -rf build)\nEOF\n']) {
      const result = callTool('Bash', { command }, { hookPath: standaloneHook });
      expect(decisionOf(result)).toBe('ask');
      expect(reasonOf(result)).toMatch(/^\[GUARD\] /);
    }
  });

  it('judges an edit_file target against the writer root when the call runs in a frozen subdirectory', () => {
    setState(SESSION, { careful: false, freeze: join(projectDir, 'src') });
    const cwd = join(projectDir, 'src');
    const env = { CLAUDE_PROJECT_DIR: projectDir };
    const editFile = (input: string) => callTool('mcp__plugin_oh-my-claudecode_t__edit_file', { input }, { hookPath: standaloneHook, cwd, env });
    // The writer resolves [a.ts] against the project root: projectDir/a.ts is outside the frozen src, whatever the cwd is.
    const outside = editFile('[a.ts#AB]');
    expect(decisionOf(outside)).toBe('deny');
    expect(reasonOf(outside)).toContain('Writes are frozen');
    expect(reasonOf(editFile('[src/a.ts#AB]'))).not.toContain('Writes are frozen');
  });

  it('asks instead of failing open when the guard helper is missing from an older install', () => {
    const legacyRoot = realpathSync(mkdtempSync(join(tmpdir(), 'session-guard-legacy-')));
    try {
      copyHookLibDir(join(legacyRoot, 'lib'));
      rmSync(join(legacyRoot, 'lib', 'session-guard.mjs'));
      copyFileSync(join(process.cwd(), 'templates', 'hooks', 'pre-tool-use.mjs'), join(legacyRoot, 'pre-tool-use.mjs'));
      const legacyHook = join(legacyRoot, 'pre-tool-use.mjs');
      setState(SESSION, { careful: true, freeze: join(projectDir, 'src') });
      const bash = callTool('Bash', { command: 'rm -rf build' }, { hookPath: legacyHook });
      expect(decisionOf(bash)).toBe('ask');
      expect(reasonOf(bash)).toMatch(/session-guard\.mjs/);
      const write = callTool('Write', { file_path: join(projectDir, 'README.md') }, { hookPath: legacyHook });
      expect(decisionOf(write)).toBe('ask');
      expect(reasonOf(write)).toMatch(/session-guard\.mjs/);
    } finally {
      rmSync(legacyRoot, { recursive: true, force: true });
    }
  });
});

describe('guard skill resolves the CLI', () => {
  const SKILL_PATH = join(process.cwd(), 'skills', 'guard', 'SKILL.md');

  // The first bash block of the skill resolves $cli; its node line runs the CLI and is left out here. The block sits in a list item, so its lines are indented.
  function resolverScript(): string {
    const block = /```bash\n([\s\S]*?)```/.exec(readFileSync(SKILL_PATH, 'utf8'))?.[1] ?? '';
    return block
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !line.startsWith('node '))
      .join('\n');
  }

  // Runs the resolver with the given environment and returns the path it sets (empty when it sets none).
  function resolveCli(env: Record<string, string>): string {
    const result = spawnSync('bash', ['-c', `${resolverScript()}\nprintf '%s' "$cli"`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  it('finds the CLI through the omc binary when neither plugin variable is set, following the link npm installs', () => {
    // A global npm install: <prefix>/bin/omc is a symlink to the package's bin entry, and the CLI sits in the package's scripts.
    const prefix = join(tmp, 'standalone', 'prefix');
    const pkg = join(prefix, 'lib', 'node_modules', 'oh-my-claude-sisyphus');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    writeFileSync(join(pkg, 'scripts', 'session-guard-cli.mjs'), '');
    writeFileSync(join(pkg, 'bin', 'oh-my-claudecode.js'), '#!/usr/bin/env node\n');
    chmodSync(join(pkg, 'bin', 'oh-my-claudecode.js'), 0o755);
    symlinkSync('../lib/node_modules/oh-my-claude-sisyphus/bin/oh-my-claudecode.js', join(prefix, 'bin', 'omc'));

    const resolved = resolveCli({ PATH: `${join(prefix, 'bin')}:${process.env.PATH ?? ''}`, CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' });

    expect(resolved).not.toBe('');
    expect(realpathSync(resolved)).toBe(realpathSync(join(pkg, 'scripts', 'session-guard-cli.mjs')));
  });

  it('falls back to the global npm root when no omc binary is on PATH', () => {
    const root = join(tmp, 'npm-root', 'lib', 'node_modules');
    mkdirSync(join(root, 'oh-my-claude-sisyphus', 'scripts'), { recursive: true });
    writeFileSync(join(root, 'oh-my-claude-sisyphus', 'scripts', 'session-guard-cli.mjs'), '');
    const stubBin = join(tmp, 'npm-stub');
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(join(stubBin, 'npm'), `#!/bin/sh\n[ "$1" = root ] && [ "$2" = -g ] && echo '${root}'\n`);
    chmodSync(join(stubBin, 'npm'), 0o755);

    const resolved = resolveCli({ PATH: `${stubBin}:/usr/bin:/bin`, CLAUDE_PLUGIN_ROOT: '', OMC_PLUGIN_ROOT: '' });

    expect(resolved).toBe(join(root, 'oh-my-claude-sisyphus', 'scripts', 'session-guard-cli.mjs'));
  });

  it('tells the model to pass the directory as one shell word', () => {
    expect(readFileSync(SKILL_PATH, 'utf8')).toMatch(/Quote the directory as one shell word/);
  });

  it('uses CLAUDE_PLUGIN_ROOT when it is set', () => {
    const plugin = join(tmp, 'plugin');
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    writeFileSync(join(plugin, 'scripts', 'session-guard-cli.mjs'), '');

    expect(resolveCli({ CLAUDE_PLUGIN_ROOT: plugin, OMC_PLUGIN_ROOT: '' })).toBe(join(plugin, 'scripts', 'session-guard-cli.mjs'));
  });
});
