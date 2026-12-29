import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const TEMP_DIRS: string[] = [];
afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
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

function makeProject(): string {
  const root = tempDir('omc-hook-budget-');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'node --test' } }));
  writeFileSync(join(root, 'README.md'), '# Demo project\n\nA small demo service used to replay the default OMC hooks.\n');
  writeFileSync(join(root, 'AGENTS.md'), '# Agent notes\n\nWork in small patches and run the tests after each change.\n');
  writeFileSync(join(root, 'src', 'app.js'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(join(root, 'src', 'app.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './app.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n");
  execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'pipe' });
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

function replay(calls: HookCall[], event: string, input: Record<string, unknown>, home: string, toolName?: string): void {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_QUIET: '0',
    OMC_CONTEXT_DEDUP: '',
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
  };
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
  }, 60_000);
});
