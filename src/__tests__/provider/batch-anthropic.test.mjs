/* global process, URL */
// Batch engine, Anthropic Message Batches wire: the CLI runs as a child against a loopback fake of the API.
// The fake records every request; the engine never uploads files on this wire.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
      state.hits.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null, headers: req.headers });
      const send = (status, body, type = 'application/json') => {
        res.statusCode = status;
        res.setHeader('content-type', type);
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      if (req.method === 'POST' && path === BATCHES) {
        if (state.create === 'drop') { req.socket.destroy(); return; }
        if (state.create === 'reject') { send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad request' } }); return; }
        if (state.create === 'overloaded') { send(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }); return; }
        if (state.create === 'fail') { send(500, { type: 'error', error: { type: 'api_error', message: 'internal' } }); return; }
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
      // state.stall: the batch read sends its headers and never its body.
      if (req.method === 'GET' && one && state.stall) { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); return; }
      // state.limited: the batch read answers 429 with a Retry-After longer than the collect timeout.
      if (req.method === 'GET' && one && state.limited) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' }); res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } })); return; }
      if (req.method === 'GET' && one && state.batches[one[1]]) { send(200, batchView(one[1])); return; }
      const results = path.match(/^\/v1\/messages\/batches\/([^/]+)\/results$/);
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
      results_url: ended ? (b.resultsUrl ?? `${state.origin}${BATCHES}/${id}/results`) : null,
    };
  };
  return new Promise((done) => server.listen(0, '127.0.0.1', () => {
    state.origin = `http://127.0.0.1:${server.address().port}`;
    done(() => new Promise((closed) => server.close(() => closed())));
  }));
}

function run(args, { cwd, env, timeout }) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

const postsOf = (state) => state.hits.filter((h) => h.method === 'POST' && h.path === BATCHES);

