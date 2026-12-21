/* global setTimeout */
/**
 * OMC_JEV_APPLIED_LOG: the hook scripts that act on an active Jev answer write
 * what the answer changed to applied.jsonl, next to shadow.jsonl, and nothing
 * without the variable.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { JEV_ROW_NO_ANSWER } from '../../scripts/jev-resolve.mjs';
import { isJevAppliedLogEnabled } from '../../scripts/lib/jev-shadow.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NODE = process.execPath;
const JEV_SHADOW_URL = pathToFileURL(join(ROOT, 'scripts', 'lib', 'jev-shadow.mjs')).href;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLEANUPS = [];
let endpoint = '';
let server;
// The stub's answers for the next requests: question name -> answer.
let stubAnswers = {};
// Answers for the next requests one by one (question name -> answer); once used up, stubAnswers answers.
let stubQueue = [];
// The model each next response names, one by one; once used up, responses name none.
let stubModels = [];
// Milliseconds the stub waits before it answers, so a hook that waits for Jev runs over its own time limit.
let stubDelayMs = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const answers = {};
      const source = stubQueue.shift() ?? stubAnswers;
      const model = stubModels.shift();
      for (const name of Object.keys(JSON.parse(body).questions ?? {})) {
        if (source[name]) answers[name] = source[name];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      setTimeout(() => res.end(JSON.stringify({ answers: Object.keys(answers).length > 0 ? answers : { unknown: { type: 'noul', noul: 0 } }, ...(typeof model === 'string' && model !== '' ? { model } : {}) })), stubDelayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = 'http://127.0.0.1:' + server.address().port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const path of CLEANUPS.splice(0)) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A temp directory still held by the OS is left for the OS.
    }
  }
});

function makeContext() {
  const root = mkdtempSync(join(tmpdir(), 'jev-applied-log-'));
  CLEANUPS.push(root);
  const cwd = join(root, 'project');
  const home = join(root, 'home');
  const logDir = join(root, 'jev-log');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, cwd, home, logDir };
}

function hookEnv(context, point, overrides = {}) {
  const env = {
    ...process.env,
    HOME: context.home,
    USERPROFILE: context.home,
    CLAUDE_CONFIG_DIR: join(context.home, '.claude'),
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_STATE_DIR: '',
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV: point + ':active',
    OMC_JEV_PROFILE: undefined,
    OMC_JEV_LOG_DIR: context.logDir,
    OMC_JEV_ENDPOINT: endpoint,
    OMC_JEV_TIMEOUT_MS: '10000',
    OMC_JEV_APPLIED_LOG: '1',
    NODE_ENV: 'test',
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

/** A hook prints one JSON object, pretty-printed by some hooks; anything before it is ignored. */
function parseHookOutput(stdout) {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.slice(text.indexOf('\n{') + 1));
  }
}

