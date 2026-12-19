/* global process, Buffer, URL */
// Batch engine, OpenAI-compatible wire: the CLI runs as a child against a loopback fake of the Files and Batches API.
// The fake keeps every request; the engine uploads one JSONL file and creates one batch per attempt.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const CLI = fileURLToPath(new URL('../../../scripts/provider/provider-batch.cjs', import.meta.url));
const ADVISORY = fileURLToPath(new URL('../../../scripts/lib/batch-autocollect.mjs', import.meta.url));
const ENDPOINT = '/v1/chat/completions';
const KEY_ENV = 'OMC_TEST_BATCH_KEY';
const KEY = 'sk-test-placeholder-openai';

// Loopback fake of the Files and Batches API. `state.upload` and `state.create` can be 'drop': the batch is created
// on the fake, then the connection is closed before the answer, which is the lost-answer case.
function serve(state) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://x');
      const path = url.pathname;
      state.hits.push({ method: req.method, path, raw, auth: req.headers.authorization ?? null });
      const send = (status, body) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      };
      const drop = () => req.socket.destroy();

      if (req.method === 'POST' && path === '/v1/files') {
        const id = `file-in-${state.nextId++}`;
        state.files[id] = raw;
        if (state.upload === 'drop') { state.upload = 'accept'; drop(); return; }
        send(200, { id, object: 'file', purpose: 'batch' });
        return;
      }
      if (req.method === 'POST' && path === '/v1/batches') {
        const body = JSON.parse(raw);
        const id = `batch_${state.nextId++}`;
        state.batches[id] = {
          id,
          object: 'batch',
          endpoint: body.endpoint,
          input_file_id: body.input_file_id,
          status: 'in_progress',
          created_at: Math.floor(Date.now() / 1000),
          request_counts: { total: state.files[body.input_file_id].split('\n').filter((line) => line.includes('"custom_id"')).length, completed: 0, failed: 0 },
          output_file_id: null,
        };
        if (state.create === 'drop') { state.create = 'accept'; drop(); return; }
        send(200, batchView(id));
        return;
      }
      if (req.method === 'GET' && path === '/v1/batches') {
        send(200, { object: 'list', data: Object.keys(state.batches).reverse().map(batchView), has_more: false });
        return;
      }
      const one = path.match(/^\/v1\/batches\/([^/]+)$/);
      if (req.method === 'GET' && one && state.batches[one[1]]) { send(200, batchView(one[1])); return; }
      const cancel = path.match(/^\/v1\/batches\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancel && state.batches[cancel[1]]) {
        state.batches[cancel[1]].status = 'cancelling';
        send(200, batchView(cancel[1]));
        return;
      }
      const content = path.match(/^\/v1\/files\/([^/]+)\/content$/);
      if (req.method === 'GET' && content && state.outputs[content[1]] !== undefined) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/jsonl');
        res.end(state.outputs[content[1]]);
        return;
      }
      const file = path.match(/^\/v1\/files\/([^/]+)$/);
      if (req.method === 'DELETE' && file && (state.files[file[1]] !== undefined || state.outputs[file[1]] !== undefined)) {
        delete state.files[file[1]];
        delete state.outputs[file[1]];
        send(200, { id: file[1], object: 'file', deleted: true });
        return;
      }
      send(404, { error: { message: 'no route', type: 'invalid_request_error' } });
    });
  });
  const batchView = (id) => {
    const b = state.batches[id];
    return { ...b, output_file_id: b.output_file_id };
  };
  return new Promise((done) => server.listen(0, '127.0.0.1', () => {
    state.origin = `http://127.0.0.1:${server.address().port}`;
    done(() => new Promise((closed) => server.close(() => closed())));
  }));
}

function run(args, { cwd, env }) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));

