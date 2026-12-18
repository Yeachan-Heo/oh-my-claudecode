/* global process, URL */
// Batch engine, Anthropic Message Batches wire: the CLI runs as a child against a loopback fake of the API.
// The fake records every request; the engine never uploads files on this wire.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const CLI = fileURLToPath(new URL('../../../scripts/provider/provider-batch.cjs', import.meta.url));
const BATCHES = '/v1/messages/batches';
const TEXT_A = 'A-OUTPUT';
const TEXT_B = 'B-PARTIAL';

const counts = (processing = 0, succeeded = 0, errored = 0) => ({ processing, succeeded, errored, canceled: 0, expired: 0 });
const isoNow = () => new Date().toISOString();

// Loopback fake: batches by id, a list endpoint that returns only what the test sets, and a create answer that can be dropped.
function serve(state) {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const path = new URL(req.url, 'http://x').pathname;
      state.hits.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
      const send = (status, body, type = 'application/json') => {
        res.statusCode = status;
        res.setHeader('content-type', type);
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (req.method === 'POST' && path === BATCHES) {
        if (state.create === 'drop') { req.socket.destroy(); return; }
        const id = `msgbatch_${state.nextId++}`;
        const requests = JSON.parse(raw).requests;
        state.batches[id] = { created_at: isoNow(), processing_status: 'in_progress', request_counts: counts(requests.length), lines: [] };
        send(200, { id, type: 'message_batch', ...batchView(id) });
        return;
      }
      if (req.method === 'GET' && path === BATCHES) { send(200, { data: state.listed, has_more: false }); return; }
      const cancel = path.match(/^\/v1\/messages\/batches\/([^/]+)\/cancel$/);
      if (req.method === 'POST' && cancel && state.batches[cancel[1]]) {
        state.batches[cancel[1]].processing_status = 'canceling';
        send(200, { id: cancel[1], ...batchView(cancel[1]) });
        return;
      }
      const one = path.match(/^\/v1\/messages\/batches\/([^/]+)$/);
      if (req.method === 'GET' && one && state.batches[one[1]]) { send(200, batchView(one[1])); return; }
      const results = path.match(/^\/results\/([^/]+)$/);
      if (req.method === 'GET' && results && state.batches[results[1]]) {
        send(200, state.batches[results[1]].lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'application/x-jsonl');
        return;
      }
      send(404, { type: 'error', error: { type: 'not_found_error', message: 'no route' } });
    });
  });
  const batchView = (id) => {
    const b = state.batches[id];
    const ended = b.processing_status === 'ended';
    return {
      id,
      processing_status: b.processing_status,
      request_counts: b.request_counts,
      created_at: b.created_at,
      results_url: ended ? `${state.origin}/results/${id}` : null,
    };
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

const postsOf = (state) => state.hits.filter((h) => h.method === 'POST' && h.path === BATCHES);

describe.skipIf(process.platform === 'win32')('batch engine, Anthropic Message Batches wire', () => {
  let tmp;
  let project;
  let env;
  let closeServer;
  let state;
  const ctx = {};

  const plan = (items, extra = {}) => ({
    version: 1,
    model: 'claude-test-model',
    maxOutputTokens: 1024,
    maxCostUsd: 1,
    shared: { instructions: 'Translate the document.' },
    items,
    ...extra,
  });
  const writePlan = (name, body) => {
    writeFileSync(join(project, name), `${JSON.stringify(body, null, 2)}\n`);
    return name;
  };
  const digestOf = (out) => out.match(/snapshot digest: ([0-9a-f]{64})/)?.[1];
  const taskOf = (out) => out.match(/task ([0-9a-f]{16})/)?.[1];

  beforeAll(async () => {
    tmp = makeTmp('provider-batch-');
    project = join(tmp.dir, 'project');
    mkdirSync(project, { recursive: true });
    for (const name of ['a', 'b', 'c']) writeFileSync(join(project, `${name}.md`), `source ${name}\n`);
    state = { create: 'accept', nextId: 1, batches: {}, listed: [], hits: [], origin: null };
    closeServer = await serve(state);
    const { file } = writeProfile(tmp.dir, { batch: { baseUrl: state.origin, wireApi: 'anthropic-batches' } });
    env = {
      PATH: process.env.PATH,
      HOME: tmp.home,
      OMC_PROVIDER_PROFILES_FILE: file,
      OMC_BATCH: '1',
      ANTHROPIC_API_KEY: 'sk-ant-api03-test-placeholder',
      OMC_BATCH_INPUT_PRICE_PER_1M_USD: '3',
      OMC_BATCH_OUTPUT_PRICE_PER_1M_USD: '15',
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

  it('run --expect with the previewed digest sends one batch of three requests and no file', async () => {
    const dry = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env });
    expect(dry.status).toBe(0);
    const digest = digestOf(dry.stdout);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const before = postsOf(state).length;

    const real = await run(['run', ctx.abc, '--expect', digest], { cwd: project, env });
    expect(real.status).toBe(0);
    ctx.taskA = taskOf(real.stdout);
    expect(ctx.taskA).toMatch(/^[0-9a-f]{16}$/);

    const posts = postsOf(state).slice(before);
    expect(posts).toHaveLength(1);
    expect(posts[0].body.requests.map((r) => r.custom_id)).toEqual(['a__1', 'b__1', 'c__1']);
    expect(posts[0].body.requests[0].params.max_tokens).toBe(1024);
    expect(state.hits.filter((h) => h.method === 'POST' && h.path !== BATCHES)).toHaveLength(0);
    ctx.batchA = Object.keys(state.batches).at(-1);
  });

  it('collect --wait delivers only the complete item; truncated and errored items are failed', async () => {
    const batch = state.batches[ctx.batchA];
    batch.processing_status = 'ended';
    batch.request_counts = counts(0, 2, 1);
    batch.lines = [
      { custom_id: 'a__1', result: { type: 'succeeded', message: { content: [{ type: 'text', text: TEXT_A }], stop_reason: 'end_turn' } } },
      { custom_id: 'b__1', result: { type: 'succeeded', message: { content: [{ type: 'text', text: TEXT_B }], stop_reason: 'max_tokens' } } },
      { custom_id: 'c__1', result: { type: 'errored', error: { type: 'api_error', message: 'internal' } } },
    ];
    const out = await run(['collect', ctx.taskA, '--wait'], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('1 delivered, 2 failed');
    expect(readFileSync(join(project, 'out/a.md'), 'utf8')).toBe(TEXT_A);
    expect(existsSync(join(project, 'out/b.md'))).toBe(false);
    expect(existsSync(join(project, 'out/c.md'))).toBe(false);
  });

  it('retry resubmits only the failed items as attempt 2; a truncated item needs a larger limit', async () => {
    const refused = await run(['retry', ctx.taskA], { cwd: project, env });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('--max-output-tokens');
    const before = postsOf(state).length;

    const out = await run(['retry', ctx.taskA, '--max-output-tokens', '2048'], { cwd: project, env });
    expect(out.status).toBe(0);
    const posts = postsOf(state).slice(before);
    expect(posts).toHaveLength(1);
    expect(posts[0].body.requests.map((r) => r.custom_id)).toEqual(['b__2', 'c__2']);
    expect(posts[0].body.requests[0].params.max_tokens).toBe(2048);
  });

  it('an item id that is too long for the custom_id is refused before the network', async () => {
    const name = writePlan('plan-long.json', plan([{ id: 'x'.repeat(63), source: 'a.md', target: 'out/x.md' }]));
    const before = state.hits.length;
    const out = await run(['run', name, '--dry-run'], { cwd: project, env });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('custom_id too long');
    expect(state.hits.length).toBe(before);
  });

  it('a lost create answer marks the submission unknown; collect adopts the single candidate batch without a second submission', async () => {
    state.create = 'drop';
    const dry = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', ctx.abc, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    state.create = 'accept';
    expect(real.status).toBe(1);
    expect(real.stderr).toContain('submit-unknown');
    expect(postsOf(state).length).toBe(before + 1);
    ctx.taskU = taskOf(real.stdout) ?? taskOf(real.stderr);
    expect(ctx.taskU).toMatch(/^[0-9a-f]{16}$/);

    const ones = counts(3, 0, 0);
    state.listed = [{ id: 'msgbatch_50', created_at: isoNow(), processing_status: 'in_progress', request_counts: ones }];
    state.batches.msgbatch_50 = { created_at: state.listed[0].created_at, processing_status: 'in_progress', request_counts: ones, lines: [] };
    const out = await run(['collect', ctx.taskU], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('msgbatch_50');
    expect(postsOf(state).length).toBe(before + 1);
  });

  it('two candidate batches in the window hold the items; nothing is submitted again', async () => {
    state.create = 'drop';
    const dry = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', ctx.abc, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    state.create = 'accept';
    expect(real.status).toBe(1);
    const task = taskOf(real.stdout) ?? taskOf(real.stderr);

    const ones = counts(3, 0, 0);
    const now = isoNow();
    state.listed = [
      { id: 'msgbatch_60', created_at: now, processing_status: 'in_progress', request_counts: ones },
      { id: 'msgbatch_61', created_at: now, processing_status: 'in_progress', request_counts: ones },
    ];
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('held');
    expect(postsOf(state).length).toBe(before + 1);
  });

  it('the switch is off by default: without OMC_BATCH=1 the engine refuses before reading anything', async () => {
    const off = { ...env };
    delete off.OMC_BATCH;
    const out = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env: off });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('OMC_BATCH=1');
  });

  it('a missing price refuses the cost gate before the network', async () => {
    const noPrice = { ...env };
    delete noPrice.OMC_BATCH_INPUT_PRICE_PER_1M_USD;
    const out = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env: noPrice });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('OMC_BATCH_INPUT_PRICE_PER_1M_USD');
  });

  it('wireApi with an unknown value is a configuration error', async () => {
    const dir = join(tmp.dir, 'wire-x');
    mkdirSync(dir, { recursive: true });
    const { file } = writeProfile(dir, { batch: { baseUrl: state.origin, wireApi: 'x' } });
    const out = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env: { ...env, OMC_PROVIDER_PROFILES_FILE: file } });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('unknown batch.wireApi: x');
  });
});