// Every task record under a directory, for checks that a secret is never written to disk.
function recordsOf(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === 'task.json') found.push(path);
    }
  };
  walk(root);
  return found;
}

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
  // A read-only directory refuses a write only for a user who is not root.
  const isRoot = process.getuid?.() === 0;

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
    // Same sources, targets that no earlier test delivers: the submission tests below need absent targets.
    ctx.fresh = writePlan('plan-fresh.json', plan([
      { id: 'a', source: 'a.md', target: 'fresh/a.md' },
      { id: 'b', source: 'b.md', target: 'fresh/b.md' },
      { id: 'c', source: 'c.md', target: 'fresh/c.md' },
    ]));
    // A second submission needs its own targets: a task that is still open owns its targets until it is collected or cleaned.
    ctx.fresh2 = writePlan('plan-fresh2.json', plan([
      { id: 'a', source: 'a.md', target: 'fresh2/a.md' },
      { id: 'b', source: 'b.md', target: 'fresh2/b.md' },
      { id: 'c', source: 'c.md', target: 'fresh2/c.md' },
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
      { custom_id: 'c__1', result: { type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' }, request_id: 'req_c1' } } },
    ];
    const out = await run(['collect', ctx.taskA, '--wait'], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('1 delivered, 2 failed');
    expect(out.stdout).toContain('c: failed (errored: invalid_request_error: prompt is too long)');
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

  it('retry refuses a failed item whose target was written by hand, sends nothing, and submits once the target is removed', async () => {
    const task = await submitPlan('plan-retry-occupied.json', plan([
      { id: 'x', source: 'a.md', target: 'out/rx.md' },
      { id: 'y', source: 'b.md', target: 'out/ry.md' },
    ]));
    finish(lastBatch(), [
      answer('x__1', 'X'),
      { custom_id: 'y__1', result: { type: 'errored', error: { type: 'error', error: { type: 'api_error', message: 'boom' } } } },
    ]);
    await run(['collect', task, '--wait'], { cwd: project, env });
    mkdirSync(join(project, 'out'), { recursive: true });
    writeFileSync(join(project, 'out/ry.md'), 'HAND\n');
    const before = postsOf(state).length;
    const refused = await run(['retry', task], { cwd: project, env });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('out/ry.md');
    expect(postsOf(state).length).toBe(before);

    rmSync(join(project, 'out/ry.md'));
    const out = await run(['retry', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(postsOf(state).slice(before)).toHaveLength(1);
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
    const dry = await run(['run', ctx.fresh, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', ctx.fresh, '--expect', digestOf(dry.stdout)], { cwd: project, env });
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
    const dry = await run(['run', ctx.fresh2, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', ctx.fresh2, '--expect', digestOf(dry.stdout)], { cwd: project, env });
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

  it('a 5xx answer to create with an empty, fully paged list is rejected at collect, and retry then resubmits the items', async () => {
    state.create = 'fail';
    const name = writePlan('plan-gateway.json', plan([{ id: 'g', source: 'a.md', target: 'gateway/g.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    state.create = 'accept';
    expect(real.status).toBe(1);
    const task = taskOf(real.stderr);
    expect(task).toMatch(/^[0-9a-f]{16}$/);

    state.listed = [];
    const collected = await run(['collect', task], { cwd: project, env });
    expect(collected.status).toBe(0);
    expect(collected.stdout).toContain('rejected');
    expect(postsOf(state).length).toBe(before + 1);

    const resubmitted = await run(['retry', task], { cwd: project, env });
    expect(resubmitted.status).toBe(0);
    expect(postsOf(state).length).toBe(before + 2);
  });

  it('a 5xx answer to create with a batch of another size in the window holds the items: that batch may be ours', async () => {
    state.create = 'fail';
    const name = writePlan('plan-gateway-held.json', plan([{ id: 'h', source: 'b.md', target: 'gateway/h.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    state.create = 'accept';
    expect(real.status).toBe(1);
    const task = taskOf(real.stderr);

    state.listed = [{ id: 'msgbatch_70', created_at: isoNow(), processing_status: 'in_progress', request_counts: counts(2, 0, 0) }];
    const out = await run(['collect', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('held');
    expect(out.stdout).not.toContain('rejected');
  });

  it('a held submission names collect --batch; collect --batch adopts a batch created in the window and collects it, and refuses one outside it', async () => {
    state.create = 'drop';
    const name = writePlan('plan-named.json', plan([{ id: 'n', source: 'c.md', target: 'named/n.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const before = postsOf(state).length;
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    state.create = 'accept';
    expect(real.status).toBe(1);
    const task = taskOf(real.stderr);
    expect(task).toMatch(/^[0-9a-f]{16}$/);

    // Two batches of one request each in the window: the reconciliation cannot pick one, so the attempt is held.
    const now = isoNow();
    const ones = counts(1, 0, 0);
    state.batches.msgbatch_80 = { created_at: now, processing_status: 'in_progress', request_counts: ones, lines: [] };
    state.batches.msgbatch_81 = { created_at: now, processing_status: 'in_progress', request_counts: ones, lines: [] };
    state.listed = [
      { id: 'msgbatch_80', created_at: now, processing_status: 'in_progress', request_counts: ones },
      { id: 'msgbatch_81', created_at: now, processing_status: 'in_progress', request_counts: ones },
    ];
    const held = await run(['collect', task], { cwd: project, env });
    expect(held.status).toBe(0);
    expect(held.stdout).toContain(`collect ${task} --batch <remote-id>`);

    // A batch created an hour ago is not ours, whatever the user names: refused, and nothing is recorded.
    state.batches.msgbatch_82 = { created_at: new Date(Date.now() - 3600000).toISOString(), processing_status: 'ended', request_counts: counts(0, 1, 0), lines: [answer('n__1', 'OUTSIDE')] };
    const refused = await run(['collect', task, '--batch', 'msgbatch_82'], { cwd: project, env });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('not created in the window');
    expect(existsSync(join(project, 'named/n.md'))).toBe(false);

    // The batch the user names from the console, inside the window: it becomes the submission and its answers are written.
    Object.assign(state.batches.msgbatch_81, { processing_status: 'ended', request_counts: counts(0, 1, 0), lines: [answer('n__1', 'NAMED-OUT')] });
    const named = await run(['collect', task, '--batch', 'msgbatch_81'], { cwd: project, env });
    expect(named.status).toBe(0);
    expect(named.stdout).toContain('delivered');
    expect(readFileSync(join(project, 'named/n.md'), 'utf8')).toBe('NAMED-OUT');
    expect(postsOf(state).length).toBe(before + 1);

    // Once the attempt is no longer held, --batch has nothing to name.
    const again = await run(['collect', task, '--batch', 'msgbatch_80'], { cwd: project, env });
    expect(again.status).toBe(2);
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
    const out = await run(['run', ctx.fresh, '--dry-run'], { cwd: project, env: noPrice });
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

  // Delivery safety and the task's lifecycle: a conflict, a changed source, a symlinked target, cancel and clean.
  const lastBatch = () => Object.keys(state.batches).at(-1);
  const finish = (id, lines) => {
    const succeeded = lines.filter((line) => line.result.type === 'succeeded').length;
    Object.assign(state.batches[id], { processing_status: 'ended', lines, request_counts: counts(0, succeeded, lines.length - succeeded) });
  };
  const answer = (customId, text) => ({ custom_id: customId, result: { type: 'succeeded', message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } } });
  const submitPlan = async (name, body) => {
    writePlan(name, body);
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(real.status).toBe(0);
    return taskOf(real.stdout);
  };

  it('a target that already exists is refused at the preview and at the real run, and nothing is sent', async () => {
    mkdirSync(join(project, 'conf'), { recursive: true });
    writeFileSync(join(project, 'conf/a.md'), 'OTHER\n');
    const name = writePlan('plan-occupied.json', plan([{ id: 'a', source: 'a.md', target: 'conf/a.md' }]));
    const before = postsOf(state).length;
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    expect(dry.status).toBe(2);
    expect(dry.stderr).toContain('conf/a.md');
    const real = await run(['run', name, '--expect', '0'.repeat(64)], { cwd: project, env });
    expect(real.status).toBe(2);
    expect(postsOf(state).length).toBe(before);
    expect(readFileSync(join(project, 'conf/a.md'), 'utf8')).toBe('OTHER\n');
  });

  it('a target created after the preview is held at collect and never overwritten; the stored answer is delivered once the target is free', async () => {
    const task = await submitPlan('plan-conflict.json', plan([{ id: 'a', source: 'a.md', target: 'conf/late.md' }]));
    writeFileSync(join(project, 'conf/late.md'), 'OTHER\n');
    finish(lastBatch(), [answer('a__1', 'NEW')]);
    const out = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(out.stdout).toContain('target-conflict');
    expect(readFileSync(join(project, 'conf/late.md'), 'utf8')).toBe('OTHER\n');

    // The target is still taken: retry writes nothing and keeps the answer held.
    const before = postsOf(state).length;
    const blocked = await run(['retry', task], { cwd: project, env });
    expect(blocked.stdout).toContain('still held');
    expect(readFileSync(join(project, 'conf/late.md'), 'utf8')).toBe('OTHER\n');

    // Once the target is free, retry delivers the stored answer, without a new submission.
    rmSync(join(project, 'conf/late.md'));
    const freed = await run(['retry', task], { cwd: project, env });
    expect(freed.status).toBe(0);
    expect(freed.stdout).toContain('delivered from the stored answer');
    expect(readFileSync(join(project, 'conf/late.md'), 'utf8')).toBe('NEW');
    expect(postsOf(state).length).toBe(before);
  });

  it('a source changed after submission is held; retry resubmits it against the new source', async () => {
    writeFileSync(join(project, 'd.md'), 'draft one\n');
    const task = await submitPlan('plan-source.json', plan([{ id: 'd', source: 'd.md', target: 'out/d.md' }]));
    writeFileSync(join(project, 'd.md'), 'draft two\n');
    finish(lastBatch(), [answer('d__1', 'D-OUT')]);
    const held = await run(['collect', task], { cwd: project, env });
    expect(held.stdout).toContain('source-changed');
    expect(existsSync(join(project, 'out/d.md'))).toBe(false);

    const before = postsOf(state).length;
    const out = await run(['retry', task], { cwd: project, env });
    expect(out.status).toBe(0);
    const posts = postsOf(state).slice(before);
    expect(posts).toHaveLength(1);
    expect(posts[0].body.requests[0].custom_id).toBe('d__2');
    expect(posts[0].body.requests[0].params.messages[0].content).toBe('draft two\n');
    ctx.taskD = task;
  });

  it('cancel asks the provider to stop the open batch; clean refuses while it may be open and deletes with --force', async () => {
    const cancel = await run(['cancel', ctx.taskD], { cwd: project, env });
    expect(cancel.status).toBe(0);
    expect(cancel.stdout).toContain('canceling');
    expect(state.hits.some((h) => h.method === 'POST' && h.path.endsWith('/cancel'))).toBe(true);

    const refused = await run(['clean', ctx.taskD], { cwd: project, env });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('--force');

    const removed = await run(['clean', ctx.taskD, '--force'], { cwd: project, env });
    expect(removed.status).toBe(0);
    const gone = await run(['collect', ctx.taskD], { cwd: project, env });
    expect(gone.status).toBe(2);
  });

  it('a target path that crosses a symlink is refused by the preview and by the real run, before anything is sent', async () => {
    const outside = join(tmp.dir, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(project, 'linked'));
    const name = writePlan('plan-link.json', plan([{ id: 'l', source: 'a.md', target: 'linked/x.md' }]));
    const before = postsOf(state).length;
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    expect(dry.status).toBe(2);
    expect(dry.stderr).toContain('linked/x.md');
    const real = await run(['run', name, '--expect', '0'.repeat(64)], { cwd: project, env });
    expect(real.status).toBe(2);
    expect(postsOf(state).length).toBe(before);
    expect(existsSync(join(outside, 'x.md'))).toBe(false);
  });

  it('a target path that becomes a symlink after the submission is held with its answer stored; retry delivers it once the path is clean', async () => {
    const task = await submitPlan('plan-link-late.json', plan([{ id: 'l', source: 'a.md', target: 'late/x.md' }]));
    const outside = join(tmp.dir, 'outside-late');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(project, 'late'));
    finish(lastBatch(), [answer('l__1', 'L-OUT')]);
    const out = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(out.stdout).toContain('unsafe-target');
    expect(existsSync(join(outside, 'x.md'))).toBe(false);

    rmSync(join(project, 'late'));
    const before = postsOf(state).length;
    const freed = await run(['retry', task], { cwd: project, env });
    expect(freed.status).toBe(0);
    expect(freed.stdout).toContain('delivered from the stored answer');
    expect(readFileSync(join(project, 'late/x.md'), 'utf8')).toBe('L-OUT');
    expect(postsOf(state).length).toBe(before);
  });

  it('a stored answer is not delivered when its source changed after submission; retry resubmits the item against the new source', async () => {
    writeFileSync(join(project, 's.md'), 'v1\n');
    const task = await submitPlan('plan-stored-src.json', plan([{ id: 's', source: 's.md', target: 'conf/stored-src.md' }]));
    writeFileSync(join(project, 'conf/stored-src.md'), 'OTHER\n');
    finish(lastBatch(), [answer('s__1', 'S-OUT')]);
    const held = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(held.stdout).toContain('target-conflict');
    writeFileSync(join(project, 's.md'), 'v2\n');
    rmSync(join(project, 'conf/stored-src.md'));

    const before = postsOf(state).length;
    const out = await run(['retry', task], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).not.toContain('delivered from the stored answer');
    expect(existsSync(join(project, 'conf/stored-src.md'))).toBe(false);
    const posts = postsOf(state).slice(before);
    expect(posts).toHaveLength(1);
    expect(posts[0].body.requests[0].params.messages[0].content).toBe('v2\n');
  });

  it.skipIf(isRoot)('an I/O error while writing a delivered answer holds the answer; retry delivers it once the write works, with no new submission', async () => {
    const dir = join(project, 'ro');
    mkdirSync(dir, { recursive: true });
    const task = await submitPlan('plan-write-fail.json', plan([{ id: 'w', source: 'a.md', target: 'ro/w.md' }]));
    chmodSync(dir, 0o555);
    try {
      finish(lastBatch(), [answer('w__1', 'W-OUT')]);
      const out = await run(['collect', task, '--wait'], { cwd: project, env });
      expect(out.stdout).toContain('write-failed');
      expect(existsSync(join(dir, 'w.md'))).toBe(false);

      chmodSync(dir, 0o755);
      const before = postsOf(state).length;
      const freed = await run(['retry', task], { cwd: project, env });
      expect(freed.status).toBe(0);
      expect(freed.stdout).toContain('delivered from the stored answer');
      expect(readFileSync(join(dir, 'w.md'), 'utf8')).toBe('W-OUT');
      expect(postsOf(state).length).toBe(before);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  // A stop other than end_turn or stop_sequence never delivers its text: the text is partial or a refusal notice.
  it.each([
    ['refusal', 'stop_reason refusal'],
    ['pause_turn', 'stop_reason pause_turn'],
    ['model_context_window_exceeded', 'truncated: stop_reason model_context_window_exceeded'],
  ])('a stop_reason of %s is failed and its text is not written', async (stop, reason) => {
    const task = await submitPlan(`plan-stop-${stop}.json`, plan([{ id: 'x', source: 'a.md', target: `out/stop-${stop}.md` }]));
    finish(lastBatch(), [{ custom_id: 'x__1', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'PARTIAL' }], stop_reason: stop } } }]);
    const out = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(out.stdout).toContain('0 delivered, 1 failed');
    expect(out.stdout).toContain(`x: failed (${reason})`);
    expect(existsSync(join(project, `out/stop-${stop}.md`))).toBe(false);
  });

  // Send-side guards: each one refuses before the create request, so the fake records no POST.
  it('the cost gate refuses a plan whose worst case is above maxCostUsd, before anything is sent', async () => {
    const name = writePlan('plan-cost.json', plan([{ id: 'k', source: 'a.md', target: 'out/k.md' }], { maxCostUsd: 0.000001 }));
    const before = postsOf(state).length;
    const out = await run(['run', name, '--expect', '0'.repeat(64)], { cwd: project, env });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('exceeds plan.maxCostUsd');
    expect(postsOf(state).length).toBe(before);
  });

  it('retry counts the worst case of every earlier attempt against maxCostUsd, not only the new attempt', async () => {
    const name = writePlan('plan-cumulative.json', plan([{ id: 'u', source: 'a.md', target: 'cum/u.md' }], { maxOutputTokens: 1000, maxCostUsd: 0.03 }));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    expect(dry.status).toBe(0);
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(real.status).toBe(0);
    const task = taskOf(real.stdout);
    finish(lastBatch(), [{ custom_id: 'u__1', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'CUT' }], stop_reason: 'max_tokens' } } }]);
    await run(['collect', task, '--wait'], { cwd: project, env });

    const before = postsOf(state).length;
    const out = await run(['retry', task, '--max-output-tokens', '1500'], { cwd: project, env });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('cumulative');
    expect(postsOf(state).length).toBe(before);
  });

  it('run refuses without --expect, and refuses when a source changed after the preview', async () => {
    writeFileSync(join(project, 'e.md'), 'before\n');
    const name = writePlan('plan-digest.json', plan([{ id: 'e', source: 'e.md', target: 'out/e.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    expect(dry.status).toBe(0);
    writeFileSync(join(project, 'e.md'), 'after\n');
    const before = postsOf(state).length;
    const changed = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(changed.status).toBe(2);
    expect(changed.stderr).toContain('changed since the preview');
    const none = await run(['run', name], { cwd: project, env });
    expect(none.status).toBe(2);
    expect(none.stderr).toContain('run needs --expect');
    expect(postsOf(state).length).toBe(before);
    expect(existsSync(join(project, 'out/e.md'))).toBe(false);
  });

  it('a target under a hidden path, with a .. segment, or absolute is refused before anything is sent', async () => {
    const before = postsOf(state).length;
    const cases = [
      ['.github/k.md', 'hidden path'],
      ['../k.md', 'must not contain ..'],
      [join(tmp.dir, 'k.md'), 'relative path inside the project'],
    ];
    for (const [index, [target, message]] of cases.entries()) {
      const name = writePlan(`plan-target-${index}.json`, plan([{ id: 'k', source: 'a.md', target }]));
      const out = await run(['run', name, '--expect', '0'.repeat(64)], { cwd: project, env });
      expect(out.status, target).toBe(2);
      expect(out.stderr, target).toContain(message);
    }
    expect(postsOf(state).length).toBe(before);
  });

  it('a source that is a symlink to a file outside the project is refused before anything is sent', async () => {
    writeFileSync(join(tmp.dir, 'secret.md'), 'outside the project\n');
    symlinkSync(join(tmp.dir, 'secret.md'), join(project, 'escape.md'));
    const name = writePlan('plan-escape.json', plan([{ id: 'k', source: 'escape.md', target: 'out/k.md' }]));
    const before = postsOf(state).length;
    const out = await run(['run', name, '--expect', '0'.repeat(64)], { cwd: project, env });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('source escapes the project root');
    expect(postsOf(state).length).toBe(before);
  });

  it('collect reads the results from the endpoint origin, whatever results_url the status names', async () => {
    const other = { create: 'accept', nextId: 1, batches: {}, listed: [], hits: [], origin: null };
    const closeOther = await serve(other);
    try {
      const task = await submitPlan('plan-origin.json', plan([{ id: 'o', source: 'a.md', target: 'out/o.md' }]));
      const id = lastBatch();
      finish(id, [answer('o__1', 'O-OUT')]);
      state.batches[id].resultsUrl = `${other.origin}/elsewhere/${id}`;
      const out = await run(['collect', task], { cwd: project, env });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('1 delivered');
      expect(readFileSync(join(project, 'out/o.md'), 'utf8')).toBe('O-OUT');
      expect(other.hits).toHaveLength(0);
    } finally {
      await closeOther();
    }
  });

  it('a 4xx or 529 answer to create is a rejection (nothing created); a 5xx answer leaves the submission unknown; none is resubmitted', async () => {
    const cases = [
      ['reject', 'rejected', 'submission rejected'],
      ['overloaded', 'rejected', 'submission rejected'],
      ['fail', 'submit-unknown', 'submit-unknown'],
    ];
    for (const [mode, lastState, message] of cases) {
      state.create = mode;
      const name = writePlan(`plan-create-${mode}.json`, plan([{ id: 'a', source: 'a.md', target: `create-${mode}/a.md` }]));
      const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
      const before = postsOf(state).length;
      const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
      state.create = 'accept';
      expect(real.status, mode).toBe(1);
      expect(real.stderr, mode).toContain(message);
      expect(postsOf(state).length, mode).toBe(before + 1);
      const task = taskOf(real.stderr);
      expect(task, mode).toMatch(/^[0-9a-f]{16}$/);
      const listed = await run(['list'], { cwd: project, env });
      expect(listed.stdout, mode).toMatch(new RegExp(`${task}\\s+${lastState}\\s`));
    }
  });

  it('a target that an open task still owns is refused on a second run: nothing is sent twice', async () => {
    const name = writePlan('plan-idem.json', plan([{ id: 'x', source: 'a.md', target: 'idem/x.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const first = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(first.status).toBe(0);
    const before = postsOf(state).length;
    const second = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env });
    expect(second.status).toBe(2);
    expect(second.stderr).toContain('idem/x.md');
    expect(postsOf(state).length).toBe(before);
  });

  it('clean refuses a collected task whose paid answer is held, and deletes it only with --force', async () => {
    const task = await submitPlan('plan-clean-held.json', plan([{ id: 'h', source: 'a.md', target: 'conf/clean.md' }]));
    writeFileSync(join(project, 'conf/clean.md'), 'OTHER\n');
    finish(lastBatch(), [answer('h__1', 'HELD-OUT')]);
    await run(['collect', task, '--wait'], { cwd: project, env });
    const refused = await run(['clean', task], { cwd: project, env });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('hold a paid answer');
    const kept = await run(['collect', task], { cwd: project, env });
    expect(kept.status).toBe(0);
    const removed = await run(['clean', task, '--force'], { cwd: project, env });
    expect(removed.status).toBe(0);
  });

  it('result lines the engine ignores are counted, and the first row for an item wins', async () => {
    const task = await submitPlan('plan-lines.json', plan([
      { id: 'a', source: 'a.md', target: 'lines/a.md' },
      { id: 'b', source: 'b.md', target: 'lines/b.md' },
    ]));
    finish(lastBatch(), [
      answer('a__1', 'FIRST'),
      answer('a__1', 'SECOND'),
      answer('a__9', 'OTHER-ATTEMPT'),
      answer('zz__1', 'UNKNOWN'),
    ]);
    const out = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('3 result lines ignored');
    expect(out.stdout).toContain('a: delivered');
    expect(out.stdout).toContain('b: failed (no result line)');
    expect(readFileSync(join(project, 'lines/a.md'), 'utf8')).toBe('FIRST');
  });

  it('a tool call, an empty answer and a missing result line each fail their item and write no target', async () => {
    const task = await submitPlan('plan-shapes.json', plan([
      { id: 't', source: 'a.md', target: 'shape/t.md' },
      { id: 'e', source: 'b.md', target: 'shape/e.md' },
      { id: 'm', source: 'c.md', target: 'shape/m.md' },
    ]));
    finish(lastBatch(), [
      { custom_id: 't__1', result: { type: 'succeeded', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: {} }], stop_reason: 'end_turn' } } },
      answer('e__1', '   '),
    ]);
    const out = await run(['collect', task, '--wait'], { cwd: project, env });
    expect(out.stdout).toContain('t: failed (tool call instead of text)');
    expect(out.stdout).toContain('e: failed (empty answer)');
    expect(out.stdout).toContain('m: failed (no result line)');
    expect(existsSync(join(project, 'shape/t.md'))).toBe(false);
    expect(existsSync(join(project, 'shape/e.md'))).toBe(false);
  });

  it('every request carries the key named by batch.apiKeyEnv and the pinned anthropic-version; the key is never printed or stored', async () => {
    const dir = join(tmp.dir, 'key-env');
    mkdirSync(dir, { recursive: true });
    const { file } = writeProfile(dir, { stateDir: join(tmp.dir, 'state'), batch: { baseUrl: state.origin, wireApi: 'anthropic-batches', apiKeyEnv: 'OMC_TEST_BATCH_KEY' } });
    const keyed = { ...env, OMC_PROVIDER_PROFILES_FILE: file, OMC_TEST_BATCH_KEY: 'sk-ant-api03-custom-key' };
    const name = writePlan('plan-key.json', plan([{ id: 'k', source: 'a.md', target: 'key/k.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env: keyed });
    const before = postsOf(state).length;
    const real = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env: keyed });
    expect(real.status).toBe(0);
    const post = postsOf(state).slice(before)[0];
    expect(post.headers['x-api-key']).toBe('sk-ant-api03-custom-key');
    expect(post.headers['anthropic-version']).toBe('2023-06-01');
    expect(real.stdout + real.stderr).not.toContain('sk-ant-api03-custom-key');
    for (const record of recordsOf(tmp.dir)) expect(readFileSync(record, 'utf8')).not.toContain('sk-ant-api03-custom-key');
  });

  it('a missing key is refused before any request, and the message names the variable', async () => {
    const name = writePlan('plan-nokey.json', plan([{ id: 'n', source: 'a.md', target: 'nokey/n.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const noKey = { ...env };
    delete noKey.ANTHROPIC_API_KEY;
    const before = postsOf(state).length;
    const out = await run(['run', name, '--expect', digestOf(dry.stdout)], { cwd: project, env: noKey });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain('ANTHROPIC_API_KEY is not set');
    expect(postsOf(state).length).toBe(before);
  });

  it('collect refuses a task created with another key before any request, and never prints the key', async () => {
    const other = { ...env, ANTHROPIC_API_KEY: 'sk-ant-api03-other-key' };
    const before = state.hits.length;
    const out = await run(['collect', ctx.taskA], { cwd: project, env: other });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('created with another endpoint, wire or key');
    expect(state.hits.length).toBe(before);
    expect(out.stdout + out.stderr).not.toContain('sk-ant-api03-other-key');
  });

  it('collect refuses a task whose profile now names another batch.baseUrl, and sends nothing', async () => {
    const dir = join(tmp.dir, 'pin-url');
    mkdirSync(dir, { recursive: true });
    // The same state directory as the task: only the endpoint differs, so the pin is the only reason to refuse.
    const { file } = writeProfile(dir, { stateDir: join(tmp.dir, 'state'), batch: { baseUrl: 'http://127.0.0.1:1', wireApi: 'anthropic-batches' } });
    const before = state.hits.length;
    const out = await run(['collect', ctx.taskA], { cwd: project, env: { ...env, OMC_PROVIDER_PROFILES_FILE: file } });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('created with another endpoint, wire or key');
    expect(state.hits.length).toBe(before);
  });

  it('a profile without batch.wireApi is a configuration error: no default wire is selected', async () => {
    const dir = join(tmp.dir, 'wire-none');
    mkdirSync(dir, { recursive: true });
    const { file } = writeProfile(dir, { batch: { baseUrl: state.origin } });
    const out = await run(['run', ctx.abc, '--dry-run'], { cwd: project, env: { ...env, OMC_PROVIDER_PROFILES_FILE: file } });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('batch.wireApi is not set');
  });

  it('collect --wait --timeout returns when a batch read stalls: a body that never arrives does not hang the command', async () => {
    const task = await submitPlan('plan-stall.json', plan([{ id: 'z', source: 'a.md', target: 'stall/z.md' }]));
    state.stall = true;
    try {
      const started = Date.now();
      const out = await run(['collect', task, '--wait', '--timeout', '1'], { cwd: project, env, timeout: 20000 });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('still running after the timeout');
      expect(Date.now() - started).toBeLessThan(10000);
    } finally {
      state.stall = false;
    }
  }, 30000);

  it('a 429 whose Retry-After runs past the timeout is not waited out: the stall line names the error and the collect returns', async () => {
    const task = await submitPlan('plan-limit.json', plan([{ id: 'y', source: 'a.md', target: 'limit/y.md' }]));
    state.limited = true;
    try {
      const started = Date.now();
      const out = await run(['collect', task, '--timeout', '1'], { cwd: project, env, timeout: 20000 });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('stalled at the timeout (HTTP 429: slow down)');
      expect(Date.now() - started).toBeLessThan(10000);
    } finally {
      state.limited = false;
    }
  }, 30000);

  it('two concurrent runs of one plan submit once: the second is refused while the first holds the store lock', async () => {
    const name = writePlan('plan-race.json', plan([{ id: 'r', source: 'a.md', target: 'race/r.md' }]));
    const dry = await run(['run', name, '--dry-run'], { cwd: project, env });
    const digest = digestOf(dry.stdout);
    // Each process holds the task record's rename for 1.5 s, so the gap between the ownership check and the record is wide.
    const slow = join(tmp.dir, 'slow-rename.cjs');
    writeFileSync(slow, "const fs = require('node:fs');\nconst rename = fs.renameSync;\nfs.renameSync = (from, to) => {\n  if (String(to).endsWith('task.json')) { const end = Date.now() + 1500; while (Date.now() < end) { /* hold */ } }\n  return rename(from, to);\n};\n");
    const slowEnv = { ...env, NODE_OPTIONS: `--require ${slow}` };
    const before = postsOf(state).length;
    const [first, second] = await Promise.all([
      run(['run', name, '--expect', digest], { cwd: project, env: slowEnv }),
      run(['run', name, '--expect', digest], { cwd: project, env: slowEnv }),
    ]);
    expect(postsOf(state).length - before).toBe(1);
    expect([first.status, second.status].filter((status) => status === 0)).toHaveLength(1);
  }, 30000);
});