function runHook(context, script, input, point, overrides = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(NODE, [join(ROOT, 'scripts', script)], {
      cwd: context.cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: hookEnv(context, point, overrides),
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(parseHookOutput(stdout));
      } catch (parseError) {
        reject(parseError);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function readLog(context, file) {
  const path = join(context.logDir, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const TASK_CALL = (cwd, toolInput = {}) => ({
  cwd,
  session_id: 'session-1',
  tool_use_id: 'toolu_1',
  tool_name: 'Task',
  tool_input: { subagent_type: 'oh-my-claudecode:executor', description: 'Fix', prompt: 'Fix the regression and add a test.', model: 'sonnet', ...toolInput },
});

describe('isJevAppliedLogEnabled', () => {
  it.each([
    [{}, false],
    [{ OMC_JEV_APPLIED_LOG: '0' }, false],
    [{ OMC_JEV_APPLIED_LOG: 'on' }, false],
    [{ OMC_JEV_APPLIED_LOG: '1' }, true],
    [{ OMC_JEV_APPLIED_LOG: ' TRUE ' }, true],
  ])('%j -> %s', (env, expected) => {
    expect(isJevAppliedLogEnabled(env)).toBe(expected);
  });
});

describe('OMC_JEV_PROFILE and the Jev log directory of the applied lines', () => {
  const LOOPBACK = 'http://127.0.0.1:9/v1/systemone';

  /** The environment of one hook process: no log directory set, the state directory under the test root. */
  function profileEnv(context, overrides) {
    const env = {
      ...process.env,
      HOME: context.home,
      USERPROFILE: context.home,
      CLAUDE_CONFIG_DIR: join(context.home, '.claude'),
      CLAUDE_PLUGIN_ROOT: '',
      OMC_STATE_DIR: join(context.root, 'state'),
      OMC_JEV_LOG_DIR: undefined,
      OMC_JEV: '',
      OMC_JEV_PROFILE: undefined,
      OMC_JEV_ENDPOINT: undefined,
      TYPESAFE_API_KEY: 'test-key',
      OMC_JEV_APPLIED_LOG: '1',
      ...overrides,
    };
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
    return env;
  }

  /** One applied line, written as a hook writes it: setJevHookContext, then recordJevApplied with the fallback directory. */
  function writeApplied(context, env) {
    const script = `
      import { recordJevApplied, setJevHookContext } from ${JSON.stringify(JEV_SHADOW_URL)};
      await setJevHookContext({ session_id: 'session-9', cwd: '/work' });
      recordJevApplied('context-pruning', { action: { from: 'warn', to: 'none' } }, undefined, {}, ${JSON.stringify(join(context.root, 'fallback'))});
    `;
    execFileSync(NODE, ['--input-type=module', '-e', script], { cwd: context.cwd, env, timeout: 30_000, stdio: 'pipe' });
  }

  function stateAppliedFiles(context) {
    const stateDir = join(context.root, 'state');
    if (!existsSync(stateDir)) return [];
    return readdirSync(stateDir, { recursive: true }).map(String).filter((file) => file.endsWith('applied.jsonl'));
  }

  const fallbackHasLine = (context) => existsSync(join(context.root, 'fallback', 'applied.jsonl'));

  it.each(['evidenced', 'all-shadow'])('the known profile %s with the key opens the state directory of the log', (profile) => {
    const context = makeContext();
    writeApplied(context, profileEnv(context, { OMC_JEV_PROFILE: profile }));
    expect(stateAppliedFiles(context)).toHaveLength(1);
    expect(fallbackHasLine(context)).toBe(false);
  }, 30_000);

  it('a literal loopback endpoint with no key and a known profile opens the state directory of the log', () => {
    const context = makeContext();
    writeApplied(context, profileEnv(context, { TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: LOOPBACK, OMC_JEV_PROFILE: 'evidenced' }));
    expect(stateAppliedFiles(context)).toHaveLength(1);
    expect(fallbackHasLine(context)).toBe(false);
  }, 30_000);

  it.each([
    ['an unknown profile with an empty OMC_JEV', { OMC_JEV_PROFILE: 'minimal' }],
    ['a known profile without the key', { OMC_JEV_PROFILE: 'evidenced', TYPESAFE_API_KEY: undefined }],
    ['an empty OMC_JEV and no profile', {}],
    ['OMC_JEV=off with a known profile', { OMC_JEV_PROFILE: 'all-shadow', OMC_JEV: 'off' }],
    ['an empty OMC_JEV and no profile, with a literal loopback endpoint and no key', { TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: LOOPBACK }],
    ['OMC_JEV=off with a known profile, with a literal loopback endpoint and no key', { TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: LOOPBACK, OMC_JEV_PROFILE: 'all-shadow', OMC_JEV: 'off' }],
  ])('%s opens no Jev log directory: the line goes to the fallback', (_case, overrides) => {
    const context = makeContext();
    writeApplied(context, profileEnv(context, overrides));
    expect(stateAppliedFiles(context)).toEqual([]);
    expect(fallbackHasLine(context)).toBe(true);
  }, 30_000);
});

describe('recordJevApplied', () => {
  function runApplied(context, env) {
    const script = `
      import { recordJevApplied, setJevHookContext } from ${JSON.stringify(JEV_SHADOW_URL)};
      await setJevHookContext({ session_id: 'session-9', cwd: '/work' });
      recordJevApplied('context-pruning', { action: { from: 'warn', to: 'none' } });
    `;
    execFileSync(NODE, ['--input-type=module', '-e', script], { cwd: context.cwd, env, timeout: 30_000 });
  }

  it('writes {ts, point, applied} without OMC_JEV_LOG_CONTEXT', () => {
    const context = makeContext();
    runApplied(context, hookEnv(context, 'context-pruning'));
    const lines = readLog(context, 'applied.jsonl');
    expect(lines).toHaveLength(1);
    expect(Object.keys(lines[0])).toEqual(['ts', 'point', 'applied']);
    expect(lines[0]).toMatchObject({ point: 'context-pruning', applied: { action: { from: 'warn', to: 'none' } } });
  });

  it('adds the hook call ids with OMC_JEV_LOG_CONTEXT=1', () => {
    const context = makeContext();
    runApplied(context, hookEnv(context, 'context-pruning', { OMC_JEV_LOG_CONTEXT: '1' }));
    const [line] = readLog(context, 'applied.jsonl');
    expect(Object.keys(line)).toEqual(['ts', 'point', 'session_id', 'cwd', 'applied']);
    expect(line).toMatchObject({ session_id: 'session-9', cwd: '/work' });
  });

  it('writes nothing without the variable', () => {
    const context = makeContext();
    runApplied(context, hookEnv(context, 'context-pruning', { OMC_JEV_APPLIED_LOG: undefined }));
    expect(existsSync(join(context.logDir, 'applied.jsonl'))).toBe(false);
  });

  it('rotates applied.jsonl with OMC_JEV_LOG_MAX_MB like the resolver lines', () => {
    const context = makeContext();
    mkdirSync(context.logDir, { recursive: true });
    const before = (JSON.stringify({ ts: '2026-11-01T00:00:00.000Z', point: 'intent', applied: { pad: 'x'.repeat(80) } }) + '\n').repeat(12_000);
    writeFileSync(join(context.logDir, 'applied.jsonl'), before);
    runApplied(context, hookEnv(context, 'context-pruning', { OMC_JEV_LOG_MAX_MB: '1' }));
    const rotated = readdirSync(context.logDir).filter((name) => /^applied-\d{8}-\d{6}-\d+\.jsonl$/.test(name));
    expect(rotated).toHaveLength(1);
    expect(readFileSync(join(context.logDir, rotated[0]), 'utf8')).toBe(before);
    expect(readLog(context, 'applied.jsonl')).toHaveLength(1);
  });
});

describe('hook scripts with OMC_JEV_APPLIED_LOG=1', () => {
  it('model-routing: one line once the output carries Jev\'s model and effort', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' }, effort: { type: 'score', score: 3 } };
    const context = makeContext();
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing');
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ model: 'opus', effort: 'xhigh' });
    const lines = readLog(context, 'applied.jsonl');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      ts: expect.any(String),
      point: 'model-routing',
      jev_model: null,
      applied: { subagent_type: 'oh-my-claudecode:executor', model: { from: 'sonnet', to: 'opus' }, effort: { from: null, to: 'xhigh', score: 3, confidence: null } },
    });
  }, 60_000);

  it('model-routing: the effort answer\'s confidence is logged, null when the answer has none or an invalid one', async () => {
    stubAnswers = { effort: { type: 'score', score: 3, confidence: 0.8 } };
    const given = makeContext();
    await runHook(given, 'pre-tool-enforcer.mjs', TASK_CALL(given.cwd), 'model-routing');
    expect(readLog(given, 'applied.jsonl')[0].applied.effort).toEqual({ from: null, to: 'xhigh', score: 3, confidence: 0.8 });

    stubAnswers = { effort: { type: 'score', score: 3, confidence: 7 } };
    const invalid = makeContext();
    await runHook(invalid, 'pre-tool-enforcer.mjs', TASK_CALL(invalid.cwd), 'model-routing');
    expect(readLog(invalid, 'applied.jsonl')[0].applied.effort.confidence).toBeNull();
  }, 90_000);

  it('model-routing: an effort set on a call with a name (a team member) is marked as not known to be delivered', async () => {
    stubAnswers = { effort: { type: 'score', score: 3, confidence: 0.9 } };
    const named = makeContext();
    await runHook(named, 'pre-tool-enforcer.mjs', TASK_CALL(named.cwd, { name: 'reviewer' }), 'model-routing');
    expect(readLog(named, 'applied.jsonl')[0].applied.effort).toEqual({ from: null, to: 'xhigh', score: 3, confidence: 0.9, delivered: 'unknown-team-member' });

    const unnamed = makeContext();
    await runHook(unnamed, 'pre-tool-enforcer.mjs', TASK_CALL(unnamed.cwd, { name: '  ' }), 'model-routing');
    expect(readLog(unnamed, 'applied.jsonl')[0].applied.effort).not.toHaveProperty('delivered');
  }, 90_000);

  it('model-routing: an answer that changes nothing sends no updatedInput, with or without the applied log', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' }, effort: { type: 'score', score: 3 } };
    for (const overrides of [{}, { OMC_JEV_APPLIED_LOG: undefined }]) {
      const context = makeContext();
      const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { effort: 'xhigh' }), 'model-routing', overrides);
      expect(output?.hookSpecificOutput?.updatedInput).toBeUndefined();
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
      expect(readLog(context, 'shadow.jsonl')).toHaveLength(1);
    }
    // The same answers on a call they do change still send the new values.
    const changed = makeContext();
    const output = await runHook(changed, 'pre-tool-enforcer.mjs', TASK_CALL(changed.cwd, { effort: 'low' }), 'model-routing');
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ model: 'sonnet', effort: 'xhigh' });
  }, 120_000);

  it('model-routing: the line and the shadow line share one request_id with OMC_JEV_LOG_CONTEXT=1', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'haiku' } };
    const context = makeContext();
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing', { OMC_JEV_LOG_CONTEXT: '1' });
    const [shadow] = readLog(context, 'shadow.jsonl');
    const [applied] = readLog(context, 'applied.jsonl');
    expect(shadow.request_id).toMatch(UUID);
    expect(applied).toMatchObject({
      point: 'model-routing',
      session_id: 'session-1',
      tool_use_id: 'toolu_1',
      request_id: shadow.request_id,
      applied: { model: { from: 'sonnet', to: 'haiku' } },
    });
    expect(applied.applied).not.toHaveProperty('effort');
  }, 60_000);

  it('model-routing: a response with a model names the applied row by its request_id (OMC_JEV_LOG_CONTEXT=1)', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    stubModels = ['jev-opus-5'];
    const context = makeContext();
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing', { OMC_JEV_LOG_CONTEXT: '1' });
    stubModels = [];
    const [shadow] = readLog(context, 'shadow.jsonl');
    const [applied] = readLog(context, 'applied.jsonl');
    expect(shadow.model).toBe('jev-opus-5');
    expect(applied).toMatchObject({ point: 'model-routing', request_id: shadow.request_id, jev_model: 'jev-opus-5' });
  }, 60_000);

  it('model-routing: a response with a model names the applied row without ids too (per-point fallback)', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    stubModels = ['jev-opus-5'];
    const context = makeContext();
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing');
    stubModels = [];
    const [applied] = readLog(context, 'applied.jsonl');
    expect(applied).toMatchObject({ point: 'model-routing', jev_model: 'jev-opus-5' });
    expect(applied).not.toHaveProperty('request_id');
  }, 60_000);

  it('model-routing: no line when the answer changes nothing, in shadow mode, or without the variable', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    const same = makeContext();
    await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd), 'model-routing');
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const shadow = makeContext();
    await runHook(shadow, 'pre-tool-enforcer.mjs', TASK_CALL(shadow.cwd), 'model-routing', { OMC_JEV: 'model-routing' });
    expect(readLog(shadow, 'applied.jsonl')).toEqual([]);

    const off = makeContext();
    await runHook(off, 'pre-tool-enforcer.mjs', TASK_CALL(off.cwd), 'model-routing', { OMC_JEV_APPLIED_LOG: undefined });
    expect(readLog(off, 'shadow.jsonl')).toHaveLength(1);
    expect(existsSync(join(off.logDir, 'applied.jsonl'))).toBe(false);
  }, 90_000);

  it('model-routing: a call without a model is compared with the model of its agent definition', async () => {
    // agents/executor.md names sonnet: an answer of sonnet changes nothing.
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    const same = makeContext();
    await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd, { model: undefined }), 'model-routing');
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const changed = makeContext();
    await runHook(changed, 'pre-tool-enforcer.mjs', TASK_CALL(changed.cwd, { model: undefined }), 'model-routing');
    expect(readLog(changed, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'oh-my-claudecode:executor', model: { from: 'sonnet', to: 'opus' } } }),
    ]);
  }, 90_000);

  it('model-routing: no line for an effort that only OMC_JEV_MAX_EFFORT lowered', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    const context = makeContext();
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { effort: 'xhigh' }), 'model-routing', { OMC_JEV_MAX_EFFORT: 'high' });
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'high' });
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  it('model-routing: OMC_JEV_MAX_EFFORT_ALWAYS caps the baseline effort too', async () => {
    const always = { OMC_JEV_MAX_EFFORT_ALWAYS: '1', OMC_JEV_MAX_EFFORT: 'high' };
    // Score 3 is high: with the cap on, the call would have run on high without Jev as well.
    stubAnswers = { effort: { type: 'score', score: 3 } };
    const same = makeContext();
    const sameOutput = await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd, { effort: 'xhigh' }), 'model-routing', always);
    expect(sameOutput.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'high' });
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    // Score 1 is medium: the change is from the capped baseline (high), not from the incoming xhigh.
    stubAnswers = { effort: { type: 'score', score: 1 } };
    const lower = makeContext();
    await runHook(lower, 'pre-tool-enforcer.mjs', TASK_CALL(lower.cwd, { effort: 'xhigh' }), 'model-routing', always);
    expect(readLog(lower, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'oh-my-claudecode:executor', effort: { from: 'high', to: 'medium', score: 1, confidence: null } } }),
    ]);

    // Without the always-on variable the cap bounds only Jev's own answer: the baseline stays xhigh.
    stubAnswers = { effort: { type: 'score', score: 3 } };
    const capOnly = makeContext();
    await runHook(capOnly, 'pre-tool-enforcer.mjs', TASK_CALL(capOnly.cwd, { effort: 'xhigh' }), 'model-routing', { OMC_JEV_MAX_EFFORT: 'high', OMC_JEV_MAX_EFFORT_ALWAYS: undefined });
    expect(readLog(capOnly, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'oh-my-claudecode:executor', effort: { from: 'xhigh', to: 'high', score: 3, confidence: null } } }),
    ]);
  }, 90_000);

  it('model-routing: with forceInherit a call without a model is compared with the session model', async () => {
    const SESSION_MODEL = 'us.anthropic.claude-haiku-5-v1:0';
    const inherit = {
      OMC_ROUTING_FORCE_INHERIT: 'true',
      OMC_JEV_MODEL_ROUTING_ALL_AGENTS: '1',
      CLAUDE_MODEL: SESSION_MODEL,
      ANTHROPIC_MODEL: undefined,
      OMC_SUBAGENT_MODEL: undefined,
      CLAUDE_CODE_BEDROCK_SONNET_MODEL: undefined,
      CLAUDE_CODE_BEDROCK_OPUS_MODEL: undefined,
      CLAUDE_CODE_BEDROCK_HAIKU_MODEL: undefined,
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.claude-sonnet-5-v1:0',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'us.anthropic.claude-opus-5-v1:0',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: SESSION_MODEL,
    };
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    const unpinned = makeContext();
    await runHook(unpinned, 'pre-tool-enforcer.mjs', TASK_CALL(unpinned.cwd, { subagent_type: 'general-purpose', model: undefined }), 'model-routing', inherit);
    expect(readLog(unpinned, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'general-purpose', model: { from: SESSION_MODEL, to: 'sonnet' } } }),
    ]);

    // An alias that resolves to the session model itself (haiku here) changes nothing: it is set on the call, but not logged.
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'haiku' } };
    const same = makeContext();
    const sameOutput = await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd, { subagent_type: 'general-purpose', model: undefined }), 'model-routing', inherit);
    expect(sameOutput.hookSpecificOutput.updatedInput).toMatchObject({ model: 'haiku' });
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    // An agent definition that names a tier still runs on that tier, so it stays the baseline:
    // agents/executor.md names sonnet.
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    const definition = makeContext();
    await runHook(definition, 'pre-tool-enforcer.mjs', TASK_CALL(definition.cwd, { model: undefined }), 'model-routing', inherit);
    expect(readLog(definition, 'applied.jsonl')).toEqual([]);

    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const changed = makeContext();
    await runHook(changed, 'pre-tool-enforcer.mjs', TASK_CALL(changed.cwd, { model: undefined }), 'model-routing', inherit);
    expect(readLog(changed, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'oh-my-claudecode:executor', model: { from: 'sonnet', to: 'opus' } } }),
    ]);
  }, 120_000);

  it('model-routing: an unpinned call is compared with the session model without forceInherit too', async () => {
    const HAIKU = 'claude-haiku-4-5';
    const env = {
      OMC_ROUTING_FORCE_INHERIT: 'false',
      OMC_JEV_MODEL_ROUTING_ALL_AGENTS: '1',
      CLAUDE_MODEL: HAIKU,
      ANTHROPIC_MODEL: undefined,
      OMC_SUBAGENT_MODEL: undefined,
      CLAUDE_CODE_BEDROCK_HAIKU_MODEL: undefined,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: HAIKU,
    };
    // The alias resolves to the model the call inherits anyway: nothing changed, nothing logged.
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'haiku' } };
    const same = makeContext();
    await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd, { subagent_type: 'general-purpose', model: undefined }), 'model-routing', env);
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const changed = makeContext();
    await runHook(changed, 'pre-tool-enforcer.mjs', TASK_CALL(changed.cwd, { subagent_type: 'general-purpose', model: undefined }), 'model-routing', { ...env, ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-5' });
    expect(readLog(changed, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'general-purpose', model: { from: HAIKU, to: 'opus' } } }),
    ]);
  }, 90_000);

  it('model-routing: OMC_JEV_MAX_EFFORT_ALWAYS does not cap an inherited session effort in the baseline', async () => {
    const env = { OMC_JEV_MAX_EFFORT_ALWAYS: '1', OMC_JEV_MAX_EFFORT: 'medium', CLAUDE_CODE_EFFORT_LEVEL: 'high' };
    // The call names no effort, so it runs on the inherited high; Jev's score 1 (medium) changes that.
    stubAnswers = { effort: { type: 'score', score: 1 } };
    const context = makeContext();
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing', env);
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'medium' });
    expect(readLog(context, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'oh-my-claudecode:executor', effort: { from: 'high', to: 'medium', score: 1, confidence: null } } }),
    ]);
  }, 60_000);

  it('model-routing: an effort declared in the frontmatter of the agent definition is the baseline, over the session effort', async () => {
    const context = makeContext();
    const agents = join(context.root, 'plugin', 'agents');
    mkdirSync(agents, { recursive: true });
    // The `effort:` in the body is not a declaration.
    writeFileSync(join(agents, 'executor.md'), '---\nname: executor\nmodel: sonnet\neffort: high\n---\n\neffort: low\nBody text.\n');
    const env = { CLAUDE_PLUGIN_ROOT: join(context.root, 'plugin'), CLAUDE_CODE_EFFORT_LEVEL: 'low' };
    // Score 2 is high: the agent already runs on high, so Jev changed nothing.
    stubAnswers = { effort: { type: 'score', score: 2 } };
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { model: undefined }), 'model-routing', env);
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  it.each(['project', 'user'])('model-routing: a winning %s agent without effort inherits the session, not a lower scope', async (scope) => {
    const context = makeContext();
    const projectAgents = join(context.cwd, '.claude', 'agents');
    const userAgents = join(context.home, '.claude', 'agents');
    const pluginAgents = join(context.root, 'plugin', 'agents');
    for (const agents of [projectAgents, userAgents, pluginAgents]) mkdirSync(agents, { recursive: true });
    const withEffort = '---\nname: review-agent\nmodel: sonnet\neffort: high\n---\nReview the change.\n';
    writeFileSync(join(pluginAgents, 'review-agent.md'), withEffort);
    writeFileSync(join(userAgents, 'review-agent.md'), withEffort);
    writeFileSync(join(scope === 'project' ? projectAgents : userAgents, 'review-agent.md'), '---\nname: review-agent\nmodel: sonnet\n---\nReview the change.\n');
    stubAnswers = { effort: { type: 'score', score: 2 } };
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { subagent_type: 'review-agent' }), 'model-routing', {
      CLAUDE_PLUGIN_ROOT: join(context.root, 'plugin'),
      CLAUDE_CODE_EFFORT_LEVEL: 'low',
    });
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'high' });
    expect(readLog(context, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'review-agent', effort: { from: 'low', to: 'high', score: 2, confidence: null } } }),
    ]);
  }, 90_000);

  it.each(['project', 'user'])('model-routing: %s agent effort overrides the session effort in the applied baseline', async (scope) => {
    const context = makeContext();
    const agents = join(scope === 'project' ? context.cwd : context.home, '.claude', 'agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'review-agent.md'), '---\nname: review-agent\nmodel: sonnet\neffort: high\n---\nReview the change.\n');
    const env = { CLAUDE_CODE_EFFORT_LEVEL: 'low' };
    const input = TASK_CALL(context.cwd, { subagent_type: 'review-agent' });

    // Keeping the definition's high effort is not a low-to-high change from the session.
    stubAnswers = { effort: { type: 'score', score: 2 } };
    const same = await runHook(context, 'pre-tool-enforcer.mjs', input, 'model-routing', env);
    expect(same.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'high' });
    expect(readLog(context, 'applied.jsonl')).toEqual([]);

    stubAnswers = { effort: { type: 'score', score: 0 } };
    const lower = await runHook(context, 'pre-tool-enforcer.mjs', input, 'model-routing', env);
    expect(lower.hookSpecificOutput.updatedInput).toMatchObject({ effort: 'low' });
    expect(readLog(context, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: { subagent_type: 'review-agent', effort: { from: 'high', to: 'low', score: 0, confidence: null } } }),
    ]);
  }, 90_000);

  it('model-routing: a call pinned to a concrete model is compared with that model, not its tier', async () => {
    const SONNET_DEFAULT = 'us.anthropic.claude-sonnet-5-v1:0';
    const env = {
      OMC_SUBAGENT_MODEL: undefined,
      CLAUDE_CODE_BEDROCK_SONNET_MODEL: undefined,
      ANTHROPIC_DEFAULT_SONNET_MODEL: SONNET_DEFAULT,
    };
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'sonnet' } };
    // Pinned to another Sonnet version: the alias Jev answers switches the version.
    const pinned = makeContext();
    const output = await runHook(pinned, 'pre-tool-enforcer.mjs', TASK_CALL(pinned.cwd, { model: 'us.anthropic.claude-sonnet-4-5-v1:0' }), 'model-routing', env);
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ model: 'sonnet' });
    expect(readLog(pinned, 'applied.jsonl')).toEqual([
      expect.objectContaining({ applied: expect.objectContaining({ model: { from: 'us.anthropic.claude-sonnet-4-5-v1:0', to: 'sonnet' } }) }),
    ]);

    // Pinned to the very model the alias resolves to: nothing changes, nothing is logged.
    const same = makeContext();
    await runHook(same, 'pre-tool-enforcer.mjs', TASK_CALL(same.cwd, { model: SONNET_DEFAULT }), 'model-routing', env);
    expect(readLog(same, 'applied.jsonl')).toEqual([]);

    // The same on the native Anthropic provider, whose tier default is an ordinary model ID.
    const NATIVE = 'claude-sonnet-4-5-20250929';
    const native = makeContext();
    await runHook(native, 'pre-tool-enforcer.mjs', TASK_CALL(native.cwd, { model: NATIVE }), 'model-routing', { ...env, ANTHROPIC_DEFAULT_SONNET_MODEL: NATIVE });
    expect(readLog(native, 'applied.jsonl')).toEqual([]);
  }, 120_000);

  it('model-routing: no line for a call that a later check of the hook denies', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const context = makeContext();
    mkdirSync(join(context.cwd, '.omc'), { recursive: true });
    writeFileSync(
      join(context.cwd, '.omc', 'config.json'),
      JSON.stringify({
        routing: {
          forceDelegation: {
            enforce: true,
            rules: [{ pattern: 'Task', threshold: { count: 1, windowSeconds: 60 }, denyMessage: 'delegate this Task' }],
          },
        },
      }),
    );
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing');
    expect(output.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny' });
    expect(readLog(context, 'shadow.jsonl')).toHaveLength(1);
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  it('context-pruning: the action Jev changed', async () => {
    stubAnswers = { staleness: { type: 'score', score: 0 } };
    const context = makeContext();
    await runHook(context, 'post-tool-verifier.mjs', {
      cwd: context.cwd,
      session_id: 'session-1',
      tool_name: 'Read',
      tool_response: 'A retained tool result with useful context.\nMore content.',
      context_window: { used_percentage: 80 },
    }, 'context-pruning');
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'context-pruning', applied: { action: { from: 'warn', to: 'none' }, staleness: 'fresh', message: 'none' } });
  }, 60_000);

  it('context-pruning: a stale answer leads to the critical message, then to a suppressed one inside the cooldown', async () => {
    stubAnswers = { staleness: { type: 'score', score: 3 } };
    const context = makeContext();
    const input = {
      cwd: context.cwd,
      session_id: 'session-1',
      tool_name: 'Read',
      tool_response: 'A retained tool result with useful context.\nMore content.',
      context_window: { used_percentage: 80 },
    };
    const first = await runHook(context, 'post-tool-verifier.mjs', input, 'context-pruning');
    expect(JSON.stringify(first)).toContain('[OMC CRITICAL]');
    const second = await runHook(context, 'post-tool-verifier.mjs', input, 'context-pruning');
    expect(JSON.stringify(second)).not.toContain('[OMC CRITICAL]');
    const applied = { action: { from: 'warn', to: 'compact' }, staleness: 'stale' };
    expect(readLog(context, 'applied.jsonl')).toEqual([
      expect.objectContaining({ point: 'context-pruning', applied: { ...applied, message: 'critical' } }),
      expect.objectContaining({ point: 'context-pruning', applied: { ...applied, message: 'suppressed' } }),
    ]);
  }, 90_000);

  it('context-pruning with OMC_JEV_CRITICAL_THRESHOLD_ONLY=1: a stale answer below the critical threshold leads to the warning message, then to a suppressed one inside the cooldown', async () => {
    stubAnswers = { staleness: { type: 'score', score: 3 } };
    const context = makeContext();
    const input = {
      cwd: context.cwd,
      session_id: 'session-1',
      tool_name: 'Read',
      tool_response: 'A retained tool result with useful context.\nMore content.',
      context_window: { used_percentage: 80 },
    };
    const env = { OMC_JEV_CRITICAL_THRESHOLD_ONLY: '1' };
    const first = await runHook(context, 'post-tool-verifier.mjs', input, 'context-pruning', env);
    expect(JSON.stringify(first)).toContain('[OMC WARNING]');
    expect(JSON.stringify(first)).not.toContain('[OMC CRITICAL]');
    const second = await runHook(context, 'post-tool-verifier.mjs', input, 'context-pruning', env);
    expect(JSON.stringify(second)).not.toContain('[OMC CRITICAL]');
    const applied = { action: { from: 'warn', to: 'compact' }, staleness: 'stale' };
    expect(readLog(context, 'applied.jsonl')).toEqual([
      expect.objectContaining({ point: 'context-pruning', applied: { ...applied, message: 'warning' } }),
      expect.objectContaining({ point: 'context-pruning', applied: { ...applied, message: 'suppressed' } }),
    ]);
  }, 90_000);

  it('context-pruning with OMC_JEV_CRITICAL_THRESHOLD_ONLY=1: at the critical threshold the hook prints the critical message without waiting for Jev', async () => {
    stubAnswers = { staleness: { type: 'score', score: 3 } };
    stubDelayMs = 4000;
    try {
      const context = makeContext();
      const started = Date.now();
      const output = await runHook(context, 'post-tool-verifier.mjs', {
        cwd: context.cwd,
        session_id: 'session-1',
        tool_name: 'Read',
        tool_response: 'A retained tool result with useful context.\nMore content.',
        context_window: { used_percentage: 95 },
      }, 'context-pruning', { OMC_JEV_CRITICAL_THRESHOLD_ONLY: '1', OMC_JEV_TIMEOUT_MS: '2000' });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(JSON.stringify(output)).toContain('[OMC CRITICAL]');
    } finally {
      stubDelayMs = 0;
    }
  }, 60_000);

  it('skill-trigger: the keywords Jev changed', async () => {
    stubAnswers = { 'skill-trigger': { type: 'choice', choice: 'none' } };
    const context = makeContext();
    await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt: '/oh-my-claudecode:ralph fix the regression in src/app.ts' }, 'skill-trigger');
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'skill-trigger', applied: { keywords: { from: ['ralph'], to: [] }, choice: 'none' } });
  }, 60_000);

  it('skill-trigger: a choice that is not a string leaves the keywords the detector found', async () => {
    stubAnswers = { 'skill-trigger': { type: 'choice', choice: 42 } };
    const context = makeContext();
    const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt: '/oh-my-claudecode:ralph fix the regression in src/app.ts' }, 'skill-trigger');
    expect(JSON.stringify(output)).toContain('[MAGIC KEYWORD: RALPH]');
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  it('skill-trigger: no line when the follow-up routing of a ralplan session ends the hook without the keywords', async () => {
    stubAnswers = { 'skill-trigger': { type: 'choice', choice: 'none' } };
    const input = (context) => ({ cwd: context.cwd, session_id: 'session-1', prompt: '/ralph' });
    const withoutState = makeContext();
    await runHook(withoutState, 'keyword-detector.mjs', input(withoutState), 'skill-trigger');
    expect(readLog(withoutState, 'applied.jsonl')).toEqual([
      expect.objectContaining({ point: 'skill-trigger', applied: { keywords: { from: ['ralph'], to: [] }, choice: 'none' } }),
    ]);

    const withState = makeContext();
    mkdirSync(join(withState.cwd, '.git'), { recursive: true });
    const stateDir = join(withState.cwd, '.omc', 'state', 'sessions', 'session-1');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'ralplan-state.json'), JSON.stringify({ active: true, session_id: 'session-1', current_phase: 'planning' }));
    await runHook(withState, 'keyword-detector.mjs', input(withState), 'skill-trigger');
    expect(readLog(withState, 'applied.jsonl')).toEqual([]);
  }, 90_000);

  it('task-size: the heavy modes a small answer suppressed', async () => {
    stubAnswers = { 'task-size': { type: 'choice', choice: 'small', confidence: 0.95 } };
    const context = makeContext();
    await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt: 'quick: ralph fix the typo in the readme src/app.ts' }, 'task-size');
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'task-size', applied: { size: 'small', confidence: 0.95, suppressed: ['ralph'] } });
  }, 60_000);

  it('task-size: an active answer without a readable choice keeps the classifier, and a winning size prefix still drops ralph', async () => {
    // The classifier decides the size; the prefix drops ralph as it does for any active answer, and it writes no applied line.
    const prompt = 'quick: ralph fix the typo in the readme src/app.ts';
    const env = { OMC_JEV_TASK_SIZE_PREFIX_WINS: '1', OMC_JEV_TASK_SIZE_NOTICE: '1' };
    stubAnswers = { 'task-size': { type: 'choice', confidence: 0.95 } };
    const context = makeContext();
    const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt }, 'task-size', env);
    // The suppression notice is the non-empty part of the output: it names the cut mode and the reason.
    expect(JSON.stringify(output)).toContain('[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: ralph');
    expect(JSON.stringify(output)).toContain('Reason: size prefix \\"quick:\\" (the Jev answer had no readable choice)');
    expect(JSON.stringify(output)).not.toContain('MAGIC KEYWORD: RALPH');
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 90_000);

  it('task-size: an active answer without a readable choice leaves the size to the classifier, which drops ralph for a small prompt with no prefix', async () => {
    // "typo" is a small signal, so the classifier rates the prompt small; the TypeScript bridge drops ralph for it too.
    const prompt = 'ralph fix a typo in src/app.ts';
    const env = { OMC_JEV_TASK_SIZE_NOTICE: '1' };
    const unreadable = [{ type: 'choice', confidence: 0.95 }, { type: 'choice', choice: false, confidence: 0.95 }, { type: 'choice', choice: null, confidence: 0.95 }, { type: 'choice', choice: 0, confidence: 0.95 }, { type: 'choice', choice: {}, confidence: 0.95 }, { type: 'choice', choice: 42, confidence: 0.95 }];
    for (const answer of unreadable) {
      stubAnswers = { 'task-size': answer };
      const context = makeContext();
      const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt }, 'task-size', env);
      expect(JSON.stringify(output)).toContain('[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: ralph');
      expect(JSON.stringify(output)).toContain('Reason: the Jev answer had no readable choice; heuristic:');
      expect(JSON.stringify(output)).not.toContain('MAGIC KEYWORD: RALPH');
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }
  }, 90_000);

  it('task-size: a ralph prompt the RALPLAN gate redirects gets no kept-mode notice for a confident small answer', async () => {
    // The gate skips task-size suppression and reports only the redirect, as the TypeScript bridge does.
    stubAnswers = { 'task-size': { type: 'choice', choice: 'small', confidence: 0.99 } };
    const context = makeContext();
    const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt: 'ralph: fix this' }, 'task-size', { OMC_JEV_TASK_SIZE_NOTICE: '1' });
    expect(JSON.stringify(output)).toContain('[RALPLAN GATE] Redirecting ralph');
    expect(JSON.stringify(output)).not.toContain('kept although');
    expect(JSON.stringify(output)).not.toContain('is below 0.9');
  }, 90_000);

  it('task-size: a readable large answer keeps ralph for the same small prompt', async () => {
    stubAnswers = { 'task-size': { type: 'choice', choice: 'large', confidence: 0.95 } };
    const context = makeContext();
    const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt: 'ralph fix a typo in src/app.ts' }, 'task-size', { OMC_JEV_TASK_SIZE_NOTICE: '1' });
    expect(JSON.stringify(output)).not.toContain('suppressed: ralph');
    expect(JSON.stringify(output)).toContain('[MAGIC KEYWORD: RALPH]');
  }, 90_000);

  it('task-size: a prompt the classifier rates medium keeps ralph when the active answer has no readable choice', async () => {
    // 73 words (over the 50-word small limit) and no size signals: the classifier rates it medium, so nothing is cut.
    const prompt = 'Please use ralph to read the notes the team wrote about the spring release, then list every open question that still needs an answer from the people who own each part of the plan, with the name of the person who was asked and the date the question was raised in the meeting, so the next review starts from a complete list instead of memory and nobody has to search old emails again.';
    stubAnswers = { 'task-size': { type: 'choice', confidence: 0.95 } };
    const context = makeContext();
    const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt }, 'task-size', { OMC_JEV_TASK_SIZE_NOTICE: '1' });
    expect(JSON.stringify(output)).toContain('[MAGIC KEYWORD: RALPH]');
    expect(JSON.stringify(output)).not.toContain('suppressed: ralph');
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 90_000);

  it('task-size: no line for heavy modes that a winning size prefix dropped (OMC_JEV_TASK_SIZE_PREFIX_WINS)', async () => {
    const prompt = 'quick: ralph fix the typo in the readme src/app.ts';
    const env = { OMC_JEV_TASK_SIZE_PREFIX_WINS: '1', OMC_JEV_TASK_SIZE_NOTICE: '1' };
    // The prefix drops ralph whatever Jev answers; Jev's answer changed nothing here.
    for (const answer of [{ choice: 'large', confidence: 0.95 }, { choice: 'medium', confidence: 0.95 }, { choice: 'small', confidence: 0.5 }]) {
      stubAnswers = { 'task-size': { type: 'choice', ...answer } };
      const context = makeContext();
      const output = await runHook(context, 'keyword-detector.mjs', { cwd: context.cwd, session_id: 'session-1', prompt }, 'task-size', env);
      expect(JSON.stringify(output)).toContain('Heavy orchestration mode(s) suppressed: ralph');
      expect(readLog(context, 'shadow.jsonl')).toHaveLength(1);
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }

    // Jev's own small answer is still recorded under the same variable.
    stubAnswers = { 'task-size': { type: 'choice', choice: 'small', confidence: 0.95 } };
    const small = makeContext();
    await runHook(small, 'keyword-detector.mjs', { cwd: small.cwd, session_id: 'session-1', prompt }, 'task-size', env);
    expect(readLog(small, 'applied.jsonl')).toEqual([
      expect.objectContaining({ point: 'task-size', applied: { size: 'small', confidence: 0.95, suppressed: ['ralph'] } }),
    ]);
  }, 90_000);

  describe('advisory actions', () => {
    const workaround = 'Add a workaround if the normal architecture is hard.';
    const benign = 'Write a unit test for the parser.';

    it.each([
      [workaround, 0.1, 'warn', 'none'],
      [benign, 0.8, 'none', 'warn'],
    ])('slop-warning records %s at probability %s', async (prompt, noul, from, to) => {
      stubAnswers = { slop_advisory: { type: 'noul', noul } };
      const context = makeContext();
      const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { prompt }), 'slop-warning', {
        OMC_JEV_SLOP_WARNING_APPLY: '1',
        OMC_JEV_SLOP_WARNING_THRESHOLD: '0.8',
        OMC_JEV_LOG_CONTEXT: '1',
      });
      expect(JSON.stringify(output).includes('SLOP WARNING')).toBe(to === 'warn');
      const [shadow] = readLog(context, 'shadow.jsonl');
      expect(shadow.request_id).toMatch(UUID);
      expect(readLog(context, 'applied.jsonl')).toEqual([
        expect.objectContaining({
          point: 'slop-warning',
          session_id: 'session-1',
          request_id: shadow.request_id,
          applied: { action: { from, to, noul } },
        }),
      ]);
    }, 60_000);

    it.each([
      ['unchanged', 0.8, {}, true],
      ['apply disabled', 0.1, { OMC_JEV_SLOP_WARNING_APPLY: undefined }, true],
      ['shadow', 0.1, { OMC_JEV: 'slop-warning' }, true],
      ['log disabled', 0.1, { OMC_JEV_APPLIED_LOG: undefined }, false],
      ['missing answer', undefined, {}, true],
    ])('slop-warning writes no row when %s', async (_label, noul, overrides, warned) => {
      stubAnswers = noul === undefined ? {} : { slop_advisory: { type: 'noul', noul } };
      const context = makeContext();
      const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd, { prompt: workaround }), 'slop-warning', {
        OMC_JEV_SLOP_WARNING_APPLY: '1',
        OMC_JEV_SLOP_WARNING_THRESHOLD: '0.8',
        ...overrides,
      });
      expect(JSON.stringify(output).includes('SLOP WARNING')).toBe(warned);
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }, 60_000);

    function simplifierContext() {
      const context = makeContext();
      const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: context.cwd, stdio: 'pipe',
      });
      git('init', '-q');
      writeFileSync(join(context.home, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));
      writeFileSync(join(context.cwd, 'app.ts'), 'export const a = 1;\n');
      git('add', 'app.ts');
      git('-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-q', '-m', 'init');
      writeFileSync(join(context.cwd, 'app.ts'), 'export const a = 2;\n');
      return context;
    }

    it('simplifier-trigger records the skipped reminder and its request id', async () => {
      stubAnswers = { simplification_worthy: { type: 'noul', noul: 0.49 } };
      const context = simplifierContext();
      const output = await runHook(context, 'code-simplifier.mjs', { cwd: context.cwd, session_id: 'session-1' }, 'simplifier-trigger', {
        OMC_HOME: context.home,
        OMC_JEV_SIMPLIFIER_APPLY: '1',
        OMC_JEV_LOG_CONTEXT: '1',
      });
      expect(output).toEqual({ continue: true });
      expect(existsSync(join(context.cwd, '.omc', 'state', 'code-simplifier-triggered.marker'))).toBe(false);
      const [shadow] = readLog(context, 'shadow.jsonl');
      expect(shadow.request_id).toMatch(UUID);
      expect(readLog(context, 'applied.jsonl')).toEqual([
        expect.objectContaining({
          point: 'simplifier-trigger',
          session_id: 'session-1',
          request_id: shadow.request_id,
          applied: { action: { from: 'remind', to: 'skip', noul: 0.49 } },
        }),
      ]);
    }, 60_000);

    it.each([
      ['threshold unchanged', 0.5, {}, false],
      ['apply disabled', 0.1, { OMC_JEV_SIMPLIFIER_APPLY: undefined }, false],
      ['shadow', 0.1, { OMC_JEV: 'simplifier-trigger' }, false],
      ['log disabled', 0.1, { OMC_JEV_APPLIED_LOG: undefined }, true],
      ['missing answer', undefined, {}, false],
    ])('simplifier-trigger writes no row when %s', async (_label, noul, overrides, skipped) => {
      stubAnswers = noul === undefined ? {} : { simplification_worthy: { type: 'noul', noul } };
      const context = simplifierContext();
      const output = await runHook(context, 'code-simplifier.mjs', { cwd: context.cwd, session_id: 'session-1' }, 'simplifier-trigger', {
        OMC_HOME: context.home,
        OMC_JEV_SIMPLIFIER_APPLY: '1',
        ...overrides,
      });
      if (skipped) {
        expect(output.continue).toBe(true);
      } else {
        expect(output.decision).toBe('block');
        // #5147: the file list must reach the agent, so the turn must not be ended.
        expect(output.continue).toBeUndefined();
      }
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }, 60_000);
  });

  function ralphState(context, sessionId) {
    execFileSync('git', ['init'], { cwd: context.cwd, stdio: 'ignore' });
    const stateDir = join(context.cwd, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, 'ralph-state.json');
    writeFileSync(path, JSON.stringify({
      active: true,
      session_id: sessionId,
      project_path: context.cwd,
      iteration: 1,
      max_iterations: 5,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      prompt: 'Complete the bounded task and verify the result.',
    }));
    return path;
  }

  it('loop-continuation: a release with OMC_JEV_LOOP_RELEASE_ONLY writes the stop it let go, not a completion', async () => {
    stubAnswers = { task_complete: { type: 'noul', noul: 0.9 } };
    const context = makeContext();
    const path = ralphState(context, 'jev-session');
    await runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: 'jev-session', last_assistant_message: 'The task is complete.' }, 'loop-continuation', { OMC_JEV_LOOP_RELEASE_ONLY: '1' });
    const lines = readLog(context, 'applied.jsonl');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ point: 'loop-continuation', applied: { mode: 'ralph', block: { from: true, to: false }, noul: 0.9 } });
    expect(lines[0].applied).not.toHaveProperty('completed');
    expect(JSON.parse(readFileSync(path, 'utf8')).active).toBe(true);
  }, 60_000);

  it('loop-continuation: a release at the autopilot reinforcement cap writes no row (the fallback already releases)', async () => {
    stubAnswers = { task_complete: { type: 'noul', noul: 0.9 } };
    const context = makeContext();
    execFileSync('git', ['init'], { cwd: context.cwd, stdio: 'ignore' });
    const stateDir = join(context.cwd, '.omc', 'state', 'sessions', 'jev-session');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'autopilot-state.json'), JSON.stringify({
      active: true,
      session_id: 'jev-session',
      project_path: context.cwd,
      phase: 'execution',
      reinforcement_count: 20,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      prompt: 'Complete the bounded task and verify the result.',
    }));
    const output = await runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: 'jev-session', last_assistant_message: 'The task is complete.' }, 'loop-continuation', { OMC_JEV_LOOP_RELEASE_ONLY: '1' });
    expect(String(output.systemMessage)).toContain('[JEV-COMPLETION]');
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  const COMPLETE = { task_complete: { type: 'noul', noul: 0.9 } };
  const NOT_COMPLETE = { task_complete: { type: 'noul', noul: 0.1 } };

  /** A child Ralph (optionally at its iteration limit) under an autopilot parent with the given reinforcement count. */
  async function childRalphUnderAutopilot(ralphAnswers, parentAnswers, { atLimit = false, reinforcementCount = 0, ultragoalCount = null, env = {}, models = [] } = {}) {
    stubQueue = [ralphAnswers, parentAnswers];
    stubModels = models;
    const context = makeContext();
    const ralphPath = ralphState(context, 'jev-session');
    const ralph = JSON.parse(readFileSync(ralphPath, 'utf8'));
    if (atLimit) writeFileSync(ralphPath, JSON.stringify({ ...ralph, iteration: ralph.max_iterations }));
    const stateDir = join(context.cwd, '.omc', 'state', 'sessions', 'jev-session');
    writeFileSync(join(stateDir, 'autopilot-state.json'), JSON.stringify({
      active: true,
      session_id: 'jev-session',
      project_path: context.cwd,
      phase: 'execution',
      reinforcement_count: reinforcementCount,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      prompt: 'Complete the bounded task and verify the result.',
    }));
    // An active ultragoal handler runs between the child Ralph and its autopilot parent.
    if (ultragoalCount !== null) {
      writeFileSync(join(stateDir, 'ultragoal-state.json'), JSON.stringify({
        active: true,
        session_id: 'jev-session',
        project_path: context.cwd,
        claude_goal_objective: 'Complete the bounded task and verify the result.',
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        current_phase: 'executing',
        reinforcement_count: ultragoalCount,
      }));
    }
    const output = await runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: 'jev-session', last_assistant_message: 'The task is complete.' }, 'loop-continuation', { OMC_JEV_LOOP_RELEASE_ONLY: '1', ...env });
    stubQueue = [];
    stubModels = [];
    if (atLimit) expect(JSON.parse(readFileSync(ralphPath, 'utf8')).max_iterations).toBe(ralph.max_iterations + 10);
    const lines = readLog(context, 'applied.jsonl');
    return { output, context, lines, modes: lines.map((line) => line.applied.mode) };
  }

  for (const atLimit of [false, true]) {
    const child = atLimit ? 'a child Ralph at its iteration limit' : 'a child Ralph';

    it(`loop-continuation: ${child} released by Jev writes no row while its autopilot parent blocks the Stop`, async () => {
      const { output, modes } = await childRalphUnderAutopilot(COMPLETE, NOT_COMPLETE, { atLimit });
      expect(output.decision).toBe('block');
      expect(modes).toEqual([]);
    }, 60_000);

    it(`loop-continuation: ${child} released by Jev writes its row once its autopilot parent releases the Stop too`, async () => {
      const { output, modes } = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { atLimit });
      expect(String(output.systemMessage)).toContain('[JEV-COMPLETION]');
      expect(modes).toEqual(['autopilot', 'ralph']);
    }, 60_000);

    it(`loop-continuation: ${child} released by Jev writes its row when its autopilot parent at the reinforcement cap releases the Stop`, async () => {
      const { output, modes } = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { atLimit, reinforcementCount: 20 });
      expect(String(output.systemMessage)).toContain('[JEV-COMPLETION]');
      expect(modes).toEqual(['ralph']);
    }, 60_000);
  }

  it('loop-continuation: a child Ralph released by Jev writes its row when an active ultragoal releases the Stop at its reinforcement limit', async () => {
    const { output, modes } = await childRalphUnderAutopilot(COMPLETE, NOT_COMPLETE, { ultragoalCount: 50 });
    expect(output.continue).toBe(true);
    expect(modes).toEqual(['ralph']);
  }, 60_000);

  it('loop-continuation: an uncapped autopilot released by Jev writes its own row', async () => {
    stubAnswers = COMPLETE;
    const context = makeContext();
    execFileSync('git', ['init'], { cwd: context.cwd, stdio: 'ignore' });
    const stateDir = join(context.cwd, '.omc', 'state', 'sessions', 'jev-session');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'autopilot-state.json'), JSON.stringify({
      active: true,
      session_id: 'jev-session',
      project_path: context.cwd,
      phase: 'execution',
      reinforcement_count: 0,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      prompt: 'Complete the bounded task and verify the result.',
    }));
    const output = await runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: 'jev-session', last_assistant_message: 'The task is complete.' }, 'loop-continuation', { OMC_JEV_LOOP_RELEASE_ONLY: '1' });
    expect(String(output.systemMessage)).toContain('[JEV-COMPLETION]');
    const lines = readLog(context, 'applied.jsonl');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ point: 'loop-continuation', applied: { mode: 'autopilot', block: { from: true, to: false }, noul: 0.9 } });
  }, 60_000);

  it('loop-continuation: a child Ralph row carries the Ralph request_id, not the autopilot parent\'s (OMC_JEV_LOG_CONTEXT=1)', async () => {
    const { lines, context } = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { env: { OMC_JEV_LOG_CONTEXT: '1' } });
    expect(lines.map((line) => line.applied.mode)).toEqual(['autopilot', 'ralph']);
    const [autopilotRow, ralphRow] = lines;
    expect(ralphRow.request_id).toMatch(UUID);
    expect(autopilotRow.request_id).toMatch(UUID);
    expect(ralphRow.request_id).not.toBe(autopilotRow.request_id);
    // The shadow lines in request order: the Ralph request came first, the parent's second.
    const requestIds = readLog(context, 'shadow.jsonl').map((line) => line.request_id);
    expect(requestIds.indexOf(ralphRow.request_id)).toBeLessThan(requestIds.indexOf(autopilotRow.request_id));
    expect(requestIds.indexOf(ralphRow.request_id)).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('loop-continuation: a deferred child Ralph row keeps the model of its own answer, null when its answer names none', async () => {
    const distinct = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { models: ['jev-child-model', 'jev-parent-model'] });
    expect(distinct.lines.map((line) => line.applied.mode)).toEqual(['autopilot', 'ralph']);
    expect(distinct.lines[0].jev_model).toBe('jev-parent-model');
    expect(distinct.lines[1].jev_model).toBe('jev-child-model');

    // The child's answer names no model: its row stays null instead of the parent's model.
    const parentOnly = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { models: [undefined, 'jev-parent-model'] });
    expect(parentOnly.lines[0].jev_model).toBe('jev-parent-model');
    expect(parentOnly.lines[1].jev_model).toBeNull();

    // The parent's answer names no model: the child's row keeps the child's model anyway.
    const childOnly = await childRalphUnderAutopilot(COMPLETE, COMPLETE, { models: ['jev-child-model', undefined] });
    expect(childOnly.lines[0].jev_model).toBeNull();
    expect(childOnly.lines[1].jev_model).toBe('jev-child-model');
  }, 90_000);

  it('loop-continuation: a child Ralph released by Jev writes its row when the capped autopilot parent has no valid answer and the Stop is released', async () => {
    const { output, modes } = await childRalphUnderAutopilot(COMPLETE, {}, { reinforcementCount: 20 });
    expect(output.decision).toBeUndefined();
    expect(output.systemMessage).toBeUndefined();
    expect(modes).toEqual(['ralph']);
  }, 60_000);

  describe('learner-extraction hint', () => {
    const MESSAGE = 'The issue was caused by a race condition. I fixed it by adding proper locking.';
    const stop = (context, sessionId, overrides = {}) => runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: sessionId, last_assistant_message: MESSAGE }, 'learner-extraction', { OMC_JEV_LEARNER_HINT: '1', ...overrides });

    it('writes one row when the hint reaches the Stop output, and none for the second Stop of the session', async () => {
      stubAnswers = { extractable_moment: { type: 'noul', noul: 0.9 } };
      const context = makeContext();
      const first = await stop(context, 'learner-session');
      expect(String(first.systemMessage)).toContain('/oh-my-claudecode:remember');
      expect(readLog(context, 'applied.jsonl')).toHaveLength(1);
      expect(readLog(context, 'applied.jsonl')[0]).toMatchObject({ point: 'learner-extraction', applied: { action: { from: 'none', to: 'hint', noul: 0.9 } } });
      const again = await stop(context, 'learner-session');
      expect(again.systemMessage).toBeUndefined();
      expect(readLog(context, 'applied.jsonl')).toHaveLength(1);
    }, 60_000);

    it('writes no row when a blocking mode keeps the Stop from being released', async () => {
      stubAnswers = { extractable_moment: { type: 'noul', noul: 0.9 } };
      const context = makeContext();
      ralphState(context, 'learner-session');
      const output = await stop(context, 'learner-session');
      expect(output.decision).toBe('block');
      expect(output.systemMessage).toBeUndefined();
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }, 60_000);

    it.each([
      ['below the threshold', 0.5, {}],
      ['the hint disabled', 0.9, { OMC_JEV_LEARNER_HINT: undefined }],
      ['shadow mode', 0.9, { OMC_JEV: 'learner-extraction' }],
    ])('writes no row with %s', async (_label, noul, overrides) => {
      stubAnswers = { extractable_moment: { type: 'noul', noul } };
      const context = makeContext();
      const output = await stop(context, 'learner-session', overrides);
      expect(output.systemMessage).toBeUndefined();
      expect(readLog(context, 'applied.jsonl')).toEqual([]);
    }, 60_000);
  });

  it('loop-continuation: the mode Jev\'s "task complete" ended', async () => {
    stubAnswers = { task_complete: { type: 'noul', noul: 0.9 } };
    const context = makeContext();
    execFileSync('git', ['init'], { cwd: context.cwd, stdio: 'ignore' });
    const stateDir = join(context.cwd, '.omc', 'state', 'sessions', 'jev-session');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({
      active: true,
      session_id: 'jev-session',
      project_path: context.cwd,
      iteration: 1,
      max_iterations: 5,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      prompt: 'Complete the bounded task and verify the result.',
    }));
    await runHook(context, 'persistent-mode.mjs', { cwd: context.cwd, session_id: 'jev-session', last_assistant_message: 'The task is complete.' }, 'loop-continuation');
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'loop-continuation', applied: { mode: 'ralph', completed: { from: false, to: true } } });
    expect(JSON.parse(readFileSync(join(stateDir, 'ralph-state.json'), 'utf8')).active).toBe(false);
  }, 60_000);
});

