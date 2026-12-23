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
import * as store from '../../scripts/lib/secret-store.mjs';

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
let judgeDelayMs = 0;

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
      setTimeout(() => answerJudge(res), judgeDelayMs);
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
  judgeDelayMs = 0;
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

/** Whether the body holds more than `limit` consecutive characters of the value: a fragment of a stored value that a judge could read. */
function holdsFragmentLongerThan(body: string, value: string, limit: number): boolean {
  for (let start = 0; start + limit < value.length; start++) {
    if (body.includes(value.slice(start, start + limit + 1))) return true;
  }
  return false;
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

  it('reads the exit code only from an Exit code line of the result', async () => {
    writeRule('.omc/rules/exit-line.md', ['on: tool-output', 'tools: Bash', 'when: { exit_code: ">0" }'].join('\n'), 'Failing command rule.');
    expect(await postAdditionalContext('cat guide.md', 'The guide says Exit code 2 when the disk is full.\nline 2\nline 3\nline 4\nline 5')).not.toContain('Failing command rule.');
    expect(await postAdditionalContext('make', ERROR_OUTPUT)).toContain('Failing command rule.');
  });

  it('does not fire a recent_calls key when the transcript could not be read', async () => {
    writeRule('.omc/rules/no-transcript.md', ['on: tool-output', 'when: { recent_calls: { count: "0", match: "npm test" } }'].join('\n'), 'Only with a readable transcript.');
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT)).not.toContain('Only with a readable transcript.');
  });

  it('a subagent without its own transcript does not read the main transcript for intent', async () => {
    writeRule('.omc/rules/subagent-missing.md', ['on: tool-output', 'when: { intent: "login" }'].join('\n'), 'Subagent login rule.');
    const main = writeTranscript('subagent-missing-main.jsonl', [userText('Please fix the login bug'), assistantBash('a', 'ls')]);
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, {}, { transcript_path: main, agent_id: 'no-file-agent' })).not.toContain('Subagent login rule.');
  });

  it('a subagent reads the intent from its own transcript', async () => {
    writeRule('.omc/rules/subagent-own.md', ['on: tool-output', 'when: { intent: "login" }'].join('\n'), 'Subagent own rule.');
    const main = writeTranscript('subagent-own-main.jsonl', [userText('Refactor the parser'), assistantBash('a', 'ls')]);
    const own = join(tmp, SESSION, 'subagents', 'agent-own-agent.jsonl');
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, [userText('Please fix the login bug'), assistantBash('b', 'ls')].map((line) => JSON.stringify(line)).join('\n') + '\n');
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, {}, { transcript_path: main, agent_id: 'own-agent' })).toContain('Subagent own rule.');
  });

  it('a transcript tail cut before any user message or tool call leaves recent_calls unsatisfied', async () => {
    writeRule('.omc/rules/cut-tail.md', ['on: tool-output', 'when: { recent_calls: { count: "0", match: "npm test" } }'].join('\n'), 'Cut tail rule.');
    const path = join(tmp, 'cut-tail.jsonl');
    const line = JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
    writeFileSync(path, `${line}\n`.repeat(4000));
    expect(await postAdditionalContext('ls', CLEAN_OUTPUT, {}, { transcript_path: path })).not.toContain('Cut tail rule.');
  });

  it('a cut tail with only tool calls still decides recent_calls, so a deny rule on them denies', async () => {
    resetRules();
    writeRule('.omc/rules/cut-calls.md', ['action: deny', 'on: tool-input', 'tools: Bash', 'when: { recent_calls: { count: ">=1", match: "npm test" } }'].join('\n'), 'Denied after npm test.');
    const path = join(tmp, 'cut-calls.jsonl');
    writeFileSync(path, `${JSON.stringify(assistantBash('a', 'npm test'))}\n`.repeat(13000));
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, transcript_path: path }));
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('a cut tail with only a user message still decides intent, so a deny rule on it denies', async () => {
    resetRules();
    writeRule('.omc/rules/cut-user.md', ['action: deny', 'on: tool-input', 'tools: Bash', 'when: { intent: "login" }'].join('\n'), 'Denied by intent of a cut tail.');
    const path = join(tmp, 'cut-user.jsonl');
    const filler = `${JSON.stringify(userText('x'.repeat(1000)))}\n`;
    writeFileSync(path, filler.repeat(2200) + `${JSON.stringify(userText('Please fix the login bug'))}\n`);
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, transcript_path: path }));
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('a PreToolUse subagent without its own transcript reads no intent from the main transcript', async () => {
    resetRules();
    writeRule('.omc/rules/pre-subagent-intent.md', ['action: deny', 'on: tool-input', 'tools: Bash', 'when: { intent: "login" }'].join('\n'), 'Denied by subagent intent.');
    const main = writeTranscript('pre-subagent-main.jsonl', [userText('Please fix the login bug'), assistantBash('a', 'ls')]);
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, transcript_path: main, agent_id: 'pre-no-file-agent' }));
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('a PreToolUse deny whose when does not hold does not refuse a call whose text was cut', async () => {
    resetRules();
    writeRule('.omc/rules/deny-migrations.md', ['action: deny', 'on: tool-input', 'tools: Write', 'condition: "DROP TABLE"', 'when: { path: "migrations/**" }'].join('\n'), 'Denied for migrations.');
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(projectDir, 'docs', 'x.md'), content: 'x'.repeat(70 * 1024) } }));
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('a PreToolUse deny whose when holds refuses a call whose text was cut', async () => {
    resetRules();
    writeRule('.omc/rules/deny-migrations-cut.md', ['action: deny', 'on: tool-input', 'tools: Write', 'condition: "DROP TABLE"', 'when: { path: "migrations/**" }'].join('\n'), 'Denied for migrations.');
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(projectDir, 'migrations', 'x.sql'), content: 'x'.repeat(70 * 1024) } }));
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('reads intent for a PreToolUse deny from the transcript of the main session', async () => {
    writeRule('.omc/rules/pre-intent.md', ['action: deny', 'on: tool-input', 'tools: Bash', 'when: { intent: "login" }'].join('\n'), 'Denied by intent.');
    const transcript = writeTranscript('pre-intent.jsonl', [userText('Please fix the login bug'), assistantBash('a', 'ls')]);
    const out = outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, transcript_path: transcript }));
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('checks the tool, command and bytes keys of a Bash call', async () => {
    writeRule('.omc/rules/by-command.md', ['on: tool-output', 'when: { tool: "Bash", command: "^npm (test|run)", bytes: ">20" }'].join('\n'), 'Command matched.');
    expect(await postAdditionalContext('npm run build', CLEAN_OUTPUT)).toContain('Command matched.');
    expect(await postAdditionalContext('ls -la', CLEAN_OUTPUT)).not.toContain('Command matched.');
    expect(await postAdditionalContext('npm run build', 'ok')).not.toContain('Command matched.');
  });

  it('checks the path key of a Read call', async () => {
    writeRule('.omc/rules/by-path.md', ['on: tool-output', 'tools: Read', 'when: { path: "src/*.ts" }'].join('\n'), 'Path matched.');
    const read = async (filePath: string) => (await outputOf(await runHook(POST_SCRIPT, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: filePath },
      tool_response: CLEAN_OUTPUT,
      tool_use_id: `read-${filePath}`,
    }))).hookSpecificOutput?.additionalContext ?? '';
    expect(await read(join(projectDir, 'src', 'app.ts'))).toContain('Path matched.');
    expect(await read(join(projectDir, 'docs', 'app.md'))).not.toContain('Path matched.');
  });

  it('denies a PreToolUse call that matches a when key, and not the others', async () => {
    writeRule('.omc/rules/deny-rm.md', ['action: deny', 'on: tool-input', 'tools: Bash', 'when: { command: "rm -rf" }'].join('\n'), 'Denied by when.');
    const pre = async (command: string) => outputOf(await runHook(PRE_SCRIPT, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: `pre-${command.replace(/\W/g, '')}`,
    }));
    expect((await pre('rm -rf build')).hookSpecificOutput?.permissionDecision).toBe('deny');
    expect((await pre('ls build')).hookSpecificOutput?.permissionDecision).toBeUndefined();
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

  it('sends the intent of the last user message to a judge rule whose when has no intent key', async () => {
    writeRule('.omc/rules/intent-judge.md', [
      'on: tool-output',
      'classifier.risky: { type: noul, question: "Is this risky?" }',
      'when: { "noul.risky": ">=0.7" }',
    ].join('\n'), 'Judge rule with intent.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const transcript = writeTranscript('judge-intent.jsonl', [userText('Please fix the login bug'), assistantBash('a', 'ls')]);
    const context = await postAdditionalContext('ls', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint }, { transcript_path: transcript });
    expect(context).toContain('Judge rule with intent.');
    expect(judgeRequests.join('\n')).toContain('Please fix the login bug');
  }, 60000);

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
    // The masked input is sent: the command word reaches the judge, the secret body does not.
    expect(judgeRequests.join('\n')).toContain('echo');
    expect(judgeRequests.join('\n')).not.toContain(SECRET_BODY);
  }, 60000);

  it('sends nothing to the judge and does not fire while OMC_JEV is unset', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const context = await postAdditionalContext(`echo ${SECRET}`, CLEAN_OUTPUT);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(judgeRequests).toHaveLength(0);
  }, 60000);

  it('does not fire when the noul answer is below the threshold', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.1, confidence: 0.9 } };
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(contentRows().some((row) => row.reason === 'judge-error')).toBe(false);
  }, 60000);

  it('logs judge-error and does not fire when the answers object is empty', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = {};
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(contentRows().some((row) => row.reason === 'judge-error')).toBe(true);
  }, 60000);

  it('fires on a score answer that meets its condition, and not on one that does not', async () => {
    const rule = ['on: tool-output', 'classifier.s: { type: score, question: "How risky is this?" }', 'when: { "score.s": ">=3" }'].join('\n');
    writeRule('.omc/rules/score.md', rule, 'Score rule.');
    judgeAnswers = { s: { type: 'score', score: 4, confidence: 0.9 } };
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint })).toContain('Score rule.');
    judgeAnswers = { s: { type: 'score', score: 1, confidence: 0.9 } };
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint })).not.toContain('Score rule.');
  }, 60000);

  it('logs judge-error and does not fire when an answer is below the minimum confidence', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.2 } };
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(contentRows().some((row) => row.reason === 'judge-error' && row.detail === 'low-confidence')).toBe(true);
  }, 60000);

  it('logs judge-error with detail timeout when the answer comes after the judge budget', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    judgeDelayMs = 2600;
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_JEV_TIMEOUT_MS: '10000' });
    expect(judgeRequests).toHaveLength(1);
    expect(context).not.toContain('Confirm the target before touching production.');
    expect(contentRows().some((row) => row.reason === 'judge-error' && row.detail === 'timeout')).toBe(true);
  }, 60000);

  it('fires on a choice answer that names the listed choice, and not on another', async () => {
    const rule = ['on: tool-output', 'classifier.c: { type: choice, question: "Which area?", choices: [prod, test] }', 'when: { "class.c": "prod" }'].join('\n');
    writeRule('.omc/rules/choice.md', rule, 'Choice rule.');
    judgeAnswers = { c: { type: 'choice', choice: 'Prod', confidence: 0.9 } };
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint })).toContain('Choice rule.');
    judgeAnswers = { c: { type: 'choice', choice: 'test', confidence: 0.9 } };
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint })).not.toContain('Choice rule.');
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

  it('asks one judge per hook call: a second judge rule waits for no answer once the first one has waited', async () => {
    writeRule('.omc/rules/a-risky.md', RISKY_RULE, 'Risky rule text.');
    writeRule('.omc/rules/b-other.md', [
      'on: tool-output',
      'classifier.other: { type: noul, question: "Is this a second check?" }',
      'when: { "noul.other": ">=0.7" }',
    ].join('\n'), 'Other rule text.');
    judgeAnswers = {
      risky: { type: 'noul', noul: 0.9, confidence: 0.9 },
      other: { type: 'noul', noul: 0.9, confidence: 0.9 },
    };
    judgeDelayMs = 300;
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint });
    expect(judgeRequests).toHaveLength(1);
    expect(context.includes('Risky rule text.') !== context.includes('Other rule text.')).toBe(true);
    expect(contentRows().some((row) => row.reason === 'judge-error' && row.detail === 'budget')).toBe(true);
  }, 60000);

  it('asks the judge no more once a once-rule has fired', async () => {
    writeRule('.omc/rules/risky.md', RISKY_RULE, 'Confirm the target before touching production.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint };
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, env)).toContain('Confirm the target before touching production.');
    expect(judgeRequests).toHaveLength(1);
    expect(await postAdditionalContext('echo hello', CLEAN_OUTPUT, env)).not.toContain('Confirm the target before touching production.');
    expect(judgeRequests).toHaveLength(1);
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

  it('sends no stored secret value to the judge, in the tool input or the tool response, when the value has no known pattern', async () => {
    // A made-up value that matches no credential pattern: only the stored-literal masking can hide it from the judge request.
    const plain = 'zapas-jev-4c81e2d0';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'JUDGE_KEY', kind: 'env', value: plain, allowedHosts: [] });
    writeRule('.omc/rules/judge-out.md', ['on: tool-output', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged output rule.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    const context = await postAdditionalContext(`echo ${plain}`, `printed ${plain}`, env);
    expect(context).toContain('Judged output rule.');
    expect(judgeRequests.length).toBeGreaterThan(0);
    expect(judgeRequests.some((body) => body.includes('Is this risky?'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes('[REDACTED]'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes(plain))).toBe(false);
  }, 60000);

  it('sends no stored secret value to the judge in the tool input before the call, when the value has no known pattern', async () => {
    // A made-up value that matches no credential pattern: the pre-tool judge sees the call input, which only the stored-literal masking can hide.
    const plain = 'zapas-pre-7e2d9a41';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'PRE_KEY', kind: 'env', value: plain, allowedHosts: [] });
    writeRule('.omc/rules/judge-in.md', ['on: tool-input', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged input rule.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    outputOf(await runHook(PRE_SCRIPT, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `echo ${plain}` }, tool_use_id: 'pre-judge-input' }, env));
    expect(judgeRequests.some((body) => body.includes('Is this risky?'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes('echo [REDACTED]'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes(plain))).toBe(false);
  }, 60000);

  it('sends no stored secret value to the judge in the intent, when the value has no known pattern', async () => {
    // The intent is the start of the last user message: the stored value sits in it, and no known pattern matches it.
    const plain = 'zapas-intent-3f8b06c5';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'INTENT_KEY', kind: 'env', value: plain, allowedHosts: [] });
    writeRule('.omc/rules/judge-intent.md', ['on: tool-output', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged intent rule.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const transcript = writeTranscript('intent-secret.jsonl', [userText(`deploy with ${plain}`)]);
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    const context = await postAdditionalContext('ls', CLEAN_OUTPUT, env, { transcript_path: transcript });
    expect(context).toContain('Judged intent rule.');
    expect(judgeRequests.some((body) => body.includes('deploy with [REDACTED]'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes(plain))).toBe(false);
  }, 60000);

  it('sends no fragment of a stored value longer than six characters to the judge in the intent, when the value crosses the 200-character cut', async () => {
    // The value starts at character 191 of the last user message, so the cut at 200 falls inside it: masked after the cut, its start would reach the judge.
    const plain = 'zapas-granica-9b47e2d1c6';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'BOUNDARY_KEY', kind: 'env', value: plain, allowedHosts: [] });
    writeRule('.omc/rules/judge-boundary.md', ['on: tool-output', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged boundary rule.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const transcript = writeTranscript('intent-boundary.jsonl', [userText(`${'a'.repeat(190)} ${plain}`)]);
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    const context = await postAdditionalContext('ls', CLEAN_OUTPUT, env, { transcript_path: transcript });
    expect(context).toContain('Judged boundary rule.');
    expect(judgeRequests.some((body) => body.includes('a'.repeat(190)))).toBe(true);
    expect(judgeRequests.some((body) => holdsFragmentLongerThan(body, plain, 6))).toBe(false);
  }, 60000);

  it('sends no fragment of a stored value longer than six characters to the judge in the tool output, when the value crosses the 2000-character cap', async () => {
    // The value starts at character 1991 of the response, so the cap at 2000 falls inside it: the masking runs on the whole text first.
    const plain = 'zapas-tnij-2c7f40e9';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'CAP_KEY', kind: 'env', value: plain, allowedHosts: [] });
    writeRule('.omc/rules/judge-cap.md', ['on: tool-output', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged cap rule.');
    judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    const context = await postAdditionalContext('echo hello', `${'x'.repeat(1990)} ${plain}`, env);
    expect(context).toContain('Judged cap rule.');
    expect(judgeRequests.some((body) => body.includes('x'.repeat(1900)))).toBe(true);
    expect(judgeRequests.some((body) => holdsFragmentLongerThan(body, plain, 6))).toBe(false);
  }, 60000);

  it('keeps the block name and the choices unmasked and masks only the question text, when a stored value equals a block name', async () => {
    // The block name comes from the rule file: a stored value equal to it must not rename the block, or its answer would not be found.
    const block = 'zapasblok6d2f09a7';
    const question = 'zapaspyt1b8e5f30';
    resetRules();
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'BLOCK_KEY', kind: 'env', value: block, allowedHosts: [] });
    store.setSecret(join(tmp, 'omc', 'secrets'), { name: 'QUESTION_KEY', kind: 'env', value: question, allowedHosts: [] });
    writeRule('.omc/rules/judge-block.md', ['on: tool-output', `classifier.${block}: { type: noul, question: "Is ${question} risky?" }`, `when: { "noul.${block}": ">=0.7" }`].join('\n'), 'Judged block rule.');
    judgeAnswers = { [block]: { type: 'noul', noul: 0.9, confidence: 0.9 } };
    const env = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') };
    const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, env);
    expect(context).toContain('Judged block rule.');
    expect(judgeRequests.some((body) => body.includes(`"${block}"`))).toBe(true);
    expect(judgeRequests.some((body) => body.includes('Is [REDACTED] risky?'))).toBe(true);
    expect(judgeRequests.some((body) => body.includes(question))).toBe(false);
  }, 60000);

  it('sends nothing and the hook ends normally when the secret store cannot be read, in active and in shadow mode', async () => {
    const storeFile = join(tmp, 'omc', 'secrets', 'store.json');
    resetRules();
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, '{ "entries": ');
    try {
      writeRule('.omc/rules/judge-unreadable.md', ['on: tool-output', 'classifier.risky: { type: noul, question: "Is this risky?" }', 'when: { "noul.risky": ">=0.7" }'].join('\n'), 'Judged unreadable rule.');
      judgeAnswers = { risky: { type: 'noul', noul: 0.9, confidence: 0.9 } };
      for (const jev of ['content-rule-judge:active', 'content-rule-judge']) {
        const context = await postAdditionalContext('echo hello', CLEAN_OUTPUT, { OMC_JEV: jev, OMC_JEV_ENDPOINT: endpoint, OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: join(tmp, 'omc') });
        expect(context).not.toContain('Judged unreadable rule.');
      }
      // A request sent by the shadow run would reach the stub shortly after its hook ends.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(judgeRequests).toHaveLength(0);
      expect(contentRows().filter((row) => row.reason === 'judge-error' && row.detail === 'secrets')).toHaveLength(2);
    } finally {
      rmSync(storeFile, { force: true });
    }
  }, 60000);
});
