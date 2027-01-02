import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// Replays the default hook sequence for a realistic coding turn and bounds the characters that reach the model.
// The verifier used to repeat the same success advisories on every Edit and on every Read after the tenth, so the
// accumulated context grew linearly with the session. This replay catches that regression without depending on
// any opt-in switch.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOKS = (JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
  hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type?: string; command?: string; args?: string[]; timeout?: number; if?: string; async?: boolean }> }>>;
}).hooks;

const VERIFIER_ARGS = (HOOKS.PostToolUse ?? [])
  .flatMap(group => group.hooks)
  .find(hook => hook.command === 'node' && (hook.args ?? []).some(arg => arg.endsWith('post-tool-verifier.mjs')))?.args ?? [];

const SESSION_START_ARGS = (HOOKS.SessionStart ?? [])
  .flatMap(group => group.hooks)
  .find(hook => hook.command === 'node' && (hook.args ?? []).some(arg => arg.endsWith('session-start.mjs')))?.args ?? [];

const TEMP_DIRS: string[] = [];
afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

interface HookCall {
  event: string;
  script: string;
  text: string;
  chars: number;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function makeProject(git = true): string {
  const root = tempDir('omc-hook-budget-');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }));
  writeFileSync(join(root, 'README.md'), '# Demo project\n\nA small demo service used to replay the default OMC hooks.\n');
  writeFileSync(join(root, 'AGENTS.md'), '# Agent notes\n\nWork in small patches and run the tests after each change.\n');
  writeFileSync(join(root, 'src', 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(join(root, 'src', 'app.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './app.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n");
  if (git) execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'pipe' });
  return root;
}

function matcherMatches(matcher: string | undefined, toolName: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  if (!toolName) return false;
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return matcher === toolName;
  }
}

function ifMatches(condition: string | undefined, toolName: string | undefined, toolInput: Record<string, unknown>): boolean {
  if (!condition) return true;
  const match = /^([A-Za-z0-9_]+)\((.*)\)$/.exec(condition);
  if (!match) return true;
  const [, name, pattern] = match;
  if (name !== toolName) return false;
  const target = name === 'Bash' ? String(toolInput.command ?? '') : JSON.stringify(toolInput);
  const regex = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  return regex.test(target);
}

function modelFacingText(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return '';
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, any>;
  } catch {
    return trimmed;
  }
  const parts: string[] = [];
  const specific = parsed.hookSpecificOutput;
  if (specific && typeof specific === 'object') {
    if (typeof specific.additionalContext === 'string') parts.push(specific.additionalContext);
    if (typeof specific.permissionDecisionReason === 'string') parts.push(specific.permissionDecisionReason);
    if (specific.updatedToolOutput !== undefined) parts.push(JSON.stringify(specific.updatedToolOutput));
  }
  if (parsed.decision === 'block' && typeof parsed.reason === 'string') parts.push(parsed.reason);
  return parts.join('\n');
}

/**
 * A hook that runs past its limit fails the run here instead of as a missing advisory later. Two signals: spawnSync's own
 * ETIMEDOUT, and the "timed out" line that run.cjs writes to stderr. run.cjs writes that line for a UserPromptSubmit hook only
 * with OMC_DEBUG_HOOKS=1 (or OMC_DEBUG=1 or true); without it such a timeout is silent and fails open.
 */
function assertNotTimedOut(label: string, result: SpawnSyncReturns<string>): void {
  const timedOut = result.error?.code === 'ETIMEDOUT' || String(result.stderr ?? '').includes('timed out');
  if (timedOut) throw new Error(`${label} timed out: ${result.stderr ?? ''} ${result.error?.message ?? ''}`);
}

