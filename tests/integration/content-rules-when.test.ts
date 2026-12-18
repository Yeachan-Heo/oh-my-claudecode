/**
 * Call conditions (`when`) and judges (`classifier`) of content rules, behind OMC_CONTENT_RULES_WHEN=1 on top of
 * OMC_CONTENT_RULES=1. The hooks load the rules injector from dist/ (CLAUDE_PLUGIN_ROOT, or the plugin root), so these
 * tests need a built dist/. Every hook run gets its own temporary home, state and log directories. The judge answers come
 * from a loopback stub server, and the hooks run asynchronously so that this process can answer them.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { type AddressInfo } from 'net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawn, spawnSync } from 'child_process';

const PRE_SCRIPT = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const POST_SCRIPT = join(process.cwd(), 'scripts', 'post-tool-verifier.mjs');
const SESSION = 'ses-content-rules-when';
const SECRET_BODY = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SECRET = `ghp_${SECRET_BODY}`;

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let server: Server;
let endpoint = '';
let judgeStatus = 200;
let judgeAnswers: Record<string, unknown> = {};
let judgeRequests: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'content-rules-when-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  server = createServer((req, res) => {
    void collectBody(req).then((body) => {
      judgeRequests.push(body);
      answerJudge(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/systemone`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

function collectBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}

function answerJudge(res: ServerResponse): void {
  if (judgeStatus !== 200) {
    res.writeHead(judgeStatus, { 'content-type': 'text/plain' });
    res.end('stub failure');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ answers: judgeAnswers, model: 'jev-test-stub' }));
}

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
  judgeStatus = 200;
  judgeAnswers = {};
  judgeRequests = [];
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
    OMC_CONTENT_RULES_WHEN: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface HookRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runHook(script: string, payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: hookEnv(extra), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: projectDir, ...payload }));
  });
}

/** The fields of a hook output that these tests read. */
interface HookOutput {
  hookSpecificOutput?: {
    additionalContext?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
}

function outputOf(result: HookRun): HookOutput {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as HookOutput;
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? '{}') as HookOutput;
  }
}