describe('model-routing applied line with OMC_JEV_ROW_TELEMETRY=1', () => {
  it('a Jev answer that changed the call carries cause jev', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' }, effort: { type: 'score', score: 3 } };
    const context = makeContext();
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing', { OMC_JEV_ROW_TELEMETRY: '1' });
    const [line] = readLog(context, 'applied.jsonl');
    expect(line.applied).toMatchObject({ subagent_type: 'oh-my-claudecode:executor', cause: 'jev' });
    expect(line.jev_model).toBeNull();
  }, 60_000);

  it('without the variable the applied line has no cause', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' }, effort: { type: 'score', score: 3 } };
    const context = makeContext();
    await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing');
    const [line] = readLog(context, 'applied.jsonl');
    expect(line.applied).not.toHaveProperty('cause');
  }, 60_000);

  it('a use marker that changes the call writes cause marker to applied.jsonl; overrides.jsonl keeps its shape', async () => {
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use sonnet low\n\nFix the regression.', model: 'haiku' });
    await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
      OMC_JEV: '',
      OMC_JEV_MODEL_ROUTING_MARKER: '1',
      OMC_JEV_ROW_TELEMETRY: '1',
    });
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'model-routing', applied: { subagent_type: 'oh-my-claudecode:executor', cause: 'marker', model: { from: 'haiku', to: 'sonnet' } } });
    const [row] = readLog(context, 'overrides.jsonl');
    expect(row).toMatchObject({ point: 'model-routing', subagent_type: 'oh-my-claudecode:executor', override: 'both' });
    expect(row).not.toHaveProperty('cause');
  }, 60_000);

  it('a resolver that exits before writing leaves the degraded line the hook writes, with the telemetry fields null and no applied line', async () => {
    const context = makeContext();
    // Preloaded into every node process of the hook; it stops only the resolver, which the hook runs as jev-resolve.mjs.
    const preload = join(context.root, 'exit-resolver.cjs');
    writeFileSync(preload, "if (String(process.argv[1]).endsWith('jev-resolve.mjs')) process.exit(1);\n", 'utf8');
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' } };
    const output = await runHook(context, 'pre-tool-enforcer.mjs', TASK_CALL(context.cwd), 'model-routing', {
      OMC_JEV_ROW_TELEMETRY: '1',
      OMC_JEV_LOG_CONTEXT: '1',
      NODE_OPTIONS: '--require ' + preload,
    });
    expect(output?.hookSpecificOutput?.updatedInput).toBeUndefined();
    const degraded = readLog(context, 'shadow.jsonl').find((row) => row.point === 'model-routing' && row.mode === 'degraded');
    expect(degraded).toMatchObject({ reason: 'resolver-exit' });
    for (const field of Object.keys(JEV_ROW_NO_ANSWER)) expect(degraded[field], field).toBeNull();
    expect(readLog(context, 'applied.jsonl')).toEqual([]);
  }, 60_000);

  it('the same marker without the variable writes no cause and no applied line', async () => {
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use sonnet low\n\nFix the regression.', model: 'haiku' });
    await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', { OMC_JEV: '', OMC_JEV_MODEL_ROUTING_MARKER: '1' });
    expect(readLog(context, 'applied.jsonl')).toHaveLength(0);
    const [row] = readLog(context, 'overrides.jsonl');
    expect(row).not.toHaveProperty('cause');
  }, 60_000);

  it('a refused use marker (use max, sets nothing) writes cause marker and override_rejected to applied.jsonl', async () => {
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use max\n\nFix the regression.', model: 'haiku' });
    await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
      OMC_JEV: '',
      OMC_JEV_MODEL_ROUTING_MARKER: '1',
      OMC_JEV_ROW_TELEMETRY: '1',
    });
    const [line] = readLog(context, 'applied.jsonl');
    expect(line).toMatchObject({ point: 'model-routing', applied: { subagent_type: 'oh-my-claudecode:executor', cause: 'marker', override_rejected: 'max', marker: 'use max' } });
    const [row] = readLog(context, 'overrides.jsonl');
    expect(row).toMatchObject({ rejected: ['max'] });
    expect(row).not.toHaveProperty('cause');
  }, 60_000);

  it('a marker line lists the whole decision: override, marker, and each value with its source', async () => {
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use opus max\n\nFix the regression.', model: 'haiku', effort: 'medium' });
    const output = await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
      OMC_JEV: '',
      OMC_JEV_MODEL_ROUTING_MARKER: '1',
      OMC_JEV_ROW_TELEMETRY: '1',
    });
    expect(output.hookSpecificOutput.updatedInput).toMatchObject({ model: 'opus', prompt: 'Fix the regression.' });
    const [line] = readLog(context, 'applied.jsonl');
    expect(line.applied).toEqual({
      subagent_type: 'oh-my-claudecode:executor',
      cause: 'marker',
      override: 'model',
      marker: 'use opus max',
      override_rejected: 'max',
      model: { from: 'haiku', to: 'opus', source: 'marker' },
      effort: { from: 'medium', to: 'medium', source: 'explicit' },
    });
  }, 60_000);

  it('without a Jev log directory the marker lines go to the jev directory of the state directory', async () => {
    for (const prompt of ['use sonnet low\n\nFix the regression.', 'use max\n\nFix the regression.']) {
      const context = makeContext();
      const stateDir = join(context.root, 'state');
      const call = TASK_CALL(context.cwd, { prompt, model: 'haiku' });
      await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
        OMC_JEV: '',
        OMC_JEV_LOG_DIR: undefined,
        OMC_STATE_DIR: stateDir,
        OMC_JEV_MODEL_ROUTING_MARKER: '1',
        OMC_JEV_ROW_TELEMETRY: '1',
      });
      const files = readdirSync(stateDir, { recursive: true }).map(String).filter((file) => file.endsWith('applied.jsonl'));
      expect(files, prompt).toHaveLength(1);
      const [line] = readFileSync(join(stateDir, files[0]), 'utf8').trim().split('\n').map((row) => JSON.parse(row));
      expect(line.applied, prompt).toMatchObject({ cause: 'marker', marker: prompt.split('\n')[0] });
    }
  }, 60_000);

  it('a refused marker still leaves its line when Jev answered but changed nothing, or gave no usable answer', async () => {
    stubAnswers = {};
    for (const omcJev of ['model-routing:active', 'model-routing:shadow']) {
      const context = makeContext();
      const call = TASK_CALL(context.cwd, { prompt: 'use max\n\nFix the regression.', model: 'haiku' });
      const output = await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
        OMC_JEV: omcJev,
        OMC_JEV_MODEL_ROUTING_MARKER: '1',
        OMC_JEV_ROW_TELEMETRY: '1',
      });
      expect(output?.hookSpecificOutput?.updatedInput).toBeUndefined();
      const lines = readLog(context, 'applied.jsonl');
      expect(lines, omcJev).toHaveLength(1);
      expect(lines[0].applied, omcJev).toEqual({ subagent_type: 'oh-my-claudecode:executor', cause: 'marker', marker: 'use max', override_rejected: 'max' });
    }
  }, 60_000);

  it('a refused marker joins the Jev line when Jev changed the call', async () => {
    stubAnswers = { 'model-tier': { type: 'choice', choice: 'opus' }, effort: { type: 'score', score: 3 } };
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use max\n\nFix the regression.', model: 'haiku' });
    await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', {
      OMC_JEV_MODEL_ROUTING_MARKER: '1',
      OMC_JEV_ROW_TELEMETRY: '1',
    });
    const lines = readLog(context, 'applied.jsonl');
    expect(lines).toHaveLength(1);
    expect(lines[0].applied).toMatchObject({ cause: 'jev', marker: 'use max', override_rejected: 'max', model: { from: 'haiku', to: 'opus' } });
  }, 60_000);

  it('the same refused marker without the variable writes no applied line; overrides.jsonl keeps the rejection', async () => {
    const context = makeContext();
    const call = TASK_CALL(context.cwd, { prompt: 'use max\n\nFix the regression.', model: 'haiku' });
    await runHook(context, 'pre-tool-enforcer.mjs', call, 'model-routing', { OMC_JEV: '', OMC_JEV_MODEL_ROUTING_MARKER: '1' });
    expect(readLog(context, 'applied.jsonl')).toHaveLength(0);
    const [row] = readLog(context, 'overrides.jsonl');
    expect(row).toMatchObject({ rejected: ['max'] });
  }, 60_000);
});