/** The default run.cjs path for a UserPromptSubmit hook, with a hook that sleeps past its 1 s manifest limit. */
function slowPromptHookRun(debug: boolean): SpawnSyncReturns<string> {
  const root = tempDir('omc-hook-timeout-');
  mkdirSync(join(root, 'hooks'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}"/scripts/slow-prompt.mjs', timeout: 1 }] }] },
  }));
  writeFileSync(join(root, 'scripts', 'slow-prompt.mjs'), 'setTimeout(() => console.log("{}"), 8000);\n');
  return spawnSync('node', [join(REPO_ROOT, 'scripts', 'run.cjs'), join(root, 'scripts', 'slow-prompt.mjs')], {
    cwd: root,
    env: { ...hookEnv(root), CLAUDE_PLUGIN_ROOT: root, OMC_DEBUG: '', OMC_DEBUG_HOOKS: debug ? '1' : '' },
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'x', session_id: 'budget-timeout', cwd: root }),
    encoding: 'utf-8',
    timeout: 30_000,
  });
}

describe('assertNotTimedOut on a UserPromptSubmit hook', () => {
  it('fails the run when the hook times out and OMC_DEBUG_HOOKS=1 is set', () => {
    const result = slowPromptHookRun(true);
    expect(() => assertNotTimedOut('UserPromptSubmit slow-prompt.mjs', result)).toThrow('timed out');
  }, 60_000);

  it('sees no timeout without the debug switch: run.cjs stays silent for a UserPromptSubmit hook', () => {
    const result = slowPromptHookRun(false);
    expect(result.status).toBe(0);
    expect(() => assertNotTimedOut('UserPromptSubmit slow-prompt.mjs', result)).not.toThrow();
  }, 60_000);
});

function hookEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_QUIET: '0',
    OMC_CONTEXT_DEDUP: '',
    OMC_HOOK_BACKGROUND_CHILD: '1',
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
}

let verifierRunSequence = 0;

/** Runs only the default PostToolUse verifier, so repeated calls can share one config directory without other hooks. */
function runPostToolVerifier(
  home: string,
  project: string,
  transcript: string,
  sessionId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolResponse: unknown,
  agentId = '',
): string {
  if (VERIFIER_ARGS.length === 0) throw new Error('post-tool-verifier.mjs is not registered in hooks.json');
  const args = VERIFIER_ARGS.map(arg => arg.replaceAll('${CLAUDE_PLUGIN_ROOT}', REPO_ROOT));
  const result = spawnSync('node', args, {
    cwd: project,
    env: hookEnv(home),
    input: JSON.stringify({
      session_id: sessionId,
      transcript_path: transcript,
      cwd: project,
      hook_event_name: 'PostToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: toolResponse,
      tool_use_id: `toolu_budget_${verifierRunSequence++}`,
      ...(agentId ? { agent_id: agentId } : {}),
    }),
    encoding: 'utf-8',
    timeout: 30_000,
  });
  assertNotTimedOut('PostToolUse post-tool-verifier.mjs', result);
  if (result.status !== 0) {
    throw new Error(`PostToolUse post-tool-verifier.mjs exited ${result.status}: ${result.stderr}`);
  }
  return modelFacingText(String(result.stdout ?? ''));
}

/** Runs only the default SessionStart hook, as a compact, clear or resume start of the session. */
function runSessionStart(home: string, project: string, sessionId: string, source: string): void {
  if (SESSION_START_ARGS.length === 0) throw new Error('session-start.mjs is not registered in hooks.json');
  const args = SESSION_START_ARGS.map(arg => arg.replaceAll('${CLAUDE_PLUGIN_ROOT}', REPO_ROOT));
  const result = spawnSync('node', args, {
    cwd: project,
    env: hookEnv(home),
    input: JSON.stringify({
      session_id: sessionId,
      transcript_path: join(project, 'session.jsonl'),
      cwd: project,
      hook_event_name: 'SessionStart',
      source,
      model: 'claude-sonnet-4-5',
    }),
    encoding: 'utf-8',
    timeout: 60_000,
  });
  assertNotTimedOut('SessionStart session-start.mjs', result);
  if (result.status !== 0) {
    throw new Error(`SessionStart session-start.mjs exited ${result.status}: ${result.stderr}`);
  }
}