function postBash(command: string, response: string, extra: Record<string, string | undefined> = {}, payload: Record<string, unknown> = {}): Promise<HookRun> {
  return runHook(POST_SCRIPT, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    tool_response: response,
    tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`,
    ...payload,
  }, extra);
}

async function postAdditionalContext(command: string, response: string, extra: Record<string, string | undefined> = {}, payload: Record<string, unknown> = {}): Promise<string> {
  return outputOf(await postBash(command, response, extra, payload)).hookSpecificOutput?.additionalContext ?? '';
}

interface ContentRow {
  rule?: string;
  reason?: string;
}

function contentRows(): ContentRow[] {
  const path = join(logDir, 'content-rules.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as ContentRow);
}

function writeTranscript(name: string, lines: unknown[]): string {
  const path = join(tmp, name);
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

function assistantBash(id: string, command: string): unknown {
  return {
    type: 'assistant',
    timestamp: '2026-12-18T10:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  };
}

function userText(text: string): unknown {
  return { type: 'user', timestamp: '2026-12-18T09:59:00.000Z', message: { role: 'user', content: text } };
}

const ERROR_OUTPUT = 'Error: Exit code 1\nline 2\nline 3\nline 4\nline 5';
const CLEAN_OUTPUT = 'line 1\nline 2\nline 3\nline 4\nline 5';

describe('content rules, call conditions (when) on tool output', () => {
  beforeEach(() => resetRules());

  it('fires when exit_code is not 0 and the output has more than 3 lines, and not without the exit code', async () => {
    writeRule('.omc/rules/after-failure.md', ['on: tool-output', 'tools: Bash', 'when: { exit_code: "!=0", lines: ">3" }'].join('\n'), 'Read the failing output before retrying.');
    expect(await postAdditionalContext('make', ERROR_OUTPUT)).toContain('Read the failing output before retrying.');
    expect(await postAdditionalContext('make', CLEAN_OUTPUT)).not.toContain('Read the failing output before retrying.');
  });

  it('fires when at least 3 of the last 5 tool calls of the transcript match, and not with 2', async () => {
    writeRule('.omc/rules/test-loop.md', ['on: tool-output', 'when: { recent_calls: { count: ">=3", match: "npm test" } }'].join('\n'), 'Stop re-running the same test command.');
    const three = writeTranscript('three.jsonl', [
      assistantBash('a', 'npm test'), assistantBash('b', 'ls'), assistantBash('c', 'npm test'), assistantBash('d', 'cat x'), assistantBash('e', 'npm test'),
    ]);
    const two = writeTranscript('two.jsonl', [
      assistantBash('a', 'npm test'), assistantBash('b', 'ls'), assistantBash('c', 'npm test'), assistantBash('d', 'cat x'), assistantBash('e', 'ls'),
    ]);
    expect(await postAdditionalContext('npm test', ERROR_OUTPUT, {}, { transcript_path: three })).toContain('Stop re-running the same test command.');
    expect(await postAdditionalContext('npm test', ERROR_OUTPUT, {}, { transcript_path: two })).not.toContain('Stop re-running the same test command.');
  });

  it('reads intent from the start of the last user message and goal from the active ultragoal', async () => {
    writeRule('.omc/rules/login.md', ['on: tool-output', 'when: { intent: "login" }'].join('\n'), 'The user asked about login: check the auth path.');
    const transcript = writeTranscript('intent.jsonl', [userText('Please fix the login bug'), assistantBash('a', 'ls')]);
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, {}, { transcript_path: transcript })).toContain('The user asked about login');

    writeRule('.omc/rules/parser-goal.md', ['on: tool-output', 'when: { goal: "parser" }'].join('\n'), 'The active goal is the parser.');
    // The runtime anchors the plan at the git top level, so the project is a repository for this test.
    spawnSync('git', ['init', '-q'], { cwd: projectDir });
    const goalsDir = join(projectDir, '.omc', 'ultragoal');
    mkdirSync(goalsDir, { recursive: true });
    writeFileSync(join(goalsDir, 'goals.json'), JSON.stringify({
      version: 1,
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:00.000Z',
      briefPath: 'brief.md',
      goalsPath: 'goals.json',
      ledgerPath: 'ledger.jsonl',
      activeGoalId: 'g1',
      goals: [{ id: 'g1', title: 'Parser', objective: 'Finish the parser rules', status: 'in_progress', attempt: 1, createdAt: '2026-12-18T10:00:00.000Z', updatedAt: '2026-12-18T10:00:00.000Z' }],
    }));
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, { OMC_STATE_DIR: undefined })).toContain('The active goal is the parser.');
    rmSync(join(goalsDir, 'goals.json'));
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, { OMC_STATE_DIR: undefined })).not.toContain('The active goal is the parser.');
  });

  it('logs an invalid when value as invalid-when and never fires the rule', async () => {
    writeRule('.omc/rules/bad-when.md', ['on: tool-output', 'when: { lines: "many" }'].join('\n'), 'Never shown.');
    expect(await postAdditionalContext('make', ERROR_OUTPUT)).not.toContain('Never shown.');
    expect(contentRows().some((row) => row.reason === 'invalid-when')).toBe(true);
  });

  it('ignores when while OMC_CONTENT_RULES_WHEN is off: the condition alone decides, as before', async () => {
    writeRule('.omc/rules/error-only.md', ["condition: 'Exit code'", 'on: tool-output', 'when: { lines: ">100" }'].join('\n'), 'Condition only.');
    expect(await postAdditionalContext('make', ERROR_OUTPUT, { OMC_CONTENT_RULES_WHEN: undefined })).toContain('Condition only.');
    expect(await postAdditionalContext('make', ERROR_OUTPUT)).not.toContain('Condition only.');
  });
});

describe('content rules, judges (classifier) on tool output', () => {
  beforeEach(() => resetRules());

  // The request carries the question of the classifier block, not the point name.
  const QUESTION = 'Does this call touch production data?';
  const RISKY_RULE = [
    'on: tool-output',
    `classifier.risky: { type: noul, question: "${QUESTION}" }`,
    'when: { "noul.risky": ">=0.7" }',
  ].join('\n');

  it('fires when the judge answers yes in active mode, and the request carries no secret of the input', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const context = await postAdditionalContext(`echo ${SECRET}`, CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(context).toContain('Confirm the target before touching production.');
    expect(judgeRequests.some((body) => body.includes(QUESTION))).toBe(true);
    expect(judgeRequests.join('\n')).not.toContain(SECRET_BODY);
  }, 60000);

  it('sends the request in shadow mode without firing the rule', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: endpoint });
    expect(context).not.toContain('Confirm the target before touching production.');
    const deadline = Date.now() + 15000;
    while (judgeRequests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(judgeRequests.some((body) => body.includes(QUESTION))).toBe(true);
  }, 60000);

  it('does not fire and logs judge-error when the judge answers with HTTP 500', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeStatus = 500;
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(contentRows().some((row) => row.reason === 'judge-error')).toBe(true);
  }, 60000);

  it('rejects an action deny rule that carries a classifier, with reason deny-with-judge', async () => {
    writeRule('.omc/rules/deny-judge.md', [
      'action: deny',
      'classifier.risky: { type: noul, question: "Is this risky?" }',
      'when: { "noul.risky": ">=0.7" }',
    ].join('\n'), 'Denied by a judge.');
    const result = outputOf(await runHook(PRE_SCRIPT, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hello' },
      tool_use_id: 'deny-judge',
    }, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint }));
    expect(result.hookSpecificOutput?.permissionDecision).toBeUndefined();
    expect(contentRows().some((row) => row.reason === 'deny-with-judge')).toBe(true);
  }, 60000);
});
