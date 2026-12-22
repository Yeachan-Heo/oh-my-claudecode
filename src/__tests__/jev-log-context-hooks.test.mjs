/**
 * OMC_JEV_LOG_CONTEXT wiring in the hook scripts that consult Jev: with the
 * variable each passes the ids of its hook input to the shadow-log line; without
 * it the line keeps only tool_use_id.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NODE = process.execPath;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CLEANUPS = [];
let endpoint = '';
let server;

/** A local Jev stub that answers every question of a request with a valid answer of its type. */
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const answers = {};
      for (const [name, question] of Object.entries(JSON.parse(body).questions ?? {})) {
        if (question.type === 'choice') answers[name] = { type: 'choice', choice: Object.keys(question.criteria)[0] };
        else if (question.type === 'score') answers[name] = { type: 'score', score: 0 };
        else answers[name] = { type: 'noul', noul: 0.1 };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers }));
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
  const root = mkdtempSync(join(tmpdir(), 'jev-log-context-hooks-'));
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
    OMC_JEV_LOG_DIR: context.logDir,
    OMC_JEV_ENDPOINT: endpoint,
    OMC_JEV_TIMEOUT_MS: '10000',
    NODE_ENV: 'test',
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

/** Run one hook script asynchronously, so the stub in this process can answer its resolver. */
function runHook(context, script, input, point, overrides = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(NODE, [join(ROOT, 'scripts', script)], {
      cwd: context.cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: hookEnv(context, point, overrides),
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin.end(JSON.stringify(input));
  });
}

function pointLines(context, point) {
  const logPath = join(context.logDir, 'shadow.jsonl');
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.point === point);
}

/** A point whose answer is unused runs its resolver detached, so its line lands after the hook exits. */
async function waitForPointLines(context, point) {
  const deadline = Date.now() + 15_000;
  let lines = pointLines(context, point);
  while (lines.length === 0 && Date.now() < deadline) {
    await delay(50);
    lines = pointLines(context, point);
  }
  return lines;
}

const CASES = [
  {
    hook: 'pre-tool-enforcer.mjs',
    point: 'model-routing',
    input: (cwd) => ({
      cwd,
      session_id: 'session-pte',
      tool_use_id: 'toolu_pte',
      agent_id: 'agent-pte',
      agent_type: 'planner',
      tool_name: 'Task',
      tool_input: { subagent_type: 'oh-my-claudecode:executor', description: 'Fix', prompt: 'Fix the regression.', model: 'sonnet' },
    }),
    ids: { session_id: 'session-pte', tool_use_id: 'toolu_pte', agent_id: 'agent-pte', agent_type: 'planner' },
  },
];

describe('hook scripts with OMC_JEV_LOG_CONTEXT=1', () => {
  it.each(CASES)('$hook logs the ids of its hook input with the $point line', async ({ hook, point, input, ids, setup, mode = 'active' }) => {
    const context = makeContext();
    setup?.(context);
    await runHook(context, hook, input(context.cwd), point, { OMC_JEV_LOG_CONTEXT: '1' });
    const lines = await waitForPointLines(context, point);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ ...ids, cwd: context.cwd, request_id: expect.stringMatching(UUID), mode });
  }, 60_000);

  it.each(CASES)('$hook prints the same output with every log option set as with none', async ({ hook, point, input, setup, env }) => {
    const ALL_OPTIONS = { OMC_JEV_LOG_CONTEXT: '1', OMC_JEV_APPLIED_LOG: '1', OMC_JEV_LOG_MAX_MB: '50' };
    const outputs = [];
    for (const options of [{}, ALL_OPTIONS]) {
      const context = makeContext();
      setup?.(context);
      const stdout = await runHook(context, hook, input(context.cwd), point, { ...env, ...options });
      outputs.push(stdout.split(context.root).join('<root>').split(JSON.stringify(context.root).slice(1, -1)).join('<root>'));
    }
    expect(outputs[1]).toBe(outputs[0]);
  }, 90_000);


  it('pre-tool-enforcer without the variable logs only the tool_use_id of the hook call', async () => {
    const context = makeContext();
    const { hook, point, input } = CASES[0];
    await runHook(context, hook, input(context.cwd), point);
    const [line] = await waitForPointLines(context, point);
    // tool_use_id is written from the request, not from OMC_JEV_LOG_CONTEXT; the other ids of the hook call stay out.
    expect(Object.keys(line).sort()).toEqual(['ts', 'point', 'mode', 'state', 'heuristic', 'jev', 'answers', 'durationMs', 'model', 'tool_use_id'].sort());
  }, 60_000);
});