function editFixture(project: string, newString: string) {
  const filePath = join(project, 'src', 'app.js');
  const oldString = 'return a + b;';
  return {
    input: { file_path: filePath, old_string: oldString, new_string: newString },
    response: { filePath, oldString, newString, originalFile: readFileSync(filePath, 'utf-8'), structuredPatch: [], userModified: false },
  };
}

function readSessionStats(home: string): { sessions: Record<string, Record<string, any>> } {
  return JSON.parse(readFileSync(join(home, '.claude', '.session-stats.json'), 'utf-8')) as { sessions: Record<string, Record<string, any>> };
}

/**
 * The advisory marks a session holds, read from the mark files the hook writes (scripts/lib/advisory-marks.mjs): 'key' for the main
 * session, 'agentId:key' for a subagent, sorted. Session flags are not advisories and are left out.
 */
function advisoryMarks(home: string, sessionId: string): string[] {
  const sessionDir = join(home, '.claude', '.session-advisories', createHash('sha256').update(sessionId).digest('hex'));
  let entries: string[];
  try {
    entries = readdirSync(sessionDir);
  } catch {
    return [];
  }
  const marks: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith('m-')) continue;
    const body = JSON.parse(readFileSync(join(sessionDir, entry), 'utf-8')) as { agent: string | null; key: string };
    marks.push(body.agent ? `${body.agent}:${body.key}` : body.key);
  }
  return marks.sort();
}

function replay(calls: HookCall[], event: string, input: Record<string, unknown>, home: string, toolName?: string): void {
  // OMC_DEBUG_HOOKS=1 makes run.cjs write its timeout line for a UserPromptSubmit hook as well, where assertNotTimedOut looks for it.
  const env = { ...hookEnv(home), OMC_DEBUG_HOOKS: '1' };
  for (const group of HOOKS[event] ?? []) {
    if (!matcherMatches(group.matcher, toolName)) continue;
    for (const hook of group.hooks) {
      if (hook.type !== 'command' || hook.command !== 'node') continue;
      if (!ifMatches(hook.if, toolName, (input.tool_input as Record<string, unknown>) ?? {})) continue;
      const args = (hook.args ?? []).map(arg => arg.replaceAll('${CLAUDE_PLUGIN_ROOT}', REPO_ROOT));
      if (args.length === 0) continue;
      const script = basename(args[args.length - 1]);
      const result = spawnSync('node', args, {
        cwd: String(input.cwd),
        env,
        input: JSON.stringify(input),
        encoding: 'utf-8',
        timeout: Math.max(30_000, Math.min((hook.timeout ?? 10) * 1000, 60_000)),
      });
      assertNotTimedOut(`${event} ${script}`, result);
      if (result.status !== 0) {
        throw new Error(`${event} ${script} exited ${result.status}: ${result.stderr}`);
      }
      const text = modelFacingText(String(result.stdout ?? ''));
      calls.push({ event, script, text, chars: text.length });
    }
  }
}