// Runs the SessionStart script with a hook payload on stdin and returns the parsed JSON output (null when there is none).
function sessionStart(payload, { cwd, env }) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SESSION_START], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('close', () => {
      const line = stdout.trim().split('\n').filter(Boolean).at(-1);
      try { done(line ? JSON.parse(line) : null); } catch { done(null); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

const hitsOf = (state, method, path) => state.hits.filter((h) => h.method === method && h.path === path);
const digestOf = (out) => out.match(/snapshot digest: ([0-9a-f]{64})/)?.[1];
const taskOf = (out) => out.match(/task ([0-9a-f]{16})/)?.[1];
const outputLine = (customId, { content = '', finish = 'stop', status = 200 } = {}) => JSON.stringify({
  id: `req_${customId}`,
  custom_id: customId,
  response: { status_code: status, request_id: `r-${customId}`, body: { choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }] } },
  error: null,
});

describe.skipIf(process.platform === 'win32')('batch engine, OpenAI-compatible wire', () => {
  let tmp;
  let project;
  let env;
  let closeServer;
  let state;
  const ctx = {};

  const plan = (items) => ({
    version: 1,
    model: 'qwen-test-model',
    maxOutputTokens: 512,
    maxCostUsd: 1,
    shared: { instructions: 'Translate the document.' },
    items,
  });
  const writePlan = (name, body) => {
    writeFileSync(join(project, name), `${JSON.stringify(body, null, 2)}\n`);
    return name;
  };
  const submit = async (name, body) => {
    writePlan(name, body);
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    return run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
  };
  // The fake batch that belongs to the last upload: the one with the newest id.
  const lastBatch = () => Object.keys(state.batches).at(-1);
  const complete = (id, lines) => {
    const outFile = `file-out-${id}`;
    state.outputs[outFile] = `${lines.join('\n')}\n`;
    Object.assign(state.batches[id], { status: 'completed', output_file_id: outFile });
  };

  beforeAll(async () => {
    tmp = makeTmp('provider-batch-openai-');
    project = join(tmp.dir, 'project');
    mkdirSync(project, { recursive: true });
    for (const name of ['a', 'b', 'c']) writeFileSync(join(project, `${name}.md`), `source ${name}\n`);
    state = { upload: 'accept', create: 'accept', nextId: 1, files: {}, batches: {}, outputs: {}, hits: [], origin: null };
    closeServer = await serve(state);
    // batch.baseUrl is the API root, as OpenAI-compatible endpoints are configured: the wire appends /files and /batches.
    const { file } = writeProfile(tmp.dir, { batch: { baseUrl: `${state.origin}/v1`, wireApi: 'openai-compatible', apiKeyEnv: KEY_ENV } });
    env = {
      PATH: process.env.PATH,
      HOME: tmp.home,
      OMC_PROVIDER_PROFILES_FILE: file,
      OMC_BATCH: '1',
      [KEY_ENV]: KEY,
      OMC_BATCH_INPUT_PRICE_PER_1M_USD: '1',
      OMC_BATCH_OUTPUT_PRICE_PER_1M_USD: '2',
    };
    ctx.abc = writePlan('plan.json', plan([
      { id: 'a', source: 'a.md', target: 'out/a.md' },
      { id: 'b', source: 'b.md', target: 'out/b.md' },
      { id: 'c', source: 'c.md', target: 'out/c.md' },
    ]));
  });

  afterAll(async () => {
    await closeServer();
    tmp.cleanup();
  });

  it('run uploads one JSONL file with one line per item and creates one batch on the chat endpoint', async () => {
    const dry = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env });
    const out = await run(['run', ctx.abc, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(out.status).toBe(0);

    const uploads = hitsOf(state, 'POST', '/v1/files');
    expect(uploads).toHaveLength(1);
    for (const id of ['a#1', 'b#1', 'c#1']) expect(uploads[0].raw).toContain(`"custom_id":"${id}"`);
    expect(uploads[0].auth).toBe(`Bearer ${KEY}`);

    const creates = hitsOf(state, 'POST', '/v1/batches');
    expect(creates).toHaveLength(1);
    const body = JSON.parse(creates[0].raw);
    expect(body).toMatchObject({ endpoint: ENDPOINT, completion_window: '24h' });
    expect(body.input_file_id).toMatch(/^file-in-/);
  });

  it('a lost create answer leaves submit-unknown; collect adopts the batch by input_file_id and sends nothing again', async () => {
    state.create = 'drop';
    const before = hitsOf(state, 'POST', '/v1/batches').length;
    const beforeUploads = hitsOf(state, 'POST', '/v1/files').length;
    const real = await submit('plan-unknown.json', plan([{ id: 'u', source: 'a.md', target: 'out/u.md' }]));
    expect(real.status).toBe(1);
    expect(real.stderr + real.stdout).toContain('submit-unknown');
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);

    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('adopted batch');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);
    expect(hitsOf(state, 'POST', '/v1/files').length).toBe(beforeUploads + 1);
    ctx.unknownBatch = lastBatch();
    complete(ctx.unknownBatch, [outputLine('u#1', { content: 'U-OUT' })]);
    const settled = await run(['collect', task], { cwd: project, env });
    expect(settled.stdout).toContain('1 delivered');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);
    ctx.unknownTask = task;
  });

  it('a lost upload answer with no batch behind it is held, never adopted from another batch', async () => {
    state.upload = 'drop';
    const before = hitsOf(state, 'POST', '/v1/batches').length;
    const real = await submit('plan-upload.json', plan([{ id: 'v', source: 'a.md', target: 'out/v.md' }]));
    expect(real.status).toBe(1);
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before);
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.stdout).toContain('held');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before);
  });

  it('results: one empty answer and one truncated answer fail, one good answer is delivered, a second collect changes nothing', async () => {
    const real = await submit('plan-results.json', plan([
      { id: 'a', source: 'a.md', target: 'res/a.md' },
      { id: 'b', source: 'b.md', target: 'res/b.md' },
      { id: 'c', source: 'c.md', target: 'res/c.md' },
    ]));
    expect(real.status).toBe(0);
    const task = taskOf(real.stdout);
    const id = lastBatch();
    complete(id, [
      outputLine('a#1', { content: '' }),
      outputLine('b#1', { content: 'B-PARTIAL', finish: 'length' }),
      outputLine('c#1', { content: 'C-OUT' }),
    ]);

    const first = await run(['collect', task], { cwd: project, env });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('1 delivered, 2 failed');
    expect(readFileSync(join(project, 'res/c.md'), 'utf8')).toBe('C-OUT');
    expect(existsSync(join(project, 'res/a.md'))).toBe(false);
    expect(existsSync(join(project, 'res/b.md'))).toBe(false);
    const record = readFileSync(join(tmp.dir, 'state', 'batch', task, 'task.json'), 'utf8');

    const second = await run(['collect', task], { cwd: project, env });
    expect(second.status).toBe(0);
    expect(readFileSync(join(tmp.dir, 'state', 'batch', task, 'task.json'), 'utf8')).toBe(record);
    expect(readFileSync(join(project, 'res/c.md'), 'utf8')).toBe('C-OUT');
    expect(existsSync(join(project, 'res/a.md'))).toBe(false);
  });

  it('clean deletes the remote input and output files of a settled task', async () => {
    const task = ctx.unknownTask;
    const before = Object.keys(state.files).length;
    const out = await run(['clean', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(Object.keys(state.files).length).toBeLessThan(before);
    expect(state.outputs[`file-out-${ctx.unknownBatch}`]).toBeUndefined();
  });

  it('the advisory line on session start: one line for a ready task, nothing without tasks, nothing with AUTOCOLLECT=0', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const fresh = await submit('plan-advisory.json', plan([{ id: 'h', source: 'a.md', target: 'hook/h.md' }]));
    expect(fresh.status).toBe(0);
    const task = taskOf(fresh.stdout);
    complete(lastBatch(), [outputLine('h#1', { content: 'H-OUT' })]);

    const hookEnv = { ...env, OMC_BATCH_AUTOCOLLECT: undefined };
    const before = state.hits.length;
    const line = await batchAutocollectLine({ directory: project, env: hookEnv });
    expect(line).toMatch(new RegExp(`^task ${task}: 1 delivered`));
    expect(line.includes('\n')).toBe(false);
    expect(readFileSync(join(project, 'hook/h.md'), 'utf8')).toBe('H-OUT');

    expect(await batchAutocollectLine({ directory: project, env: hookEnv })).toBeNull();

    const emptyDir = join(tmp.dir, 'no-tasks');
    mkdirSync(emptyDir, { recursive: true });
    const isolated = { ...env, HOME: join(tmp.dir, 'empty-home'), OMC_PROVIDER_STATE_DIR: join(tmp.dir, 'empty-state') };
    expect(await batchAutocollectLine({ directory: emptyDir, env: isolated })).toBeNull();

    const pending = await submit('plan-off.json', plan([{ id: 'o', source: 'a.md', target: 'off/o.md' }]));
    expect(pending.status).toBe(0);
    const mark = state.hits.length;
    expect(await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH_AUTOCOLLECT: '0' } })).toBeNull();
    expect(state.hits.length).toBe(mark);
    expect(state.hits.length).toBeGreaterThan(before);
  });

  it('SessionStart shows the collect line as systemMessage with the switch on, and sends nothing with it off', async () => {
    const fresh = await submit('plan-session.json', plan([{ id: 's', source: 'a.md', target: 'session/s.md' }]));
    expect(fresh.status).toBe(0);
    complete(lastBatch(), [outputLine('s#1', { content: 'S-OUT' })]);
    // SessionStart advisories run only in a workspace: the project carries the .omc-workspace marker.
    writeFileSync(join(project, '.omc-workspace'), '');
    const payload = { hook_event_name: 'SessionStart', session_id: 'batch-session', source: 'startup', cwd: project };
    // Marks the hook as a background child, so no detached session-end reconcile writes into session-home during the temp-dir removal.
    const sessionEnv = { ...env, HOME: join(tmp.dir, 'session-home'), OMC_HOOK_BACKGROUND_CHILD: '1' };
    delete sessionEnv.OMC_BATCH_AUTOCOLLECT;

    const off = { ...sessionEnv };
    delete off.OMC_BATCH;
    const mark = state.hits.length;
    const quiet = await sessionStart(payload, { cwd: project, env: off });
    expect(state.hits.length).toBe(mark);
    expect(String(quiet?.systemMessage ?? '')).not.toContain('delivered');

    const on = await sessionStart(payload, { cwd: project, env: sessionEnv });
    expect(on?.systemMessage).toMatch(/task [0-9a-f]{16}: 1 delivered/);
    expect(readFileSync(join(project, 'session/s.md'), 'utf8')).toBe('S-OUT');
  });
});
