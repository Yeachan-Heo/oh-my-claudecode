/**
 * Content rules (OMC_CONTENT_RULES=1) in the hooks: PreToolUse deny and remind (pre-tool-enforcer.mjs), PostToolUse
 * tool-output text (post-tool-verifier.mjs) and the Stop and SubagentStop blocks (context-guard-stop.mjs and
 * subagent-tracker.mjs stop). The hooks load the rules injector
 * from dist/ (CLAUDE_PLUGIN_ROOT, or the plugin root), so these tests need a built dist/hooks/rules-injector.
 * Every hook run gets its own temporary home, state and log directories.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawn, spawnSync } from 'child_process';

const PRE_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const POST_SCRIPT = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');
const STOP_SCRIPT = join(process.cwd(), 'scripts', 'context-guard-stop.mjs');
const SUBAGENT_TRACKER_SCRIPT = join(process.cwd(), 'scripts', 'subagent-tracker.mjs');
const SESSION = 'ses-content-rules';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let emptyPluginRoot = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'content-rules-hooks-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  emptyPluginRoot = join(tmp, 'no-dist-plugin');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir, emptyPluginRoot]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeRule(relativePath: string, frontmatter: string, body: string): void {
  const path = join(projectDir, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\n${frontmatter}\n---\n${body}\n`);
}

function resetRules(): void {
  rmSync(join(projectDir, '.omc'), { recursive: true, force: true });
  rmSync(join(projectDir, '.claude'), { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
}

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
    OMC_CONTENT_RULES: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function run(script: string, payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}, args: string[] = []) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [script, ...args], {
    input: JSON.stringify({ session_id: SESSION, cwd: projectDir, ...payload }),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  return { ...result, elapsedMs: Date.now() - started };
}

function output(result: ReturnType<typeof run>): Record<string, any> {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? '{}');
  }
}

function bash(command: string, extra: Record<string, string | undefined> = {}, payload: Record<string, unknown> = {}) {
  return run(PRE_SCRIPT, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    ...payload,
  }, extra);
}

function denyReason(result: ReturnType<typeof run>): string | undefined {
  const hook = output(result).hookSpecificOutput;
  return hook?.permissionDecision === 'deny' ? hook.permissionDecisionReason : undefined;
}

function additionalContext(result: ReturnType<typeof run>): string {
  return output(result).hookSpecificOutput?.additionalContext ?? '';
}

function contentRows(): Array<Record<string, any>> {
  const path = join(logDir, 'content-rules.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const FORCE_PUSH_RULE = [
  "condition: 'git\\s+push\\s+.*--force'",
  'action: deny',
].join('\n');

describe('content rules, PreToolUse (pre-tool-enforcer.mjs)', () => {
  beforeEach(() => resetRules());

  it('is off without OMC_CONTENT_RULES=1', () => {
    writeRule('.omc/rules/no-force-push.md', FORCE_PUSH_RULE, 'Never force push.');
    expect(denyReason(bash('git push --force origin main', { OMC_CONTENT_RULES: undefined }))).toBeUndefined();
  });

  it('denies a call whose text matches a deny rule, with the rule text in the reason', () => {
    writeRule('.omc/rules/no-force-push.md', FORCE_PUSH_RULE, 'Never force push to a shared branch.');
    expect(denyReason(bash('git push --force origin main'))).toBe(
      '[RULE .omc/rules/no-force-push.md] Never force push to a shared branch.',
    );
    expect(denyReason(bash('git push origin main'))).toBeUndefined();
  });

  it('does not read a condition from .claude/rules and logs host-loaded-dir', () => {
    writeRule('.claude/rules/no-force-push.md', FORCE_PUSH_RULE, 'Never force push.');
    expect(denyReason(bash('git push --force origin main'))).toBeUndefined();
    expect(contentRows()).toEqual([expect.objectContaining({ rule: '.claude/rules/no-force-push.md', reason: 'host-loaded-dir' })]);
  });

  it('a condition that can take exponential time is refused at load (safe-regex): the call passes, one row, the rule never runs', () => {
    writeRule('.omc/rules/slow.md', "condition: '(a+)+$'\naction: deny", 'Slow rule.');
    const text = `${'a'.repeat(40)}!`;
    const first = bash(text);
    expect(denyReason(first)).toBeUndefined();
    expect(first.elapsedMs).toBeLessThan(5000);
    expect(denyReason(bash(text))).toBeUndefined();
    expect(contentRows()).toEqual([expect.objectContaining({ rule: '.omc/rules/slow.md', reason: 'unsafe-condition' })]);
  });

  it('a remind rule adds its text once per session and agent', () => {
    writeRule('.omc/rules/npm.md', "condition: 'npm test'", 'Run the tests with the lint step too.');
    expect(additionalContext(bash('npm test'))).toContain('[RULE .omc/rules/npm.md] Run the tests with the lint step too.');
    expect(additionalContext(bash('npm test'))).not.toContain('Run the tests with the lint step too.');
  });

  it('with an agent_id the remind is not used up for the main session', () => {
    writeRule('.omc/rules/npm.md', "condition: 'npm test'", 'Run the tests.');
    expect(additionalContext(bash('npm test', {}, { agent_id: 'agent-1' }))).toContain('Run the tests.');
    expect(additionalContext(bash('npm test'))).toContain('Run the tests.');
  });

  it('a remind text that another guard refused is not used up', () => {
    writeRule('.omc/rules/cat.md', "condition: 'cat '", 'Read files with the Read tool.');
    const refused = bash('cat src/a.ts', { OMC_BASH_INTERCEPT: 'cat' });
    expect(denyReason(refused)).toMatch(/^\[BASH INTERCEPT\]/);
    expect(additionalContext(bash('cat notes.txt'))).toContain('Read files with the Read tool.');
  });

  it('a deny rule does not use itself up: it denies every time', () => {
    writeRule('.omc/rules/no-force-push.md', FORCE_PUSH_RULE, 'Never force push.');
    expect(denyReason(bash('git push --force a'))).toBeDefined();
    expect(denyReason(bash('git push --force b'))).toBeDefined();
  });

  it('two hook processes that fire different once-rules at the same time both keep their key in the state', async () => {
    writeRule('.omc/rules/a.md', "condition: 'npm test'", 'Text A.');
    writeRule('.omc/rules/b.md', "condition: 'npm run lint'", 'Text B.');
    const parallel = await Promise.all(['npm test', 'npm run lint'].map((command) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [PRE_SCRIPT], { env: hookEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(stdout));
      child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: projectDir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }));
    })));
    expect(parallel[0]).toContain('Text A.');
    expect(parallel[1]).toContain('Text B.');
    // Both keys are in the state now: a call that matches both rules gets neither text.
    expect(additionalContext(bash('npm test && npm run lint'))).not.toContain('Text');
  });

  it('npm test | tail -5 refused by a content deny has no updatedInput and no note', () => {
    writeRule('.omc/rules/npm-test.md', "condition: 'npm test'\naction: deny", 'No test runs in this step.');
    const result = bash('npm test | tail -5', { OMC_BASH_INTERCEPT: 'tail' });
    expect(denyReason(result)).toMatch(/^\[RULE \.omc\/rules\/npm-test\.md\]/);
    expect(output(result).hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(output(result).hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('without dist/ the call passes and the log has one dist-missing row over two calls', () => {
    writeRule('.omc/rules/no-force-push.md', FORCE_PUSH_RULE, 'Never force push.');
    const extra = { CLAUDE_PLUGIN_ROOT: emptyPluginRoot };
    expect(denyReason(bash('git push --force origin main', extra))).toBeUndefined();
    expect(denyReason(bash('git push --force origin main', extra))).toBeUndefined();
    expect(contentRows().filter((row) => row.reason === 'dist-missing')).toHaveLength(1);
  });
});

describe('content rules, PostToolUse tool-output (post-tool-verifier.mjs)', () => {
  beforeEach(() => resetRules());

  function postBash(response: string, extra: Record<string, string | undefined> = {}) {
    return run(POST_SCRIPT, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm run build' },
      tool_response: response,
    }, extra);
  }

  it('adds the rule text to additionalContext when the output matches', () => {
    writeRule('.omc/rules/deprecation.md', "condition: DeprecationWarning\non: tool-output", 'A deprecated API was used: check the changelog.');
    const result = postBash('(node) DeprecationWarning: fs.rmdir is deprecated');
    expect(output(result).hookSpecificOutput?.additionalContext).toContain('A deprecated API was used: check the changelog.');
  });

  it('with OMC_REDACT_TOOL_OUTPUT the text carries no secret from the output', () => {
    writeRule('.omc/rules/leak.md', "condition: AKIA\non: tool-output", 'A key-like value was printed: rotate it.');
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const result = postBash(`token=${secret}`, { OMC_REDACT_TOOL_OUTPUT: '1' });
    const hook = output(result).hookSpecificOutput;
    expect(hook?.additionalContext).toContain('A key-like value was printed: rotate it.');
    expect(hook?.additionalContext).not.toContain(secret);
    expect(JSON.stringify(hook?.updatedToolOutput ?? '')).not.toContain(secret);
  });
});

describe('content rules, Stop (context-guard-stop.mjs) and SubagentStop (subagent-tracker.mjs stop)', () => {
  beforeEach(() => resetRules());

  function stop(message: string, extra: Record<string, unknown> = {}, env: Record<string, string | undefined> = {}) {
    return run(STOP_SCRIPT, { hook_event_name: 'Stop', last_assistant_message: message, ...extra }, env);
  }

  function subagentStop(message: string, extra: Record<string, unknown> = {}, env: Record<string, string | undefined> = {}) {
    return run(SUBAGENT_TRACKER_SCRIPT, { hook_event_name: 'SubagentStop', agent_id: 'agent-1', last_assistant_message: message, ...extra }, env, ['stop']);
  }

  it('blocks a stop whose last message matches, once per session', () => {
    writeRule('.omc/rules/verify.md', "condition: 'should work'\non: final-text", 'Show the evidence that it works.');
    const first = output(stop('This should work now.'));
    expect(first).toEqual({ decision: 'block', reason: '[RULE .omc/rules/verify.md] Show the evidence that it works.' });
    expect(output(stop('This should work now.'))).toEqual({ continue: true, suppressOutput: true });
  });

  it('never blocks when stop_hook_active is set or the stop is a context-limit stop', () => {
    writeRule('.omc/rules/verify.md', "condition: 'should work'\non: final-text", 'Show the evidence.');
    expect(output(stop('This should work now.', { stop_hook_active: true }))).toEqual({ continue: true, suppressOutput: true });
    expect(output(stop('This should work now.', { stop_reason: 'context_limit' }))).toEqual({ continue: true, suppressOutput: true });
  });

  it('two matching rules give one block with both texts', () => {
    writeRule('.omc/rules/a.md', "condition: 'done'\non: final-text", 'First text.');
    writeRule('.omc/rules/b.md', "condition: 'ready'\non: final-text", 'Second text.');
    const result = output(stop('Done and ready.'));
    expect(result.decision).toBe('block');
    expect(result.reason).toContain('[RULE .omc/rules/a.md] First text.');
    expect(result.reason).toContain('[RULE .omc/rules/b.md] Second text.');
  });

  it('with OMC_CONTENT_RULES unset the stop is not blocked', () => {
    writeRule('.omc/rules/verify.md', "condition: 'should work'\non: final-text", 'Show the evidence.');
    expect(output(stop('This should work now.', {}, { OMC_CONTENT_RULES: undefined }))).toEqual({ continue: true, suppressOutput: true });
  });

  it('SubagentStop blocks a matching last message once per session, and the tracker output follows', () => {
    writeRule('.omc/rules/verify.md', "condition: 'should work'\non: final-text", 'Show the evidence that it works.');
    expect(output(subagentStop('This should work now.'))).toEqual({ decision: 'block', reason: '[RULE .omc/rules/verify.md] Show the evidence that it works.' });
    expect(output(subagentStop('This should work now.')).decision).toBeUndefined();
  });

  it('SubagentStop with OMC_CONTENT_RULES unset is not blocked', () => {
    writeRule('.omc/rules/verify.md', "condition: 'should work'\non: final-text", 'Show the evidence.');
    expect(output(subagentStop('This should work now.', {}, { OMC_CONTENT_RULES: undefined })).decision).toBeUndefined();
  });
});