describe('default hook context budget', () => {
  it('bounds the characters injected over the replayed tool sequence and repeats no verifier advisory', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-replay';
    const base = (event: string) => ({
      session_id: sessionId,
      transcript_path: transcript,
      cwd: project,
      hook_event_name: event,
    });
    const calls: HookCall[] = [];

    replay(calls, 'SessionStart', { ...base('SessionStart'), source: 'startup', model: 'claude-sonnet-4-5' }, home);

    replay(calls, 'UserPromptSubmit', {
      ...base('UserPromptSubmit'),
      prompt: 'Please fix the failing assertion in src/app.test.js and run the tests.',
    }, home);

    const readInput = { file_path: join(project, 'src', 'app.js') };
    const readResponse = {
      type: 'text',
      file: { filePath: readInput.file_path, content: readFileSync(readInput.file_path, 'utf-8'), numLines: 3, startLine: 1, totalLines: 3 },
    };
    const editInput = { file_path: join(project, 'src', 'app.js'), old_string: 'return a + b;', new_string: 'return a + b; // validated' };
    const editResponse = {
      filePath: editInput.file_path,
      oldString: editInput.old_string,
      newString: editInput.new_string,
      originalFile: readFileSync(editInput.file_path, 'utf-8'),
      structuredPatch: [],
      userModified: false,
    };
    const bashInput = { command: 'npm test', description: 'Run tests' };
    const bashResponse = { stdout: 'ok 1 - add\n', stderr: '', interrupted: false, isImage: false };
    const agentInput = { description: 'Inspect tests', prompt: 'Review src/app.test.js.', subagent_type: 'explore' };
    const agentResponse = 'Agent completed: one missing edge case found.';

    const runTool = (toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown) => {
      const toolUseId = `toolu_${toolName}_${calls.length}`;
      replay(calls, 'PreToolUse', {
        ...base('PreToolUse'), tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId,
      }, home, toolName);
      replay(calls, 'PostToolUse', {
        ...base('PostToolUse'), tool_name: toolName, tool_input: toolInput, tool_response: toolResponse, tool_use_id: toolUseId,
      }, home, toolName);
    };

    for (let i = 0; i < 12; i += 1) runTool('Read', readInput, readResponse);
    for (let i = 0; i < 4; i += 1) runTool('Edit', editInput, editResponse);
    runTool('Bash', bashInput, bashResponse);
    runTool('Agent', agentInput, agentResponse);

    replay(calls, 'Stop', { ...base('Stop'), stop_hook_active: false, last_assistant_message: 'Done.' }, home);

    const total = calls.reduce((sum, call) => sum + call.chars, 0);
    const verifier = calls.filter(call => call.script === 'post-tool-verifier.mjs').map(call => call.text);
    expect(verifier.filter(text => text.includes('Code modified.')).length).toBe(1);
    expect(verifier.filter(text => text.includes('Extensive reading')).length).toBe(1);
    expect(total).toBeLessThanOrEqual(1350);
  }, 120_000);

  it('suppresses repeated Write, TodoWrite, background Bash/Agent, Grep, and Glob advisories once per session', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-advisory-paths';
    const post = (toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown) =>
      runPostToolVerifier(home, project, transcript, sessionId, toolName, toolInput, toolResponse);
    const count = (texts: string[], marker: string) => texts.filter(text => text.includes(marker)).length;

    const writeInput = { file_path: join(project, 'src', 'created.js'), content: 'export const created = true;\n' };
    const writeResponse = { type: 'create', filePath: writeInput.file_path, content: writeInput.content, structuredPatch: [] };
    expect(count([
      post('Write', writeInput, writeResponse),
      post('Write', writeInput, writeResponse),
    ], 'File written. Test the changes')).toBe(1);

    const todoCases: ReadonlyArray<readonly [string, string]> = [
      ['Todos have been created.', 'Todo list updated. Proceed with next task'],
      ['Todo list completed.', 'Task marked complete. Continue with remaining todos'],
      ['Todo item marked in_progress.', 'Task marked in progress. Focus on completing this task'],
    ];
    for (const [response, marker] of todoCases) {
      expect(count([
        post('TodoWrite', { todos: [] }, response),
        post('TodoWrite', { todos: [] }, response),
      ], marker)).toBe(1);
    }

    const bashInput = { command: 'sleep 30', run_in_background: true };
    const bashResponse = 'Command running in background with ID: b1.';
    expect(count([
      post('Bash', bashInput, bashResponse),
      post('Bash', bashInput, bashResponse),
    ], 'Background operation detected.')).toBe(1);

    const backgroundAgentInput = { description: 'Inspect tests', prompt: 'Review the test file.', subagent_type: 'explore', run_in_background: true };
    const backgroundAgentResponse = 'Async agent launched';
    expect(count([
      post('Agent', backgroundAgentInput, backgroundAgentResponse),
      post('Agent', backgroundAgentInput, backgroundAgentResponse),
    ], 'Background task launched.')).toBe(1);

    const foregroundAgentInput = { description: 'Inspect tests', prompt: 'Review the test file.', subagent_type: 'explore' };
    const foregroundTexts: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      foregroundTexts.push(post('Agent', foregroundAgentInput, 'Agent completed: no issues found.'));
    }
    expect(count(foregroundTexts, 'Multiple tasks delegated')).toBe(1);

    const grepInput = { pattern: 'missing_symbol' };
    const grepResponse = 'No matches found.';
    expect(count([
      post('Grep', grepInput, grepResponse),
      post('Grep', grepInput, grepResponse),
    ], 'Verify pattern syntax')).toBe(1);

    const globInput = { pattern: 'missing-*.js' };
    const globResponse = 'No files found.';
    expect(count([
      post('Glob', globInput, globResponse),
      post('Glob', globInput, globResponse),
    ], 'No files matched pattern')).toBe(1);
  }, 120_000);

  it('keeps advisory suppression per session in one shared config directory', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const editInput = { file_path: join(project, 'src', 'app.js'), old_string: 'return a + b;', new_string: 'return a + b + 0;' };
    const editResponse = {
      filePath: editInput.file_path,
      oldString: editInput.old_string,
      newString: editInput.new_string,
      originalFile: readFileSync(editInput.file_path, 'utf-8'),
      structuredPatch: [],
      userModified: false,
    };
    const post = (sessionId: string) =>
      runPostToolVerifier(home, project, transcript, sessionId, 'Edit', editInput, editResponse);

    const firstSession = [post('hook-budget-session-a'), post('hook-budget-session-a')];
    const secondSession = [post('hook-budget-session-b'), post('hook-budget-session-b')];
    expect(firstSession[0]).toContain('Code modified.');
    expect(firstSession[1]).not.toContain('Code modified.');
    expect(secondSession[0]).toContain('Code modified.');
    expect(secondSession[1]).not.toContain('Code modified.');
  }, 120_000);

  it('repeats failure and dynamic verifier messages instead of suppressing them', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-dynamic';
    const otherSessionId = 'hook-budget-dynamic-other';
    const post = (toolName: string, toolInput: Record<string, unknown>, toolResponse: unknown, session = sessionId) =>
      runPostToolVerifier(home, project, transcript, session, toolName, toolInput, toolResponse);

    // The failure advisory carries no advisory key, so it repeats on every failure in every session.
    const bashInput = { command: 'npm test' };
    const bashFailure = 'Error: Exit code 1';
    for (const session of [sessionId, otherSessionId]) {
      const failures = [post('Bash', bashInput, bashFailure, session), post('Bash', bashInput, bashFailure, session)];
      expect(failures.filter(text => text.includes('Command failed. Please investigate')).length).toBe(2);
    }

    const agentInput = { description: 'Large result', prompt: 'Summarize the log.', subagent_type: 'explore', run_in_background: true };
    const truncatedResponse = 'x'.repeat(20_001);
    const dynamic = [post('Agent', agentInput, truncatedResponse), post('Agent', agentInput, truncatedResponse)];
    expect(dynamic.filter(text => text.includes('Agent result stream clipped for context safety')).length).toBe(2);

    // The dynamic answer cleared its advisory key, so the repeatable background advisory is still unclaimed.
    const laterBackground = [post('Agent', agentInput, 'Async agent launched'), post('Agent', agentInput, 'Async agent launched')];
    expect(laterBackground.filter(text => text.includes('Background task launched.')).length).toBe(1);
  }, 120_000);

  it('shows the edit advisory again after a compact start of its session in a repo', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-compact-repo';
    const edit = editFixture(project, 'return a + b; // compact repo');
    const post = () => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post()).toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    runSessionStart(home, project, sessionId, 'compact');
    expect(post()).toContain('Code modified.');
  }, 120_000);

  it('shows the edit advisory again after a compact start of its session outside a git repo', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject(false);
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-compact-norepo';
    const edit = editFixture(project, 'return a + b; // compact no repo');
    const post = () => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post()).toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    runSessionStart(home, project, sessionId, 'compact');
    expect(post()).toContain('Code modified.');
  }, 120_000);

  it('shows the edit advisory again after a clear start of its session in a repo', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-clear-repo';
    const edit = editFixture(project, 'return a + b; // clear repo');
    const post = () => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post()).toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    runSessionStart(home, project, sessionId, 'clear');
    expect(post()).toContain('Code modified.');
  }, 120_000);

  it('clears the main session advisories after a compact start and keeps a subagent advisory', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-compact-subagent';
    const edit = editFixture(project, 'return a + b; // compact subagent');
    const post = (agentId = '') => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response, agentId);

    expect(post()).toContain('Code modified.');
    expect(post('agent-a')).toContain('Code modified.');
    runSessionStart(home, project, sessionId, 'compact');

    expect(advisoryMarks(home, sessionId)).toEqual(['agent-a:edit-verify']);
    expect(post()).toContain('Code modified.');
    expect(post('agent-a')).not.toContain('Code modified.');
  }, 120_000);

  it('keeps the edit advisory suppressed after a resume start', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-resume';
    const edit = editFixture(project, 'return a + b; // resume');
    const post = () => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post()).toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    runSessionStart(home, project, sessionId, 'resume');
    expect(post()).not.toContain('Code modified.');
  }, 120_000);

  it('clears the advisory record of only the compacted session and leaves its tool counts and the other session as they were', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionA = 'hook-budget-two-a';
    const sessionB = 'hook-budget-two-b';
    const edit = editFixture(project, 'return a + b; // two sessions');
    const post = (sessionId: string) => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post(sessionA)).toContain('Code modified.');
    expect(post(sessionB)).toContain('Code modified.');
    const before = readSessionStats(home).sessions;
    runSessionStart(home, project, sessionB, 'compact');
    const after = readSessionStats(home).sessions;

    expect(after[sessionA]).toEqual(before[sessionA]);
    expect(after[sessionB].tool_counts).toEqual(before[sessionB].tool_counts);
    expect(advisoryMarks(home, sessionB)).toEqual([]);
    expect(advisoryMarks(home, sessionA)).toEqual(['edit-verify']);
    expect(post(sessionA)).not.toContain('Code modified.');
    expect(post(sessionB)).toContain('Code modified.');
  }, 120_000);

  it('shows the edit advisory once to the main session and once to each subagent of the same session', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-subagents';
    const edit = editFixture(project, 'return a + b; // subagents');
    const post = (agentId = '') => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response, agentId);

    expect(post()).toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    expect(post('agent-a')).toContain('Code modified.');
    expect(post('agent-a')).not.toContain('Code modified.');
    expect(post('agent-b')).toContain('Code modified.');
    expect(post('agent-b')).not.toContain('Code modified.');
    expect(post()).not.toContain('Code modified.');
    expect(advisoryMarks(home, sessionId)).toEqual(['agent-a:edit-verify', 'agent-b:edit-verify', 'edit-verify']);
  }, 120_000);

  it('adds the subagent summary to an Agent result and repeats it while the agents run', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-agent-summary';
    const trackingDir = join(project, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(trackingDir, { recursive: true });
    writeFileSync(join(trackingDir, 'subagent-tracking-state.json'), JSON.stringify({
      agents: [{ agent_id: 'agent-a', agent_type: 'oh-my-claudecode:explore', status: 'running' }],
      total_completed: 2,
      total_failed: 0,
    }));
    const agentInput = { description: 'Inspect tests', prompt: 'Review src/app.test.js.', subagent_type: 'explore' };
    const post = () => runPostToolVerifier(home, project, transcript, sessionId, 'Agent', agentInput, 'Agent completed: one missing edge case found.');

    expect(post()).toContain('Running: 1 [explore] | Completed: 2');
    expect(post()).toContain('Running: 1 [explore] | Completed: 2');
  }, 120_000);

  it('drops the marks of a session that leaves the statistics', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const edit = editFixture(project, 'return a + b; // evict');
    const post = (sessionId: string) => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);

    expect(post('hook-budget-evicted')).toContain('Code modified.');
    expect(advisoryMarks(home, 'hook-budget-evicted')).toEqual(['edit-verify']);

    // The evicted session becomes the oldest of 101 sessions, so the next call drops it from the statistics and its marks with it.
    const stats = readSessionStats(home);
    stats.sessions['hook-budget-evicted'].updated_at = 1;
    for (let i = 0; i < 99; i += 1) {
      stats.sessions[`hook-budget-filler-${i}`] = { tool_counts: {}, last_tool: '', total_calls: 0, started_at: 1, updated_at: 1_900_000_000 };
    }
    writeFileSync(join(home, '.claude', '.session-stats.json'), JSON.stringify(stats));

    expect(post('hook-budget-newest')).toContain('Code modified.');
    expect(readSessionStats(home).sessions['hook-budget-evicted']).toBeUndefined();
    expect(advisoryMarks(home, 'hook-budget-evicted')).toEqual([]);
  }, 120_000);

  it('removes the marks of a session idle for 30 days at a session start, once a day', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const edit = editFixture(project, 'return a + b; // sweep');
    const post = (sessionId: string) => runPostToolVerifier(home, project, transcript, sessionId, 'Edit', edit.input, edit.response);
    const dirOf = (sessionId: string) => join(home, '.claude', '.session-advisories', createHash('sha256').update(sessionId).digest('hex'));
    const idle = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);

    expect(post('hook-budget-idle')).toContain('Code modified.');
    expect(post('hook-budget-fresh')).toContain('Code modified.');
    utimesSync(dirOf('hook-budget-idle'), idle, idle);
    runSessionStart(home, project, 'hook-budget-start', 'startup');
    expect(existsSync(dirOf('hook-budget-idle'))).toBe(false);
    expect(existsSync(dirOf('hook-budget-fresh'))).toBe(true);

    // A second start on the same day sweeps nothing.
    expect(post('hook-budget-idle')).toContain('Code modified.');
    utimesSync(dirOf('hook-budget-idle'), idle, idle);
    runSessionStart(home, project, 'hook-budget-start', 'startup');
    expect(existsSync(dirOf('hook-budget-idle'))).toBe(true);
  }, 120_000);

  it('keeps the agent reminder once per session across a compact start', () => {
    const home = tempDir('omc-hook-budget-home-');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const project = makeProject();
    const transcript = join(project, 'session.jsonl');
    writeFileSync(transcript, '');
    const sessionId = 'hook-budget-reminder-compact';
    const search = () => runPostToolVerifier(home, project, transcript, sessionId, 'Grep', { pattern: 'x' }, 'src/a.ts:1: x');
    const reminder = 'can be delegated to an agent';
    const previous = process.env.OMC_AGENT_REMINDER;
    process.env.OMC_AGENT_REMINDER = '1';
    try {
      const before = Array.from({ length: 11 }, () => search());
      expect(before.filter(text => text.includes(reminder)).length).toBe(1);
      runSessionStart(home, project, sessionId, 'compact');
      const after = Array.from({ length: 12 }, () => search());
      expect(after.some(text => text.includes(reminder))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OMC_AGENT_REMINDER;
      else process.env.OMC_AGENT_REMINDER = previous;
    }
  }, 120_000);
});
