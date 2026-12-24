/* global process, Buffer, URL, fetch, setTimeout */
// Batch engine, OpenAI-compatible wire: the CLI runs as a child against a loopback fake of the Files and Batches API.
// The fake keeps every request; the engine uploads one JSONL file and creates one batch per attempt.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fork, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const CLI = fileURLToPath(new URL('../../../scripts/provider/provider-batch.cjs', import.meta.url));
const ADVISORY = fileURLToPath(new URL('../../../scripts/lib/batch-autocollect.mjs', import.meta.url));
const SESSION_ADVISORY = fileURLToPath(new URL('../../../scripts/lib/session-advisory.mjs', import.meta.url));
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
        // 'unavailable' stores the file and answers the upload with HTTP 503.
        if (state.upload === 'unavailable') { state.upload = 'accept'; send(503, { error: { message: 'the service is overloaded' } }); return; }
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
        // delayCreate holds the create answer of the next batch: a submission that is still in flight.
        if (state.delayCreate > 0) {
          const wait = state.delayCreate;
          state.delayCreate = 0;
          setTimeout(() => send(200, batchView(id)), wait);
          return;
        }
        send(200, batchView(id));
        return;
      }
      if (req.method === 'GET' && path === '/v1/batches') {
        send(200, { object: 'list', data: Object.keys(state.batches).reverse().map(batchView), has_more: false });
        return;
      }
      const one = path.match(/^\/v1\/batches\/([^/]+)$/);
      if (req.method === 'GET' && one && state.batches[one[1]]) {
        // delayStatus[id] holds the next status answer of that batch for that many milliseconds (a slow provider).
        const wait = state.delayStatus[one[1]] ?? 0;
        delete state.delayStatus[one[1]];
        if (wait > 0) setTimeout(() => send(200, batchView(one[1])), wait);
        else send(200, batchView(one[1]));
        return;
      }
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
const errorLine = (customId, message) => JSON.stringify({ custom_id: customId, response: null, error: { code: 'invalid_request_error', message } });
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
    expect(dry.status, dry.stderr).toBe(0);
    return run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
  };
  // The fake batch that belongs to the last upload: the one with the newest id.
  const lastBatch = () => Object.keys(state.batches).at(-1);
  const complete = (id, lines) => {
    const outFile = `file-out-${id}`;
    state.outputs[outFile] = `${lines.join('\n')}\n`;
    Object.assign(state.batches[id], { status: 'completed', output_file_id: outFile });
  };
  // Ends a batch without an output file (failed, expired, cancelled), or with only an error file (lines null, errors given).
  const endWith = (id, status, { lines = null, errors = null } = {}) => {
    const batch = state.batches[id];
    batch.status = status;
    if (lines !== null) {
      batch.output_file_id = `file-out-${id}`;
      state.outputs[batch.output_file_id] = `${lines.join('\n')}\n`;
    }
    if (errors !== null) {
      batch.error_file_id = `file-err-${id}`;
      state.outputs[batch.error_file_id] = `${errors.join('\n')}\n`;
    }
  };
  const submitIn = async (root, name, body) => {
    writeFileSync(join(root, name), `${JSON.stringify(body, null, 2)}\n`);
    const dry = await run(['run', name, '--dry-run'], { cwd: root, env });
    expect(dry.status, dry.stderr).toBe(0);
    return run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: root, env });
  };

  beforeAll(async () => {
    tmp = makeTmp('provider-batch-openai-');
    project = join(tmp.dir, 'project');
    mkdirSync(project, { recursive: true });
    for (const name of ['a', 'b', 'c']) writeFileSync(join(project, `${name}.md`), `source ${name}\n`);
    state = { upload: 'accept', create: 'accept', nextId: 1, files: {}, batches: {}, outputs: {}, hits: [], origin: null, delayStatus: {} };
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
    expect(out.status, out.stderr).toBe(0);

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
    expect(real.status, real.stderr).toBe(1);
    expect(real.stderr + real.stdout).toContain('submit-unknown');
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);

    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('adopted batch');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);
    expect(hitsOf(state, 'POST', '/v1/files').length).toBe(beforeUploads + 1);
    complete(lastBatch(), [outputLine('u#1', { content: 'U-OUT' })]);
    const settled = await run(['collect', task], { cwd: project, env });
    expect(settled.stdout).toContain('1 delivered');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before + 1);
  });

  it('a lost upload answer is a definite refusal: no batch exists, the items fail and no other batch is adopted', async () => {
    state.upload = 'drop';
    const before = hitsOf(state, 'POST', '/v1/batches').length;
    const real = await submit('plan-upload.json', plan([{ id: 'v', source: 'a.md', target: 'out/v.md' }]));
    expect(real.status, real.stderr).toBe(1);
    expect(`${real.stdout}${real.stderr}`).toContain('no batch was created, retry is safe');
    expect(`${real.stdout}${real.stderr}`).toContain('the input file may have been stored at the provider');
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before);
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.stdout).toContain('0 delivered, 1 failed');
    expect(out.stdout).toContain('submission rejected');
    expect(existsSync(join(project, 'out/v.md'))).toBe(false);
    expect(hitsOf(state, 'POST', '/v1/batches').length).toBe(before);
  });

  it('a 5xx upload answer records its HTTP status and that the input file may remain; clean does not report every remote file removed', async () => {
    state.upload = 'unavailable';
    const real = await submit('plan-upload-503.json', plan([{ id: 'u503', source: 'a.md', target: 'out/u503.md' }]));
    expect(real.status, real.stderr).toBe(1);
    expect(`${real.stdout}${real.stderr}`).toContain('the input file may have been stored at the provider');
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    const [attempt] = JSON.parse(readFileSync(join(tmp.dir, 'state', 'batch', task, 'task.json'), 'utf8')).attempts;
    expect(attempt).toMatchObject({ httpStatus: 503, uploadMayRemain: true, inputRef: null, remoteId: null });
    const out = await run(['clean', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('attempt 1 may have stored an input file at the provider');
    expect(out.stdout).not.toContain('record deleted; remote files removed');
  });

  it('results: one empty answer and one truncated answer fail, one good answer is delivered, a second collect changes nothing', async () => {
    const real = await submit('plan-results.json', plan([
      { id: 'a', source: 'a.md', target: 'res/a.md' },
      { id: 'b', source: 'b.md', target: 'res/b.md' },
      { id: 'c', source: 'c.md', target: 'res/c.md' },
    ]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const id = lastBatch();
    complete(id, [
      outputLine('a#1', { content: '' }),
      outputLine('b#1', { content: 'B-PARTIAL', finish: 'length' }),
      outputLine('c#1', { content: 'C-OUT' }),
    ]);

    const first = await run(['collect', task], { cwd: project, env });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('1 delivered, 2 failed');
    expect(readFileSync(join(project, 'res/c.md'), 'utf8')).toBe('C-OUT');
    expect(existsSync(join(project, 'res/a.md'))).toBe(false);
    expect(existsSync(join(project, 'res/b.md'))).toBe(false);
    const record = readFileSync(join(tmp.dir, 'state', 'batch', task, 'task.json'), 'utf8');

    const second = await run(['collect', task], { cwd: project, env });
    expect(second.status, second.stderr).toBe(0);
    expect(readFileSync(join(tmp.dir, 'state', 'batch', task, 'task.json'), 'utf8')).toBe(record);
    expect(readFileSync(join(project, 'res/c.md'), 'utf8')).toBe('C-OUT');
    expect(existsSync(join(project, 'res/a.md'))).toBe(false);
  });

  it('clean deletes the remote input and output files of a settled task', async () => {
    const real = await submit('plan-clean.json', plan([{ id: 'c', source: 'a.md', target: 'clean/own-c.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const batchId = lastBatch();
    const inputFile = state.batches[batchId].input_file_id;
    complete(batchId, [outputLine('c#1', { content: 'C-OWN' })]);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
    expect(state.files[inputFile]).toBeDefined();
    const out = await run(['clean', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(state.files[inputFile]).toBeUndefined();
    expect(state.outputs[`file-out-${batchId}`]).toBeUndefined();
  });

  it('the advisory line on session start: one line for a ready task, nothing without tasks, nothing with AUTOCOLLECT=0', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const fresh = await submit('plan-advisory.json', plan([{ id: 'h', source: 'a.md', target: 'hook/h.md' }]));
    expect(fresh.status, fresh.stderr).toBe(0);
    const task = taskOf(fresh.stdout);
    complete(lastBatch(), [outputLine('h#1', { content: 'H-OUT' })]);

    const hookEnv = { ...env, OMC_BATCH_AUTOCOLLECT: undefined };
    const before = state.hits.length;
    const notice = await batchAutocollectLine({ directory: project, env: hookEnv });
    expect(notice.line).toMatch(new RegExp(`^task ${task}: 1 delivered`));
    expect(notice.line.includes('\n')).toBe(false);
    expect(readFileSync(join(project, 'hook/h.md'), 'utf8')).toBe('H-OUT');
    // Offered again until the session confirms the line.
    expect((await batchAutocollectLine({ directory: project, env: hookEnv })).line).toBe(notice.line);
    await notice.confirm();

    expect(await batchAutocollectLine({ directory: project, env: hookEnv })).toBeNull();

    const emptyDir = join(tmp.dir, 'no-tasks');
    mkdirSync(emptyDir, { recursive: true });
    const isolated = { ...env, HOME: join(tmp.dir, 'empty-home'), OMC_PROVIDER_STATE_DIR: join(tmp.dir, 'empty-state') };
    expect(await batchAutocollectLine({ directory: emptyDir, env: isolated })).toBeNull();

    const pending = await submit('plan-off.json', plan([{ id: 'o', source: 'a.md', target: 'off/o.md' }]));
    expect(pending.status, pending.stderr).toBe(0);
    const mark = state.hits.length;
    expect(await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH_AUTOCOLLECT: '0' } })).toBeNull();
    expect(state.hits.length).toBe(mark);
    expect(state.hits.length).toBeGreaterThan(before);
  });

  it('SessionStart shows the collect line as systemMessage with the switch on, and sends nothing with it off', async () => {
    const fresh = await submit('plan-session.json', plan([{ id: 's', source: 'a.md', target: 'session/s.md' }]));
    expect(fresh.status, fresh.stderr).toBe(0);
    complete(lastBatch(), [outputLine('s#1', { content: 'S-OUT' })]);
    // SessionStart advisories run only in a workspace: the project carries the .omc-workspace marker.
    writeFileSync(join(project, '.omc-workspace'), '');
    const payload = { hook_event_name: 'SessionStart', session_id: 'batch-session', source: 'startup', cwd: project };
    const sessionEnv = { ...env, HOME: join(tmp.dir, 'session-home'), OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9' };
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
    // The line reached the output, so the hook acknowledged it: the record holds no notice and the next start offers nothing.
    const taskDir = join(tmp.dir, 'state', 'batch', taskOf(fresh.stdout));
    expect(JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')).notice).toBeUndefined();
    const again = await sessionStart(payload, { cwd: project, env: sessionEnv });
    expect(String(again?.systemMessage ?? '')).not.toContain(`task ${taskOf(fresh.stdout)}`);
  });

  it('SessionStart does not kill its collect at the budget: a slow collect finishes after the hook returned and the task settles', async () => {
    const fresh = await submit('plan-slow.json', plan([{ id: 'z', source: 'a.md', target: 'slow/z.md' }]));
    expect(fresh.status, fresh.stderr).toBe(0);
    complete(lastBatch(), [outputLine('z#1', { content: 'Z-OUT' })]);
    const payload = { hook_event_name: 'SessionStart', session_id: 'batch-slow', source: 'startup', cwd: project };
    const slowEnv = { ...env, HOME: join(tmp.dir, 'slow-home'), OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9' };
    delete slowEnv.OMC_BATCH_AUTOCOLLECT;
    // The status answer comes 2.5 s after the request: the collect outlives the 2 s budget, and it ends inside the child's hard bound
    // (3 budgets from the message).
    state.delayStatus[lastBatch()] = 2500;
    const hook = await sessionStart(payload, { cwd: project, env: slowEnv });
    expect(String(hook?.systemMessage ?? '')).not.toContain('delivered');
    const target = join(project, 'slow/z.md');
    const taskDir = join(tmp.dir, 'state', 'batch', taskOf(fresh.stdout));
    const lock = join(taskDir, 'lock');
    const until = Date.now() + 15000;
    while ((!existsSync(target) || existsSync(lock)) && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
    expect(readFileSync(target, 'utf8')).toBe('Z-OUT');
    // The collect wrote its record and released the task lock before it ended: no lock is left for the next command.
    expect(existsSync(lock)).toBe(false);
    expect(JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')).attempts.at(-1).state).toBe('collected');
    // The hook had returned before the collect settled, so the line stayed on the record as a notice: the next SessionStart offers it,
    // and its confirmation clears it.
    const { batchAutocollectLine } = await import(ADVISORY);
    const offered = await batchAutocollectLine({ directory: project, env: { ...env } });
    expect(offered.line).toContain(`task ${taskOf(fresh.stdout)}: 1 delivered`);
    await offered.confirm();
    expect(await batchAutocollectLine({ directory: project, env: { ...env } })).toBeNull();
  }, 30000);

  it('the SessionStart collect skips a task another command holds, with no line for the user', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const held = await submit('plan-busy.json', plan([{ id: 'k', source: 'a.md', target: 'busy/k.md' }]));
    expect(held.status, held.stderr).toBe(0);
    const task = taskOf(held.stdout);
    complete(lastBatch(), [outputLine('k#1', { content: 'K-OUT' })]);
    // A live holder on this host: this test process.
    const lock = join(tmp.dir, 'state', 'batch', task, 'lock');
    writeFileSync(lock, `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() })}\n`);
    try {
      expect(await batchAutocollectLine({ directory: project, env: { ...env } })).toBeNull();
      expect(existsSync(join(project, 'busy/k.md'))).toBe(false);
      // The manual collect of every ready task still reports the busy task.
      const manual = await run(['collect', '--all-ready', '--project'], { cwd: project, env });
      expect(manual.stdout).toContain(`task ${task}: not collected`);
      expect(manual.stdout).toContain('task is busy');
    } finally {
      rmSync(lock, { force: true });
    }
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
  });

  it('the SessionStart collect starts no task after its deadline', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const late = await submit('plan-deadline.json', plan([{ id: 'd', source: 'a.md', target: 'deadline/d.md' }]));
    expect(late.status, late.stderr).toBe(0);
    const task = taskOf(late.stdout);
    complete(lastBatch(), [outputLine('d#1', { content: 'D-OUT' })]);
    const mark = state.hits.length;
    expect(await batchAutocollectLine({ directory: project, env: { ...env }, budgetMs: 0 })).toBeNull();
    expect(state.hits.length).toBe(mark);
    expect(existsSync(join(project, 'deadline/d.md'))).toBe(false);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
  });

  it('the SessionStart child ends a collect still waiting on the provider at its read bound: the task is released and settles on the next collect', async () => {
    const hard = await submit('plan-hard.json', plan([{ id: 'x', source: 'a.md', target: 'hard/x.md' }]));
    expect(hard.status, hard.stderr).toBe(0);
    const task = taskOf(hard.stdout);
    const batchId = lastBatch();
    complete(batchId, [outputLine('x#1', { content: 'X-OUT' })]);
    // The status answer comes twenty seconds late. The child has a 4 s budget: its reads end at the read bound (2 budgets, 8 s),
    // and its hard exit (3 budgets, 12 s) is the backstop. The test waits for the child's status request, then requires the child
    // to exit well before the late answer.
    state.delayStatus[batchId] = 20000;
    const mark = state.hits.length;
    const statusPath = `/v1/batches/${batchId}`;
    const statusSeen = () => state.hits.slice(mark).some((h) => h.method === 'GET' && h.path === statusPath);
    const child = fork(SESSION_ADVISORY, [], { env: { ...env }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((done) => child.once('exit', (code, signal) => done({ code, signal, at: Date.now() })));
    child.send({ step: 'batch', options: { directory: project }, deadline: Date.now() + 4000, budgetMs: 4000 });
    const until = Date.now() + 30000;
    while (!statusSeen() && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
    const requested = Date.now();
    const seen = state.hits.slice(mark).map((h) => `${h.method} ${h.path}`);
    const outcome = await Promise.race([exited, new Promise((done) => setTimeout(() => done(null), 15000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    expect(statusSeen(), `no status request from the child; requests: ${seen.join(', ')}; stderr: ${stderr}`).toBe(true);
    expect(outcome, `the child still ran 15 s after its status request; stderr: ${stderr}`).not.toBeNull();
    expect(outcome.at - requested).toBeLessThan(15000);
    expect(existsSync(join(project, 'hard/x.md'))).toBe(false);
    // The read was cut at the read bound, so the lock was released on that path: no orphan is left, and the task stays submitted.
    expect(existsSync(join(tmp.dir, 'state', 'batch', task, 'lock'))).toBe(false);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
  }, 60000);

  it('a batch that ends without an output file settles its items: failed, expired, cancelled, and completed with only an error file', async () => {
    const endings = [['failed', {}], ['expired', {}], ['cancelled', {}], ['completed', { errors: [errorLine('e#1', 'bad line')] }]];
    for (const [index, [status, ending]] of endings.entries()) {
      const real = await submit(`plan-end-${index}.json`, plan([{ id: 'e', source: 'a.md', target: `ends/${index}.md` }]));
      expect(real.status, real.stderr).toBe(0);
      const task = taskOf(real.stdout);
      endWith(lastBatch(), status, ending);
      const out = await run(['collect', task], { cwd: project, env });
      expect(out.status, status).toBe(0);
      expect(out.stdout, status).toContain('1 failed');
      const listed = await run(['list'], { cwd: project, env });
      expect(listed.stdout, status).toMatch(new RegExp(`${task}\\s+collected`));
      expect(existsSync(join(project, `ends/${index}.md`)), status).toBe(false);
    }
  });

  it('results: tool_calls, function_call, content_filter and an unknown finish reason are not delivered; an error line or a status other than 200 is errored', async () => {
    const ids = ['t', 'f', 'c', 'u', 'e', 's'];
    const real = await submit('plan-mix.json', plan(ids.map((id) => ({ id, source: 'a.md', target: `mix/${id}.md` }))));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    complete(lastBatch(), [
      outputLine('t#1', { content: 'T-OUT', finish: 'tool_calls' }),
      outputLine('f#1', { content: 'F-OUT', finish: 'function_call' }),
      outputLine('c#1', { content: 'C-OUT', finish: 'content_filter' }),
      outputLine('u#1', { content: 'U-OUT', finish: 'surprise' }),
      errorLine('e#1', 'bad line'),
      outputLine('s#1', { content: 'S-OUT', status: 500 }),
    ]);
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('0 delivered, 6 failed');
    expect(out.stdout).toContain('stop_reason refusal');
    expect(out.stdout).toContain('stop_reason tool_use');
    expect(out.stdout).toContain('stop_reason surprise');
    expect(out.stdout).toContain('errored: bad line');
    expect(out.stdout).toContain('errored: HTTP 500');
    for (const id of ids) expect(existsSync(join(project, `mix/${id}.md`))).toBe(false);
  });

  it('a held submission is named with --batch on the OpenAI wire: the batch built on its input file is adopted and collected', async () => {
    state.create = 'drop';
    const real = await submit('plan-named.json', plan([{ id: 'w', source: 'a.md', target: 'named/w.md' }]));
    expect(real.status, real.stderr).toBe(1);
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);
    const fileId = Object.keys(state.files).find((id) => state.files[id].includes('"custom_id":"w#1"'));
    // The lost create answer left a batch on the provider that this task cannot match: its input file is not the uploaded one.
    for (const batch of Object.values(state.batches)) {
      if (batch.input_file_id === fileId) batch.input_file_id = 'file-in-unmatched';
    }
    const held = await run(['collect', task], { cwd: project, env });
    expect(held.stdout).toContain('held');
    // The console shows the batch the lost create answer was meant for: a batch on the uploaded file that carries the item's request.
    const created = await fetch(`${state.origin}/v1/batches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input_file_id: fileId, endpoint: ENDPOINT, completion_window: '24h' }),
    });
    const batchId = (await created.json()).id;
    complete(batchId, [outputLine('w#1', { content: 'W-OUT' })]);
    const named = await run(['collect', task, '--batch', batchId], { cwd: project, env });
    expect(named.status, named.stderr).toBe(0);
    expect(named.stdout).toContain('named for attempt 1');
    expect(named.stdout).toContain('1 delivered');
    expect(readFileSync(join(project, 'named/w.md'), 'utf8')).toBe('W-OUT');
    // The attempt keeps the input file the failed create named: clean removes it.
    expect((await run(['clean', task], { cwd: project, env })).status).toBe(0);
    expect(state.files[fileId]).toBeUndefined();
  });

  it('clean --force deletes a settled record after the key changed; without --force the record is kept', async () => {
    const real = await submit('plan-clean-key.json', plan([{ id: 'k', source: 'a.md', target: 'clean/k.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    complete(lastBatch(), [outputLine('k#1', { content: 'K-OUT' })]);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
    const rotated = { ...env, [KEY_ENV]: 'sk-rotated-placeholder' };
    const kept = await run(['clean', task], { cwd: project, env: rotated });
    expect(kept.status, kept.stderr).not.toBe(0);
    const forced = await run(['clean', task, '--force'], { cwd: project, env: rotated });
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stdout).toContain('record deleted');
    expect((await run(['list'], { cwd: project, env })).stdout).not.toMatch(new RegExp(task));
  });

  it('clean removes the input file of a settled task whose batch is gone from the provider', async () => {
    const real = await submit('plan-clean-gone.json', plan([{ id: 'g', source: 'a.md', target: 'clean/g.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const batchId = lastBatch();
    const inputFile = state.batches[batchId].input_file_id;
    complete(batchId, [outputLine('g#1', { content: 'G-OUT' })]);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
    expect(state.files[inputFile]).toBeDefined();
    delete state.batches[batchId];
    const out = await run(['clean', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(state.files[inputFile]).toBeUndefined();
  });

  it('a submission in flight keeps its task at intent: a session collect records no held attempt and offers no line', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const storeDir = join(tmp.dir, 'state', 'batch');
    const known = new Set(existsSync(storeDir) ? readdirSync(storeDir) : []);
    state.delayCreate = 3000;
    writePlan('plan-inflight.json', plan([{ id: 'i', source: 'a.md', target: 'inflight/i.md' }]));
    const dry = await run(['run', 'plan-inflight.json', '--dry-run'], { cwd: project, env });
    const mark = state.hits.length;
    const sending = run(['run', 'plan-inflight.json', '--expect', digestOf(dry.stdout)], { cwd: project, env });
    let task = null;
    const recordOf = () => JSON.parse(readFileSync(join(storeDir, task, 'task.json'), 'utf8'));
    let sent = null;
    try {
      const until = Date.now() + 20000;
      while (!state.hits.slice(mark).some((h) => h.path === '/v1/batches') && Date.now() < until) {
        await new Promise((done) => setTimeout(done, 50));
      }
      task = readdirSync(storeDir).find((id) => /^[0-9a-f]{16}$/.test(id) && !known.has(id)) ?? null;
      expect(task).not.toBeNull();
      expect(await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH: '1' } })).toBeNull();
      expect(recordOf().attempts.at(-1).state).toBe('intent');
    } finally {
      // Awaited on every path: a failed assertion above must not leave the submission running into the next test.
      sent = await sending;
    }
    expect(sent.status, sent.stderr).toBe(0);
    expect(recordOf().attempts.at(-1).state).toBe('submitted');
  }, 30000);

  it('a batch with answers in its output file and failures in its error file settles both, with the error message of the body', async () => {
    const real = await submit('plan-partial.json', plan([
      { id: 'p', source: 'a.md', target: 'partial/p.md' },
      { id: 'q', source: 'b.md', target: 'partial/q.md' },
      { id: 'r', source: 'c.md', target: 'partial/r.md' },
    ]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const bodyOnly = JSON.stringify({ custom_id: 'r#1', response: { status_code: 400, request_id: 'r-r', body: { error: { message: 'max_tokens too large' } } }, error: null });
    endWith(lastBatch(), 'completed', { lines: [outputLine('p#1', { content: 'P-OUT' })], errors: [errorLine('q#1', 'bad line'), bodyOnly] });
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('1 delivered, 2 failed');
    expect(out.stdout).toContain('errored: bad line');
    expect(out.stdout).toContain('errored: max_tokens too large');
    expect(readFileSync(join(project, 'partial/p.md'), 'utf8')).toBe('P-OUT');
    expect(existsSync(join(project, 'partial/q.md'))).toBe(false);
  });

  it('a batch whose error file is gone (404) keeps the answers of its output file; the item without a row fails as no result line', async () => {
    const real = await submit('plan-noerr.json', plan([
      { id: 'p', source: 'a.md', target: 'noerr/p.md' },
      { id: 'q', source: 'b.md', target: 'noerr/q.md' },
    ]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const batch = lastBatch();
    complete(batch, [outputLine('p#1', { content: 'P-OUT' })]);
    state.batches[batch].error_file_id = `file-err-missing-${batch}`;
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain('1 delivered, 1 failed');
    expect(out.stdout).toContain('no result line');
    expect(readFileSync(join(project, 'noerr/p.md'), 'utf8')).toBe('P-OUT');
    expect(existsSync(join(project, 'noerr/q.md'))).toBe(false);
  });

  it('a read of the batch stops at the collect timeout: a provider that answers late does not hold the collect', async () => {
    const real = await submit('plan-slow.json', plan([{ id: 'l', source: 'a.md', target: 'slow/l.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    state.delayStatus[lastBatch()] = 20000;
    const started = Date.now();
    const out = await run(['collect', task, '--timeout', '1'], { cwd: project, env });
    expect(Date.now() - started).toBeLessThan(10000);
    expect(out.stdout).toContain('stalled at the timeout');
    expect(existsSync(join(project, 'slow/l.md'))).toBe(false);
  }, 30000);

  it('a session line stays pending until the session confirms it: a slow provider is offered again at the next SessionStart', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const hook = { ...env, OMC_BATCH: '1' };
    const real = await submit('plan-notice.json', plan([{ id: 'n', source: 'a.md', target: 'notice/n.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const batch = lastBatch();
    complete(batch, [outputLine('n#1', { content: 'N-OUT' })]);
    state.delayStatus[batch] = 2500;
    const first = await batchAutocollectLine({ directory: project, env: hook, budgetMs: 10000 });
    expect(first.line).toContain(`task ${task}: 1 delivered`);
    expect(readFileSync(join(project, 'notice/n.md'), 'utf8')).toBe('N-OUT');
    // The hook did not confirm the line: the next SessionStart offers the same line again.
    const again = await batchAutocollectLine({ directory: project, env: hook, budgetMs: 10000 });
    expect(again.line).toBe(first.line);
    await again.confirm();
    expect(await batchAutocollectLine({ directory: project, env: hook, budgetMs: 10000 })).toBeNull();
  }, 30000);

  it('a task that the manual collect settled is not announced at the next SessionStart', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const real = await submit('plan-manual.json', plan([{ id: 'm', source: 'a.md', target: 'manual/m.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    complete(lastBatch(), [outputLine('m#1', { content: 'M-OUT' })]);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
    expect(await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH: '1' } })).toBeNull();
  });

  it('a task that cannot be read at the session collect adds no line; its notice comes once the key is back', async () => {
    const { batchAutocollectLine } = await import(ADVISORY);
    const real = await submit('plan-nokey.json', plan([{ id: 'x', source: 'a.md', target: 'nokey/x.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    complete(lastBatch(), [outputLine('x#1', { content: 'X-OUT' })]);
    expect(await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH: '1', [KEY_ENV]: '' } })).toBeNull();
    expect(existsSync(join(project, 'nokey/x.md'))).toBe(false);
    const notice = await batchAutocollectLine({ directory: project, env: { ...env, OMC_BATCH: '1' } });
    expect(notice.line).toContain(`task ${task}: 1 delivered`);
    await notice.confirm();
  });

  it('clean removes the input file of a task whose record lost the input file id, and deletes it once', async () => {
    const real = await submit('plan-clean-ref.json', plan([{ id: 'r', source: 'a.md', target: 'clean/r.md' }]));
    expect(real.status, real.stderr).toBe(0);
    const task = taskOf(real.stdout);
    const batchId = lastBatch();
    const inputFile = state.batches[batchId].input_file_id;
    complete(batchId, [outputLine('r#1', { content: 'R-OUT' })]);
    expect((await run(['collect', task], { cwd: project, env })).stdout).toContain('1 delivered');
    const path = join(tmp.dir, 'state', 'batch', task, 'task.json');
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.attempts[0].inputRef = null;
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    const out = await run(['clean', task], { cwd: project, env });
    expect(out.status, out.stderr).toBe(0);
    expect(state.files[inputFile]).toBeUndefined();
    expect(hitsOf(state, 'DELETE', `/v1/files/${inputFile}`).length).toBe(1);
  });

  it('collect --all-ready: flag refusals, the project filter and the batch.* environment overrides', async () => {
    for (const args of [['collect', '--all-ready', '--wait'], ['collect', '--all-ready', '--timeout', '5'], ['collect', '--all-ready', '--batch', 'batch_x'], ['collect', '--project']]) {
      const refused = await run(args, { cwd: project, env });
      expect(refused.status, args.join(' ')).not.toBe(0);
      expect(refused.stderr, args.join(' ')).toMatch(/all-ready|--project/);
    }

    const projectTwo = join(tmp.dir, 'project-two');
    mkdirSync(projectTwo, { recursive: true });
    writeFileSync(join(projectTwo, 'a.md'), 'source a\n');
    const one = await submit('plan-filter.json', plan([{ id: 'g', source: 'a.md', target: 'filter/g.md' }]));
    const taskOne = taskOf(one.stdout);
    complete(lastBatch(), [outputLine('g#1', { content: 'G-OUT' })]);
    const two = await submitIn(projectTwo, 'plan-other.json', plan([{ id: 'h', source: 'a.md', target: 'two/h.md' }]));
    const taskTwo = taskOf(two.stdout);
    complete(lastBatch(), [outputLine('h#1', { content: 'H-OUT' })]);

    const ready = await run(['collect', '--all-ready', '--project'], { cwd: project, env });
    expect(ready.status, ready.stderr).toBe(0);
    expect(ready.stdout).toContain(`task ${taskOne}`);
    expect(ready.stdout).not.toContain(taskTwo);
    expect(readFileSync(join(project, 'filter/g.md'), 'utf8')).toBe('G-OUT');
    expect(existsSync(join(projectTwo, 'two/h.md'))).toBe(false);
    expect((await run(['list'], { cwd: project, env })).stdout).toMatch(new RegExp(`${taskTwo}\\s+submitted`));

    const bare = writeProfile(join(tmp.dir, 'bare'), { batch: { wireApi: 'openai-compatible', apiKeyEnv: KEY_ENV } });
    const overridden = { ...env, OMC_PROVIDER_PROFILES_FILE: bare.file, OMC_BATCH_BASE_URL: `${state.origin}/v1` };
    const checked = await run(['check'], { cwd: project, env: overridden });
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toContain('accepted the key');
  });

  it('OMC_BATCH_PROVIDER, OMC_BATCH_BASE_URL and OMC_BATCH_API_KEY_ENV replace the batch wire, endpoint and key variable of the profile', async () => {
    const batchProfile = (dir, batch) => {
      const { file } = writeProfile(dir);
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      doc.profiles.acme.batch = batch;
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      return file;
    };
    const noWire = batchProfile(join(tmp.dir, 'override-wire'), { baseUrl: null, wireApi: null, apiKeyEnv: KEY_ENV });
    const unset = await run(['check'], { cwd: project, env: { ...env, OMC_PROVIDER_PROFILES_FILE: noWire } });
    expect(unset.status, unset.stderr).not.toBe(0);
    const wired = await run(['check'], {
      cwd: project,
      env: { ...env, OMC_PROVIDER_PROFILES_FILE: noWire, OMC_BATCH_PROVIDER: 'openai-compatible', OMC_BATCH_BASE_URL: `${state.origin}/v1` },
    });
    expect(wired.status, wired.stderr).toBe(0);
    expect(wired.stdout).toContain('accepted the key');

    const keyless = batchProfile(join(tmp.dir, 'override-key'), { baseUrl: `${state.origin}/v1`, wireApi: 'openai-compatible', apiKeyEnv: null });
    const missingVar = await run(['check'], {
      cwd: project,
      env: { ...env, OMC_PROVIDER_PROFILES_FILE: keyless, OMC_BATCH_API_KEY_ENV: 'OMC_TEST_BATCH_KEY_UNSET' },
    });
    expect(missingVar.status, missingVar.stderr).not.toBe(0);
    const named = await run(['check'], { cwd: project, env: { ...env, OMC_PROVIDER_PROFILES_FILE: keyless, OMC_BATCH_API_KEY_ENV: KEY_ENV } });
    expect(named.status, named.stderr).toBe(0);
    expect(state.hits.at(-1).auth).toBe(`Bearer ${KEY}`);
  });
});

// The OpenAI-compatible wire on its own: a loopback server answers each request with the handler.
describe('the OpenAI-compatible wire on its own', () => {
  const openai = createRequire(import.meta.url)('../../../scripts/provider/lib/batch-client-openai.cjs');
  const UNIT_KEY = 'sk-unit-placeholder';
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  async function rawServer(handler) {
    const hits = [];
    const server = createServer((req, res) => {
      hits.push({ method: req.method, url: req.url, auth: req.headers.authorization ?? null });
      handler(req, res, hits.length);
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return {
      origin: `http://127.0.0.1:${server.address().port}`,
      hits,
      close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
    };
  }

  it('results: a body that stops flowing for longer than the idle limit fails as a WireError', async () => {
    const srv = await rawServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/jsonl' });
      res.write(`${outputLine('x#1', { content: 'X' })}\n`);
      setTimeout(() => res.end(), 1500);
    });
    try {
      await expect(openai.results({ baseUrl: `${srv.origin}/v1`, apiKey: UNIT_KEY, resultsUrl: `${srv.origin}/v1/files/f/content`, idleMs: 200 }))
        .rejects.toBeInstanceOf(openai.WireError);
    } finally {
      await srv.close();
    }
  }, 10000);

  it('reads retry a 503 answer: the batch is read again and answered', async () => {
    const srv = await rawServer((req, res, count) => {
      if (count === 1) {
        send(res, 503, { error: { message: 'busy' } });
        return;
      }
      send(res, 200, { id: 'batch_r', status: 'in_progress' });
    });
    try {
      const got = await openai.status({ baseUrl: `${srv.origin}/v1`, apiKey: UNIT_KEY, remoteId: 'batch_r' });
      expect(srv.hits).toHaveLength(2);
      expect(got.processingStatus).toBe('in_progress');
    } finally {
      await srv.close();
    }
  }, 10000);

  it('list follows the after cursor and stops at the first page older than notBefore', async () => {
    const now = Math.floor(Date.now() / 1000);
    const pages = {
      '': { data: [{ id: 'b3', created_at: now }, { id: 'b2', created_at: now - 10 }], has_more: true },
      b2: { data: [{ id: 'b1', created_at: now - 3600 }], has_more: true },
      b1: { data: [{ id: 'b0', created_at: now - 7200 }], has_more: false },
    };
    const srv = await rawServer((req, res) => {
      const after = new URL(req.url, 'http://x').searchParams.get('after') ?? '';
      send(res, 200, { object: 'list', ...pages[after] });
    });
    try {
      const batches = await openai.list({ baseUrl: `${srv.origin}/v1`, apiKey: UNIT_KEY, notBefore: (now - 60) * 1000 });
      expect(batches.map((batch) => batch.remoteId)).toEqual(['b3', 'b2', 'b1']);
      expect(srv.hits).toHaveLength(2);
    } finally {
      await srv.close();
    }
  });

  it('results refuses a results URL on another origin before any request is sent', async () => {
    const srv = await rawServer((req, res) => send(res, 200, {}));
    try {
      await expect(openai.results({ baseUrl: `${srv.origin}/v1`, apiKey: UNIT_KEY, resultsUrl: 'http://elsewhere.example/v1/files/f/content' }))
        .rejects.toThrow(/endpoint origin/);
      expect(srv.hits).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });
});
