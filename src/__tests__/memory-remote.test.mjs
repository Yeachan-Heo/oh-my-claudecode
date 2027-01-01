/* global Buffer, Response, URL, clearTimeout, process, setTimeout */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryEgress } from '../lib/external-policy.ts';
import { flushRemoteSpool, loadRemoteIngestConfig, refusedKeyNameNotice } from '../lib/memory-provider/remote-ingest.ts';
import { advisoryMarkClaimed, claimAdvisoryMark } from '../../scripts/lib/advisory-marks.mjs';

const PACKAGE_ROOT = process.cwd();
const NODE = process.execPath;
const OBSERVATION_SCRIPT = join(PACKAGE_ROOT, 'scripts', 'observation-capture.mjs');
const SESSION_START_SCRIPT = join(PACKAGE_ROOT, 'scripts', 'session-start.mjs');
const requireBridge = createRequire(import.meta.url);
const tempDirs = [];
const servers = [];
let bridge;

// A git repository of its own: the state root of a project is its .omc, so each test directory has a state root of its own.
function tempDir(prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  tempDirs.push(dir);
  return dir;
}

// A repository with one commit, so that it can have linked worktrees.
function mainWithCommit(prefix) {
  const dir = tempDir(prefix);
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

// A linked worktree of a repository from mainWithCommit, in a directory of its own, named by its real path.
function linkedWorktreeOf(main) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-wt-')));
  tempDirs.push(parent);
  const dir = join(parent, 'checkout');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', dir], { cwd: main, stdio: 'ignore' });
  return realpathSync(dir);
}

// Runs `run` with OMC_MEMORY=1 in the process environment: the queue location (remoteSpoolPath) reads it from there.
async function withOmcMemory(run) {
  const saved = process.env.OMC_MEMORY;
  process.env.OMC_MEMORY = '1';
  try {
    return await run();
  } finally {
    if (saved === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = saved;
  }
}

// A local HTTP server standing in for the claude-mem service. `respond` decides each answer from the request.
function startServer(respond, port = 0) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const reply = respond({ method: req.method, url: req.url, body, count: requests.length });
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, status: reply.status });
      // delayMs holds the answer back, as a slow service does; the request is recorded at once.
      setTimeout(() => {
        res.writeHead(reply.status, reply.headers ?? { 'content-type': 'application/json' });
        res.end(reply.body ?? '{}');
      }, reply.delayMs ?? 0);
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function writeClaudeMemConfig(cwd, baseUrl, timeoutMs = 1500) {
  // Outside the project: a file inside it is refused.
  const file = join(tempDir('cmem-config-'), 'external-memory.json');
  writeFileSync(file, JSON.stringify({
    provider: { type: 'claude-mem', baseUrl, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
    scope: { userId: 'test-user' },
    autoRecall: { repositoryRoot: cwd, timeoutMs },
  }));
  return file;
}

function ingestEnv(url) {
  return {
    OMC_MEMORY_REMOTE_INGEST: '1',
    OMC_MEMORY_REMOTE_URL: url,
    OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_MEMORY_TEST_REMOTE_KEY',
    OMC_MEMORY_TEST_REMOTE_KEY: 'test-remote-key',
  };
}

// A hook run as a child process. Asynchronous on purpose: the claude-mem and ingest servers live in this process, so a
// blocking spawn would leave their requests unanswered until the hook's own timeout ends.
function runChild(script, cwd, input, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [script], { cwd, env });
    let stdout = '';
    let stderr = '';
    let stdoutAt = 0;
    child.stdout.on('data', (chunk) => {
      if (stdoutAt === 0) stdoutAt = Date.now();
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, stdoutAt, closedAt: Date.now() });
    });
    child.stdin.end(input);
  });
}

function runObservation(payload, env) {
  return runChild(
    OBSERVATION_SCRIPT,
    payload.cwd,
    JSON.stringify({ hook_event_name: 'PostToolUse', ...payload }),
    { ...process.env, OMC_OBSERVATIONS: '', ...env },
    20_000,
  );
}

// A SessionStart hook run for one session and source.
function runSessionStart(cwd, sessionId, source, env) {
  return runChild(
    SESSION_START_SCRIPT,
    cwd,
    JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, cwd, source }),
    { ...process.env, ...env },
    60_000,
  );
}

function bashPayload(cwd, sessionId, toolUseId, command) {
  return {
    session_id: sessionId, cwd, tool_name: 'Bash', tool_use_id: toolUseId,
    tool_input: { command }, tool_response: { stdout: 'ok', exit_code: 0 },
  };
}

// Everything the hook left under the project's state root, for a failure message.
function stateDump(cwd) {
  const root = bridge.remoteSpoolPath(cwd).replace(/[\\/]state[\\/]memory-remote[\\/]spool\.jsonl$/, '');
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(root);
  return `root=${root} files=${JSON.stringify(files)}`;
}

function spoolLines(cwd) {
  const path = bridge.remoteSpoolPath(cwd);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8').split('\n').filter(line => line.trim() !== '');
}

// The hash by which the spool state names a line.
function lineSha(line) {
  return createHash('sha256').update(line).digest('hex');
}

// The systemMessage of the SessionStart output, or null when it printed nothing.
function systemMessageOf(stdout) {
  const text = stdout.trim();
  return text === '' ? null : JSON.parse(text).systemMessage;
}

// The untrusted envelope line that SessionStart adds to additionalContext.
function envelopeOf(stdout) {
  const additional = JSON.parse(stdout.trim()).hookSpecificOutput.additionalContext;
  const line = additional.split('\n').find(text => text.includes('untrusted_external_context'));
  return JSON.parse(line);
}

// The bridge is built once for the whole file, so every describe below can run alone (vitest -t).
beforeAll(() => {
  const built = spawnSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-recall-bridge.mjs')], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf-8',
    timeout: 120_000,
  });
  if (built.status !== 0) throw new Error(`bridge build failed: ${built.stderr}`);
  bridge = requireBridge(join(PACKAGE_ROOT, 'dist', 'hooks', 'memory-recall-bridge.cjs'));
});

afterAll(async () => {
  for (const server of servers) await new Promise((done) => server.close(() => done()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('claude-mem as an external memory dialect (OMC_MEMORY_EXTERNAL_CONFIG)', () => {

  it('sends one GET with scope=session-start at SessionStart and injects the context', async () => {
    const server = await startServer(() => ({ status: 200, body: JSON.stringify({ context: 'X', count: 1 }) }));
    const cwd = tempDir('cmem-start-');
    const env = {
      OMC_MEMORY_EXTERNAL_CONFIG: writeClaudeMemConfig(cwd, server.url),
      OMC_TEST_CMEM_TOKEN: 'cmem-token',
    };
    const result = await runChild(
      SESSION_START_SCRIPT,
      cwd,
      JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'cmem-start', cwd, source: 'startup' }),
      { ...process.env, ...env },
      30_000,
    );
    expect(result.status).toBe(0);
    const gets = server.requests.filter(request => request.method === 'GET' && request.url.startsWith('/api/hooks/context'));
    expect(gets, `hook stdout: ${result.stdout.slice(0, 300)} stderr: ${result.stderr.slice(-1500)}`).toHaveLength(1);
    const get = gets[0];
    const query = new URL(get.url, server.url).searchParams;
    expect(query.get('scope')).toBe('session-start');
    expect(query.get('project')).toBe(basename(cwd));
    expect(get.headers.authorization).toBe('Bearer cmem-token');
    expect(envelopeOf(result.stdout).untrusted_external_context.context).toBe('X');
  });

  it('sends no request for an address that is not https and not loopback', async () => {
    const cwd = tempDir('cmem-address-');
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error('no request expected');
    };
    try {
      const text = await bridge.sessionStartExternal({
        cwd,
        env: { OMC_MEMORY_EXTERNAL_CONFIG: writeClaudeMemConfig(cwd, 'http://example.com'), OMC_TEST_CMEM_TOKEN: 'cmem-token' },
        budgetMs: 1000,
      });
      expect(text).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toBe(0);
  });

  it('returns no block for an empty context answer', async () => {
    const server = await startServer(() => ({ status: 200, body: JSON.stringify({ context: '' }) }));
    const cwd = tempDir('cmem-empty-');
    const text = await bridge.sessionStartExternal({
      cwd,
      env: { OMC_MEMORY_EXTERNAL_CONFIG: writeClaudeMemConfig(cwd, server.url), OMC_TEST_CMEM_TOKEN: 'cmem-token' },
      budgetMs: 2000,
    });
    expect(text).toBeNull();
    expect(server.requests.length).toBe(1);
  });

  it('cuts a context over 6 KB to 6 KB in whole characters', async () => {
    const server = await startServer(() => ({ status: 200, body: JSON.stringify({ context: 'ż'.repeat(5000) }) }));
    const cwd = tempDir('cmem-cut-');
    const text = await bridge.sessionStartExternal({
      cwd,
      env: { OMC_MEMORY_EXTERNAL_CONFIG: writeClaudeMemConfig(cwd, server.url), OMC_TEST_CMEM_TOKEN: 'cmem-token' },
      budgetMs: 2000,
    });
    // 'ż' takes two bytes, so 6 KB holds exactly 3 072 of them.
    expect(JSON.parse(text).untrusted_external_context.context).toBe('ż'.repeat(3072));
  });

  it('a silent service and a large timeoutMs do not hold the hook after the output is written', async () => {
    // The answer comes after the 5 s timeoutMs (the schema maximum), so only the budget of the start can end the request.
    const server = await startServer(() => ({ status: 200, body: JSON.stringify({ context: 'X' }), delayMs: 20_000 }));
    const cwd = tempDir('cmem-silent-');
    const env = {
      OMC_MEMORY_EXTERNAL_CONFIG: writeClaudeMemConfig(cwd, server.url, 5000),
      OMC_TEST_CMEM_TOKEN: 'cmem-token',
      OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
    };
    const result = await runChild(
      SESSION_START_SCRIPT,
      cwd,
      JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'cmem-silent', cwd, source: 'startup' }),
      { ...process.env, ...env },
      60_000,
    );
    expect(result.status).toBe(0);
    expect(result.stdoutAt, `hook stderr: ${result.stderr.slice(-1500)}`).toBeGreaterThan(0);
    expect(server.requests.filter(request => request.url.startsWith('/api/hooks/context'))).toHaveLength(1);
    // Without the budget on the request, the hook stays alive until the 5 s timeoutMs from its start: about 2 s after the 3 s start budget
    // writes its output. With the budget, the gap is only the process exit; 1 s leaves room for a slow CI machine and still separates the two.
    expect(result.closedAt - result.stdoutAt).toBeLessThan(1000);
  });
});

describe('remote event spool (OMC_MEMORY_REMOTE_INGEST=1)', () => {
  it('posts a sanitized observation envelope with the platform header and drops the private block and the key', async () => {
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const cwd = tempDir('remote-secret-');
    const hook = await runObservation(
      bashPayload(cwd, 'ingest-1', 'tu-secret', 'echo sk-ant-api03-AAAAAAAAAAAAAAAAAAAA <private>tajne</private>'),
      ingestEnv(server.url),
    );
    expect(hook.status).toBe(0);
    expect(server.requests.length, `hook stderr: ${hook.stderr} stdout: ${hook.stdout} ${stateDump(cwd)}`).toBe(1);
    const post = server.requests[0];
    expect(post.method).toBe('POST');
    expect(post.url).toBe('/api/hooks/ingest');
    expect(post.headers['x-cmem-platform']).toBe('claude');
    expect(post.headers.authorization).toBe('Bearer test-remote-key');
    expect(post.body).not.toContain('tajne');
    expect(post.body).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    const envelope = JSON.parse(post.body).batch[0];
    expect(envelope.event).toBe('observation');
    expect(envelope.platform).toBe('claude');
    expect(envelope.payload.tool_name).toBe('Bash');
    expect(envelope.payload.tool_use_id).toBe('tu-secret');
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('captures a tool call in process: the spool holds the sanitized envelope when the send fails', async () => {
    const cwd = tempDir('remote-inproc-');
    const payload = bashPayload(cwd, 'ingest-inproc', 'tu-inproc', 'echo sk-ant-api03-BBBBBBBBBBBBBBBBBBBB <private>x</private>');
    await bridge.captureRemoteEvent({
      payload,
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async () => { throw new Error('connection refused'); },
    });
    const lines = spoolLines(cwd);
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain('BBBBBBBBBBBBBBBB');
    expect(lines[0]).not.toContain('<private>');
  });

  it('keeps every field at 16 KB or less', async () => {
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const cwd = tempDir('remote-cap-');
    const payload = bashPayload(cwd, 'ingest-2', 'tu-big', 'ls');
    payload.tool_response = { stdout: 'a'.repeat(40_000), exit_code: 0 };
    await runObservation(payload, ingestEnv(server.url));
    const sent = JSON.parse(server.requests[0].body).batch[0].payload;
    expect(Buffer.byteLength(sent.tool_response, 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('keeps the spool when the server is down and sends the oldest envelope first when it is back', async () => {
    const first = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const port = Number(new URL(first.url).port);
    await first.close();
    const cwd = tempDir('remote-down-');
    const down = await runObservation(bashPayload(cwd, 'ingest-3', 'tu-first', 'echo first'), ingestEnv(first.url));
    expect(down.status).toBe(0);
    expect(spoolLines(cwd).length).toBe(1);

    const back = await startServer(() => ({ status: 202, body: '{"accepted":2}' }), port);
    await runObservation(bashPayload(cwd, 'ingest-3', 'tu-second', 'echo second'), ingestEnv(back.url));
    const batch = JSON.parse(back.requests[0].body).batch;
    expect(batch.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-first', 'tu-second']);
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('splits a batch that the server refuses with 413, down to single envelopes', async () => {
    let refuseBatches = false;
    const server = await startServer((request) => {
      const size = JSON.parse(request.body).batch.length;
      if (!refuseBatches) return { status: 500, body: '{}' };
      return size > 1 ? { status: 413, body: '{}' } : { status: 202, body: '{"accepted":1}' };
    });
    const cwd = tempDir('remote-413-');
    const env = ingestEnv(server.url);
    for (const id of ['a', 'b', 'c']) await runObservation(bashPayload(cwd, 'ingest-4', `tu-${id}`, `echo ${id}`), env);
    expect(spoolLines(cwd).length).toBe(3);

    refuseBatches = true;
    const before = server.requests.length;
    await runObservation(bashPayload(cwd, 'ingest-4', 'tu-d', 'echo d'), env);
    const sent = server.requests.slice(before);
    expect(sent[0].status).toBe(413);
    expect(JSON.parse(sent[0].body).batch.length).toBe(4);
    const accepted = sent.filter(request => request.status === 202);
    expect(accepted.length).toBe(4);
    expect(accepted.every(request => JSON.parse(request.body).batch.length === 1)).toBe(true);
    expect(spoolLines(cwd)).toEqual([]);
  });

  // One envelope line already in the spool, as an earlier hook left it.
  function preEnvelope(cwd, id) {
    return JSON.stringify({
      v: 1, platform: 'claude', event: 'observation', project: basename(cwd), session_id: 'pre', ts: 1,
      payload: { session_id: 'pre', cwd, tool_name: 'Bash', tool_use_id: id, tool_input: '', tool_response: '' },
    });
  }

  it('waits the Retry-After seconds after a 429 before it sends again', async () => {
    const cwd = tempDir('remote-429-');
    const env = ingestEnv('http://127.0.0.1:9');
    const sentBatches = [];
    const answer = (status, headers = {}) => async (_url, init) => {
      sentBatches.push(JSON.parse(init.body).batch.length);
      return new Response('{}', { status, headers });
    };
    const capture = (id, now, fetchImpl) => bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-5', id, `echo ${id}`), root: cwd, env, now, fetchImpl,
    });
    const start = Date.now();
    await capture('tu-1', start, answer(429, { 'retry-after': '120' }));
    expect(sentBatches).toEqual([1]);
    await capture('tu-2', start + 119_000, answer(202));
    expect(sentBatches).toEqual([1]);
    expect(spoolLines(cwd)).toHaveLength(2);
    await capture('tu-3', start + 121_000, answer(202));
    expect(sentBatches).toEqual([1, 3]);
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('two parallel captures from a subdirectory of a git repository send each envelope once', async () => {
    const repo = tempDir('remote-parallel-');
    const sub = join(repo, 'src');
    mkdirSync(sub);
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}', delayMs: 300 }));
    const env = ingestEnv(server.url);
    await Promise.all([
      runObservation(bashPayload(sub, 'ingest-par', 'tu-par-a', 'echo a'), env),
      runObservation(bashPayload(sub, 'ingest-par', 'tu-par-b', 'echo b'), env),
    ]);
    const sent = server.requests.flatMap(request => JSON.parse(request.body).batch.map(envelope => envelope.payload.tool_use_id)).sort();
    expect(sent).toEqual(['tu-par-a', 'tu-par-b']);
    expect(JSON.parse(server.requests[0].body).batch[0].project).toBe(basename(repo).replace(/[^A-Za-z0-9._-]/g, '-'));
    expect(spoolLines(repo)).toEqual([]);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('stops sending when the capture budget ends and leaves the rest of a long spool for the next call', async () => {
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}', delayMs: 800 }));
    const cwd = tempDir('remote-budget-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${Array.from({ length: 45 }, (_, i) => preEnvelope(cwd, `pre-${i}`)).join('\n')}\n`);
    const hook = await runObservation(bashPayload(cwd, 'ingest-budget', 'tu-budget', 'echo b'), ingestEnv(server.url));
    expect(hook.status).toBe(0);
    expect(spoolLines(cwd).length).toBeGreaterThan(0);
    // An envelope the service received is not left in the spool: a request cut off by the budget is never sent twice.
    const received = server.requests.flatMap(request => JSON.parse(request.body).batch.map(envelope => envelope.payload.tool_use_id));
    const left = spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id);
    expect(received.filter(id => left.includes(id))).toEqual([]);
    expect([...received, ...left].sort()).toEqual([...Array.from({ length: 45 }, (_, i) => `pre-${i}`), 'tu-budget'].sort());
  });

  it('drops an envelope the service rejects with 400 and sends the rest', async () => {
    const server = await startServer((request) => {
      try {
        JSON.parse(request.body);
        return { status: 202, body: '{"accepted":1}' };
      } catch {
        return { status: 400, body: '{}' };
      }
    });
    const cwd = tempDir('remote-400-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${preEnvelope(cwd, 'pre-ok')}\n{"broken\n`);
    await runObservation(bashPayload(cwd, 'ingest-400', 'tu-400', 'echo ok'), ingestEnv(server.url));
    expect(spoolLines(cwd)).toEqual([]);
    expect(readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8')).toContain('"reason":"rejected"');
  });

  it('keeps the whole spool when the service refuses three envelopes in a row with 422: the send stops and waits', async () => {
    const server = await startServer(() => ({ status: 422, body: '{}' }));
    const cwd = tempDir('remote-422-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${preEnvelope(cwd, 'pre-a')}\n${preEnvelope(cwd, 'pre-b')}\n`);
    await runObservation(bashPayload(cwd, 'ingest-422', 'tu-422', 'echo new'), ingestEnv(server.url));
    expect(server.requests.length).toBeGreaterThan(0);
    expect(spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id)).toEqual(['pre-a', 'pre-b', 'tu-422']);
    const dropped = readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8');
    expect(dropped).toContain('"event":"remote_paused"');
    expect(dropped).not.toContain('"envelope"');
  });

  it('drops a refused envelope at once, with its body and reason, although the send stops before any envelope is accepted', async () => {
    // The service refuses pre-bad with 400 and fails every other request, as a request cut off by the budget does. A failed
    // request stops the send; no clock is involved.
    let serviceDown = true;
    const fetchImpl = async (_url, init) => {
      if (init.body.includes('"tool_use_id":"pre-bad"')) return new Response('{}', { status: 400 });
      if (serviceDown) throw new TypeError('fetch failed');
      return new Response('{"accepted":1}', { status: 202 });
    };
    const cwd = tempDir('remote-first-bad-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${Array.from({ length: 20 }, (_, i) => preEnvelope(cwd, i === 0 ? 'pre-bad' : `pre-${i - 1}`)).join('\n')}\n`);
    const env = ingestEnv('http://127.0.0.1:9');
    await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-first', 'tu-first-new', 'echo new'), root: cwd, env, fetchImpl });
    const dropped = readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({ reason: 'rejected', http_status: 400, envelope: { payload: { tool_use_id: 'pre-bad' } } });
    expect(spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id)).not.toContain('pre-bad');
    // The next call starts with the envelopes that are left, so the rest is sent.
    serviceDown = false;
    await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-first', 'tu-first-later', 'echo later'), root: cwd, env, fetchImpl });
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('stops after three refusals in a row, keeps the spool whole, and sends nothing until the pause ends', async () => {
    const server = await startServer(() => ({ status: 400, body: '{}' }));
    const cwd = tempDir('remote-pause-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${Array.from({ length: 20 }, (_, i) => preEnvelope(cwd, `pre-${i}`)).join('\n')}\n`);
    const env = ingestEnv(server.url);
    await runObservation(bashPayload(cwd, 'ingest-pause', 'tu-pause', 'echo pause'), env);
    // The binary split reaches the third refusal in eight requests, not in one request per envelope.
    expect(server.requests.length).toBeLessThanOrEqual(8);
    expect(spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id)).toEqual([...Array.from({ length: 20 }, (_, i) => `pre-${i}`), 'tu-pause']);
    const state = JSON.parse(readFileSync(join(dirname(spool), 'state.json'), 'utf-8'));
    expect(state.held.map(entry => entry.status)).toEqual([400, 400, 400]);
    expect(state.held.map(entry => entry.sha)).toEqual(spoolLines(cwd).slice(0, 3).map(lineSha));
    expect(state.retryAfter).toBeGreaterThan(Date.now());
    const sent = server.requests.length;
    await runObservation(bashPayload(cwd, 'ingest-pause', 'tu-pause-2', 'echo again'), env);
    expect(server.requests.length).toBe(sent);
    expect(readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8')).toContain('"event":"remote_paused"');
  });

  it('carries the refusals in a row from one call to the next: the third one pauses the send', async () => {
    const cwd = tempDir('remote-carry-');
    const spool = bridge.remoteSpoolPath(cwd);
    const env = ingestEnv('http://127.0.0.1:9');
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      bodies.push(init.body);
      return new Response('{}', { status: 400 });
    };
    const now = Date.parse('2026-12-22T10:00:00Z');
    for (const id of ['carry-1', 'carry-2', 'carry-3']) {
      await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-carry', id, `echo ${id}`), root: cwd, env, now, fetchImpl });
    }
    // One request per call: the first two refusals leave the spool at once, the third one stops the send and stays at its head.
    expect(bodies).toHaveLength(3);
    expect(spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id)).toEqual(['carry-3']);
    const state = JSON.parse(readFileSync(join(dirname(spool), 'state.json'), 'utf-8'));
    expect(state.held.map(entry => entry.status)).toEqual([400]);
    expect(state.held.map(entry => entry.sha)).toEqual(spoolLines(cwd).map(lineSha));
    expect(state.retryAfter).toBe(now + 60_000);
    // Nothing is sent before the pause ends.
    await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-carry', 'carry-4', 'echo carry-4'), root: cwd, env, now: now + 59_999, fetchImpl });
    expect(bodies).toHaveLength(3);
  });

  it('doubles the pause at each stop with no envelope accepted between, and stops at 900 s', async () => {
    const cwd = tempDir('remote-double-');
    const spool = bridge.remoteSpoolPath(cwd);
    const env = ingestEnv('http://127.0.0.1:9');
    const fetchImpl = async () => new Response('{}', { status: 400 });
    let now = Date.parse('2026-12-22T10:00:00Z');
    for (const id of ['double-1', 'double-2']) {
      await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-double', id, 'echo d'), root: cwd, env, now, fetchImpl });
    }
    const pauses = [];
    // The third refusal pauses for 60 s; each call from the end of the pause is refused again, so each one doubles the pause.
    for (let i = 0; i < 6; i++) {
      await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-double', `double-${i + 3}`, 'echo d'), root: cwd, env, now, fetchImpl });
      const state = JSON.parse(readFileSync(join(dirname(spool), 'state.json'), 'utf-8'));
      pauses.push(state.pauseS);
      expect(state.retryAfter).toBe(now + state.pauseS * 1000);
      now = state.retryAfter;
    }
    expect(pauses).toEqual([60, 120, 240, 480, 900, 900]);
  });

  it('a state left behind by a killed hook names lines that are gone, so the new envelopes are sent and none is held', async () => {
    const cwd = tempDir('remote-stale-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    // The held lines were settled and left the spool; the hook was killed before its state was written.
    const settled = [0, 1, 2].map(i => preEnvelope(cwd, `settled-${i}`));
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: 0, pauseS: 60, refusals: 0, held: settled.map(line => ({ sha: lineSha(line), status: 400 })) }));
    writeFileSync(spool, `${[0, 1].map(i => preEnvelope(cwd, `new-${i}`)).join('\n')}\n`);
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-stale', 'new-2', 'echo new'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async (_url, init) => {
        sent.push(...JSON.parse(init.body).batch.map(envelope => envelope.payload.tool_use_id));
        return new Response('{"accepted":3}', { status: 202 });
      },
    });
    expect(sent).toEqual(['new-0', 'new-1', 'new-2']);
    expect(spoolLines(cwd)).toEqual([]);
    expect(existsSync(join(dirname(spool), 'dropped.jsonl'))).toBe(false);
  });

  it('after the refused lines are removed by hand, the lines left are sent, not held by their position', async () => {
    const cwd = tempDir('remote-edited-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    const bad = [0, 1, 2].map(i => preEnvelope(cwd, `bad-${i}`));
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: 0, pauseS: 60, refusals: 3, held: bad.map(line => ({ sha: lineSha(line), status: 400 })) }));
    writeFileSync(spool, `${Array.from({ length: 50 }, (_, i) => preEnvelope(cwd, `good-${i}`)).join('\n')}\n`);
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-edited', 'good-50', 'echo good'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async (_url, init) => {
        sent.push(...JSON.parse(init.body).batch.map(envelope => envelope.payload.tool_use_id));
        return new Response('{"accepted":1}', { status: 202 });
      },
    });
    expect(sent).toEqual([...Array.from({ length: 50 }, (_, i) => `good-${i}`), 'good-50']);
    expect(spoolLines(cwd)).toEqual([]);
    expect(existsSync(join(dirname(spool), 'dropped.jsonl'))).toBe(false);
  });

  it('a cap applied by a killed hook that the state does not record: the lines still held stay held, the next ones are sent', async () => {
    const cwd = tempDir('remote-trimmed-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    const held = [0, 1, 2].map(i => preEnvelope(cwd, `trim-${i}`));
    // The state still names trim-0, which the cap removed from the head of the spool before the state was written.
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: 0, pauseS: 60, refusals: 3, held: held.map(line => ({ sha: lineSha(line), status: 400 })) }));
    writeFileSync(spool, `${[...held.slice(1), ...Array.from({ length: 3 }, (_, i) => preEnvelope(cwd, `ok-${i}`))].join('\n')}\n`);
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-trimmed', 'ok-new', 'echo new'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async (_url, init) => {
        sent.push(...JSON.parse(init.body).batch.map(envelope => envelope.payload.tool_use_id));
        return new Response('{"accepted":1}', { status: 202 });
      },
    });
    expect(sent).toEqual(['ok-0', 'ok-1', 'ok-2', 'ok-new']);
    // The two lines still held are settled by the first 202, with their body and reason; trim-0 has no row.
    const rows = readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.envelope.payload.tool_use_id)).toEqual(['trim-1', 'trim-2']);
    expect(rows.every(row => row.reason === 'rejected' && row.http_status === 400)).toBe(true);
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('holds only the head of the spool: a held line behind a new one is sent with it, and no row is written', async () => {
    const cwd = tempDir('remote-behind-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    const held = preEnvelope(cwd, 'held-x');
    // The state holds the second line of the spool. The first line is not held, so nothing is held at all: both are sent.
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: 0, pauseS: 60, refusals: 3, held: [{ sha: lineSha(held), status: 400 }] }));
    writeFileSync(spool, `${[preEnvelope(cwd, 'new-first'), held].join('\n')}\n`);
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-behind', 'new-last', 'echo behind'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async (_url, init) => {
        sent.push(...JSON.parse(init.body).batch.map(envelope => envelope.payload.tool_use_id));
        return new Response('{"accepted":3}', { status: 202 });
      },
    });
    expect(sent).toEqual(['new-first', 'held-x', 'new-last']);
    expect(spoolLines(cwd)).toEqual([]);
    expect(existsSync(join(dirname(spool), 'dropped.jsonl'))).toBe(false);
  });

  it('writes the row of an oversize envelope only under the spool lock, and releases the lock', async () => {
    const cwd = tempDir('remote-oversize-');
    const spool = bridge.remoteSpoolPath(cwd);
    const dropped = join(dirname(spool), 'dropped.jsonl');
    mkdirSync(dirname(spool), { recursive: true });
    // A fresh lock file of another holder: the spool lock stays busy until the capture budget ends.
    writeFileSync(`${spool}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    const oversize = bashPayload(cwd, 'oversize-'.padEnd(260 * 1024, 'x'), 'tu-oversize', 'echo big');
    const env = ingestEnv('http://127.0.0.1:9');
    const fetchImpl = async () => new Response('{}', { status: 202 });
    await bridge.captureRemoteEvent({ payload: oversize, root: cwd, env, fetchImpl });
    expect(existsSync(dropped)).toBe(false);
    rmSync(`${spool}.lock`, { force: true });
    await bridge.captureRemoteEvent({ payload: oversize, root: cwd, env, fetchImpl });
    const rows = readFileSync(dropped, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'remote_dropped', reason: 'oversize' });
    expect(existsSync(`${spool}.lock`)).toBe(false);
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('over the cap, the rows without a body are kept to the newest 100, and the refused envelope with its body stays', async () => {
    const cwd = tempDir('remote-cap-body-');
    const spool = bridge.remoteSpoolPath(cwd);
    const dropped = join(dirname(spool), 'dropped.jsonl');
    mkdirSync(dirname(spool), { recursive: true });
    const refusal = { ts: '2026-12-22T10:00:00.000Z', event: 'remote_dropped', reason: 'rejected', http_status: 400, envelope: { payload: { tool_use_id: 'kept-refusal' } } };
    const trimmed = Array.from({ length: 499 }, (_, i) => JSON.stringify({ ts: '2026-12-22T10:00:00.000Z', event: 'remote_dropped', reason: 'spool_full', count: i + 1 }));
    writeFileSync(dropped, `${[JSON.stringify(refusal), ...trimmed].join('\n')}\n`);
    // A full spool: this call trims one envelope and writes its row. The state holds a pause, so nothing is sent.
    const now = Date.parse('2026-12-22T10:00:00Z');
    writeFileSync(spool, `${Array.from({ length: 500 }, (_, i) => preEnvelope(cwd, `full-${i}`)).join('\n')}\n`);
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: now + 3_600_000, pauseS: 900, refusals: 3, held: [] }));
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-cap-body', 'tu-cap-body', 'echo cap'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      now,
      fetchImpl: async () => { sent.push(1); return new Response('{}', { status: 202 }); },
    });
    expect(sent).toEqual([]);
    const rows = readFileSync(dropped, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(101);
    expect(rows.filter(row => row.envelope).map(row => row.envelope.payload.tool_use_id)).toEqual(['kept-refusal']);
    // The rows without a body: the 499 trimmed rows (count 1..499) and this call's row (count 1, written last). The cap keeps the
    // newest 100 of the 500, so the first of them is count 401 and the last is this call's row.
    expect(rows[1].count).toBe(401);
    expect(rows[99].count).toBe(499);
    expect(rows[100]).toMatchObject({ event: 'remote_dropped', reason: 'spool_full', count: 1 });
  });

  it('after the pause, an accepted envelope settles the refusals held at the head of the spool, with their body and reason', async () => {
    const cwd = tempDir('remote-resume-');
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${[0, 1, 2, 3].map(i => preEnvelope(cwd, `pre-${i}`)).join('\n')}\n`);
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: 0, pauseS: 60, refusals: 3, held: [0, 1, 2].map(i => ({ sha: lineSha(preEnvelope(cwd, `pre-${i}`)), status: 400 })) }));
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-resume', 'tu-resume', 'echo resume'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async () => new Response('{"accepted":2}', { status: 202 }),
    });
    expect(spoolLines(cwd)).toEqual([]);
    const rows = readFileSync(join(dirname(spool), 'dropped.jsonl'), 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.envelope.payload.tool_use_id)).toEqual(['pre-0', 'pre-1', 'pre-2']);
    expect(rows.every(row => row.reason === 'rejected' && row.http_status === 400)).toBe(true);
    expect(JSON.parse(readFileSync(join(dirname(spool), 'state.json'), 'utf-8'))).toEqual({ retryAfter: 0, pauseS: 0, refusals: 0, held: [] });
  });

  it('keeps the newest 500 rows with a body in dropped.jsonl, readable by its owner only', async () => {
    const cwd = tempDir('remote-cap-rows-');
    const spool = bridge.remoteSpoolPath(cwd);
    const dropped = join(dirname(spool), 'dropped.jsonl');
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(dropped, `${Array.from({ length: 500 }, (_, i) => JSON.stringify({ event: 'remote_dropped', n: i, envelope: { payload: { tool_use_id: `old-${i}` } } })).join('\n')}\n`);
    writeFileSync(spool, `${preEnvelope(cwd, 'pre-bad')}\n`);
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-cap-rows', 'tu-ok', 'echo ok'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      fetchImpl: async (_url, init) => new Response('{}', { status: init.body.includes('"tool_use_id":"pre-bad"') ? 400 : 202 }),
    });
    const rows = readFileSync(dropped, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(500);
    expect(rows[0].n).toBe(1);
    expect(rows[499].envelope.payload.tool_use_id).toBe('pre-bad');
    expect(spoolLines(cwd)).toEqual([]);
    if (process.platform !== 'win32') expect(statSync(dropped).mode & 0o777).toBe(0o600);
  });

  it('a trim of the spool writes its row, and the row stays when 500 rows with a body fill dropped.jsonl', async () => {
    const cwd = tempDir('remote-trim-full-');
    const spool = bridge.remoteSpoolPath(cwd);
    const dropped = join(dirname(spool), 'dropped.jsonl');
    mkdirSync(dirname(spool), { recursive: true });
    const refusals = Array.from({ length: 500 }, (_, i) => JSON.stringify({ ts: '2026-12-22T10:00:00.000Z', event: 'remote_dropped', reason: 'rejected', http_status: 400, envelope: { payload: { tool_use_id: `kept-${i}` } } }));
    writeFileSync(dropped, `${refusals.join('\n')}\n`);
    // A full spool: this call adds one envelope and trims one. The state holds a pause, so nothing is sent.
    const now = Date.parse('2026-12-22T10:00:00Z');
    writeFileSync(spool, `${Array.from({ length: 500 }, (_, i) => preEnvelope(cwd, `full-${i}`)).join('\n')}\n`);
    writeFileSync(join(dirname(spool), 'state.json'), JSON.stringify({ retryAfter: now + 3_600_000, pauseS: 900, refusals: 3, held: [] }));
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-trim-full', 'tu-trim-full', 'echo trim'),
      root: cwd,
      env: ingestEnv('http://127.0.0.1:9'),
      now,
      fetchImpl: async () => { sent.push(1); return new Response('{}', { status: 202 }); },
    });
    expect(sent).toEqual([]);
    const rows = readFileSync(dropped, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(501);
    expect(rows.filter(row => row.envelope).map(row => row.envelope.payload.tool_use_id)).toEqual(Array.from({ length: 500 }, (_, i) => `kept-${i}`));
    expect(rows[500]).toMatchObject({ event: 'remote_dropped', reason: 'spool_full', count: 1 });
  });

  it('a trim of a full spool drops the envelopes of a refused checkout before the oldest allowed one', async () => {
    const cwd = tempDir('remote-trim-stopped-');
    const refused = tempDir('remote-trim-stopped-checkout-');
    disableExternalLLMFor(refused);
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    const allowed = Array.from({ length: 499 }, (_, i) => preEnvelope(cwd, `allowed-${i}`));
    // The refused envelope is the newest one in the spool, so the oldest-first trim would take the first allowed envelope.
    const stopped = JSON.stringify({ ...JSON.parse(preEnvelope(refused, 'stopped-0')), origin: refused });
    writeFileSync(spool, `${[...allowed, stopped].join('\n')}\n`);
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-trim-stopped', 'tu-trim-new', 'echo new'),
      root: cwd,
      env: ingestEnv('https://ingest.example.com'),
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
    });
    // The send failed, so nothing left the spool: the trim took the refused envelope and kept every allowed one.
    expect(spoolLines(cwd).map(line => JSON.parse(line).payload.tool_use_id)).toEqual([
      ...Array.from({ length: 499 }, (_, i) => `allowed-${i}`),
      'tu-trim-new',
    ]);
  });

  it('writes nothing and sends nothing for an off-record session', async () => {
    const { setOffRecord } = await import('../../scripts/lib/off-record-gate.mjs');
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const cwd = tempDir('remote-off-');
    const logDir = tempDir('remote-off-log-');
    const env = { ...ingestEnv(server.url), OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir };
    await setOffRecord({ directory: cwd, sessionId: 'ingest-6', offRecord: true }, { ...process.env, ...env });
    await runObservation(bashPayload(cwd, 'ingest-6', 'tu-off', 'echo off'), env);
    expect(server.requests.length).toBe(0);
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('sends nothing and writes no spool without the switch', async () => {
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const cwd = tempDir('remote-none-');
    const hook = await runObservation(bashPayload(cwd, 'ingest-7', 'tu-none', 'echo none'), {
      OMC_MEMORY_REMOTE_URL: server.url,
      OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_MEMORY_TEST_REMOTE_KEY',
      OMC_MEMORY_TEST_REMOTE_KEY: 'test-remote-key',
    });
    expect(hook.status).toBe(0);
    expect(hook.stdout.trim()).toBe('');
    expect(server.requests.length).toBe(0);
    expect(existsSync(bridge.remoteSpoolPath(cwd))).toBe(false);
  });

  // disableExternalLLM for one project, through the project file's security section (it can only tighten).
  function disableExternalLLMFor(cwd) {
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
  }

  // Files waiting in the inbox: a captured envelope is queued there until the lock holder merges it into the spool.
  function inboxFiles(cwd) {
    const dir = join(dirname(bridge.remoteSpoolPath(cwd)), 'inbox');
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  it('a capture with disableExternalLLM sends nothing to a remote address, queues nothing, and keeps the spool line', async () => {
    const cwd = tempDir('remote-disabled-capture-');
    disableExternalLLMFor(cwd);
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${preEnvelope(cwd, 'pre-off')}\n`);
    const sent = [];
    const fetchImpl = async (url) => {
      sent.push(url);
      return new Response('{"accepted":1}', { status: 202 });
    };
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-off', 'tu-off', 'echo off'),
      root: cwd,
      env: ingestEnv('https://ingest.example.com'),
      fetchImpl,
    });
    expect(sent).toEqual([]);
    expect(spoolLines(cwd)).toEqual([preEnvelope(cwd, 'pre-off')]);
    expect(inboxFiles(cwd)).toEqual([]);
  });

  it('reads the key only from an OMC_MEMORY_ variable name: any other name gives no configuration, so nothing is sent', () => {
    const base = ingestEnv('https://ingest.example.com');
    expect(loadRemoteIngestConfig(base)).not.toBeNull();
    expect(loadRemoteIngestConfig({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_TEST_REMOTE_KEY', OMC_TEST_REMOTE_KEY: 'test-remote-key' })).toBeNull();
    expect(loadRemoteIngestConfig({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_TELEGRAM_BOT_TOKEN', OMC_TELEGRAM_BOT_TOKEN: 'test-remote-key' })).toBeNull();
    expect(loadRemoteIngestConfig({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'TEST_REMOTE_KEY', TEST_REMOTE_KEY: 'test-remote-key' })).toBeNull();
    expect(loadRemoteIngestConfig({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'GITHUB_TOKEN', GITHUB_TOKEN: 'test-remote-key' })).toBeNull();
  });

  it('names a refused key variable in the notice, never its value; nothing for an accepted name or the switch off', () => {
    const base = ingestEnv('https://ingest.example.com');
    expect(refusedKeyNameNotice(base)).toBeNull();
    expect(refusedKeyNameNotice({ ...base, OMC_MEMORY_REMOTE_INGEST: '', OMC_MEMORY_REMOTE_KEY_ENV: 'GITHUB_TOKEN' })).toBeNull();
    const refused = refusedKeyNameNotice({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'GITHUB_TOKEN', GITHUB_TOKEN: 'test-remote-key' });
    expect(refused).toContain('"GITHUB_TOKEN"');
    expect(refused).not.toContain('test-remote-key');
    // A key pasted into the name setting names no variable, so it stays out of the notice.
    const pasted = refusedKeyNameNotice({ ...base, OMC_MEMORY_REMOTE_KEY_ENV: 'pasted-test-value' });
    expect(pasted).toContain('does not name a variable');
    expect(pasted).not.toContain('pasted-test-value');
  });

  // The notice comes from the SessionStart hook: a PostToolUse hook runs asynchronously, so its systemMessage does not reach the user.
  it('shows the refused key name once per session at SessionStart, never its value, and again after a compact', async () => {
    const cwd = tempDir('remote-name-');
    const env = {
      ...ingestEnv('https://ingest.example.com'),
      OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_TEST_REMOTE_KEY',
      OMC_TEST_REMOTE_KEY: 'test-remote-key',
      CLAUDE_CONFIG_DIR: tempDir('remote-name-config-'),
    };
    const capture = await runObservation(bashPayload(cwd, 'name-1', 'tu-name-1', 'echo one'), env);
    expect(capture.status).toBe(0);
    expect(capture.stdout.trim()).toBe('');
    const first = await runSessionStart(cwd, 'name-1', 'startup', env);
    expect(first.status).toBe(0);
    expect(first.stdout.trim().split('\n')).toHaveLength(1);
    expect(systemMessageOf(first.stdout)).toContain('OMC_MEMORY_REMOTE_KEY_ENV names "OMC_TEST_REMOTE_KEY"');
    expect(first.stdout + first.stderr).not.toContain('test-remote-key');
    const again = await runSessionStart(cwd, 'name-1', 'resume', env);
    expect(systemMessageOf(again.stdout) ?? '').not.toContain('OMC_MEMORY_REMOTE_KEY_ENV');
    const compacted = await runSessionStart(cwd, 'name-1', 'compact', env);
    expect(systemMessageOf(compacted.stdout)).toContain('"OMC_TEST_REMOTE_KEY"');
    const otherSession = await runSessionStart(cwd, 'name-2', 'startup', env);
    expect(systemMessageOf(otherSession.stdout)).toContain('"OMC_TEST_REMOTE_KEY"');
    expect(spoolLines(cwd)).toEqual([]);
  });

  it('reports a claimed remote-key-name mark without creating one', () => {
    const configDir = tempDir('remote-mark-check-config-');
    expect(advisoryMarkClaimed(configDir, 'mark-check', '', 'remote-key-name')).toBe(false);
    expect(existsSync(join(configDir, '.session-advisories'))).toBe(false);
    expect(claimAdvisoryMark(configDir, 'mark-check', '', 'remote-key-name')).toBe(true);
    expect(advisoryMarkClaimed(configDir, 'mark-check', '', 'remote-key-name')).toBe(true);
    expect(advisoryMarkClaimed(configDir, '', '', 'remote-key-name')).toBe(false);
  });

  it('names no variable at SessionStart for a value pasted into the name setting', async () => {
    const cwd = tempDir('remote-pasted-');
    const env = {
      ...ingestEnv('https://ingest.example.com'),
      OMC_MEMORY_REMOTE_KEY_ENV: 'pasted-test-value',
      CLAUDE_CONFIG_DIR: tempDir('remote-pasted-config-'),
    };
    const hook = await runSessionStart(cwd, 'pasted-1', 'startup', env);
    expect(hook.status).toBe(0);
    expect(systemMessageOf(hook.stdout)).toContain('OMC_MEMORY_REMOTE_KEY_ENV does not name a variable');
    expect(hook.stdout + hook.stderr).not.toContain('pasted-test-value');
  });

  it('shows no notice at SessionStart for a key name in the OMC_MEMORY_ form, and none while the switch is off', async () => {
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const cwd = tempDir('remote-name-ok-');
    const accepted = await runSessionStart(cwd, 'name-ok', 'startup', {
      ...ingestEnv(server.url),
      CLAUDE_CONFIG_DIR: tempDir('remote-name-ok-config-'),
    });
    expect(accepted.status).toBe(0);
    expect(systemMessageOf(accepted.stdout) ?? '').not.toContain('OMC_MEMORY_REMOTE_KEY_ENV');
    const capture = await runObservation(bashPayload(cwd, 'name-ok', 'tu-name-ok', 'echo ok'), {
      ...ingestEnv(server.url),
      CLAUDE_CONFIG_DIR: tempDir('remote-name-ok-capture-'),
    });
    expect(capture.status).toBe(0);
    expect(server.requests.length).toBe(1);

    const off = await runSessionStart(cwd, 'name-off', 'startup', {
      OMC_MEMORY_REMOTE_INGEST: '',
      OMC_MEMORY_REMOTE_KEY_ENV: 'GITHUB_TOKEN',
      GITHUB_TOKEN: 'test-remote-key',
      OMC_MEMORY_REMOTE_URL: 'https://ingest.example.com',
      CLAUDE_CONFIG_DIR: tempDir('remote-name-off-config-'),
    });
    expect(off.status).toBe(0);
    expect(systemMessageOf(off.stdout) ?? '').not.toContain('OMC_MEMORY_REMOTE_KEY_ENV');
  });

  it('a flush with disableExternalLLM sends nothing to a remote address and leaves the spool as it was', async () => {
    const cwd = tempDir('remote-disabled-flush-');
    disableExternalLLMFor(cwd);
    const spool = bridge.remoteSpoolPath(cwd);
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `${preEnvelope(cwd, 'pre-off')}\n`);
    const before = readFileSync(spool, 'utf-8');
    const env = ingestEnv('https://ingest.example.com');
    const config = loadRemoteIngestConfig(env);
    expect(config).not.toBeNull();
    const sent = [];
    const fetchImpl = async (url) => {
      sent.push(url);
      return new Response('{"accepted":1}', { status: 202 });
    };
    const egress = memoryEgress(cwd, cwd, { env, fetchImpl });
    await flushRemoteSpool(cwd, config, Date.now(), egress, Date.now() + 2000, env);
    expect(sent).toEqual([]);
    expect(readFileSync(spool, 'utf-8')).toBe(before);
  });

  it('adopts the legacy queue of a checkout once, and moves nothing while the legacy spool lock is busy', async () => {
    // A linked worktree: its own .omc is the legacy queue, while the project memory of the main worktree is another one.
    const cwd = linkedWorktreeOf(mainWithCommit('remote-legacy-adopt-'));
    const env = { ...ingestEnv('https://ingest.example.com'), OMC_MEMORY: '1' };
    const config = loadRemoteIngestConfig(env);
    // The legacy queue is the one of the checkout without OMC_MEMORY; the queue of the project is the one with it.
    const legacy = dirname(bridge.remoteSpoolPath(cwd, {}));
    const legacySpool = join(legacy, 'spool.jsonl');
    const legacyInbox = join(legacy, 'inbox');
    mkdirSync(legacyInbox, { recursive: true });
    writeFileSync(legacySpool, `${preEnvelope(cwd, 'legacy-spool')}\n`);
    writeFileSync(join(legacyInbox, '000-legacy.jsonl'), `${preEnvelope(cwd, 'legacy-inbox')}\n`);
    const legacyBefore = readFileSync(legacySpool, 'utf-8');
    const queue = dirname(bridge.remoteSpoolPath(cwd, env));
    const sent = [];
    const fetchImpl = async (_url, init) => {
      sent.push(...JSON.parse(init.body).batch);
      return new Response('{"accepted":2}', { status: 202 });
    };
    await withOmcMemory(async () => {
      // A fresh lock of another holder on the legacy spool. The deadline has passed, so the adoption gives up at once and the send
      // does not start: the legacy entries stay where they are.
      writeFileSync(`${legacySpool}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
      await flushRemoteSpool(cwd, config, Date.now(), memoryEgress(cwd, cwd, { env, fetchImpl }), Date.now(), env);
      expect(sent).toEqual([]);
      expect(readFileSync(legacySpool, 'utf-8')).toBe(legacyBefore);
      expect(readdirSync(legacyInbox)).toEqual(['000-legacy.jsonl']);
      expect(existsSync(join(queue, 'spool.jsonl'))).toBe(false);

      rmSync(`${legacySpool}.lock`, { force: true });
      await flushRemoteSpool(cwd, config, Date.now(), memoryEgress(cwd, cwd, { env, fetchImpl }), Date.now() + 2000, env);
      // Both legacy entries are adopted, sent once, in their order, and the legacy files are gone.
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['legacy-spool', 'legacy-inbox']);
      expect(existsSync(legacySpool)).toBe(false);
      expect(readdirSync(legacyInbox)).toEqual([]);
      expect(spoolLines(cwd)).toEqual([]);

      await flushRemoteSpool(cwd, config, Date.now(), memoryEgress(cwd, cwd, { env, fetchImpl }), Date.now() + 2000, env);
      expect(sent).toHaveLength(2);
    });
  });

  it('a linked worktree queues nothing and sends nothing while the switch is in its main worktree, and sends once it is lifted', async () => {
    const main = mainWithCommit('remote-wt-main-');
    const checkout = linkedWorktreeOf(main);
    disableExternalLLMFor(main);
    const env = { ...ingestEnv('https://ingest.example.com'), OMC_MEMORY: '1' };
    const sent = [];
    const fetchImpl = async (_url, init) => {
      sent.push(...JSON.parse(init.body).batch);
      return new Response('{"accepted":1}', { status: 202 });
    };
    const capture = (id) => bridge.captureRemoteEvent({
      payload: bashPayload(checkout, 'ingest-wt', id, `echo ${id}`), root: checkout, cwd: checkout, env, fetchImpl,
    });
    // OMC_MEMORY is set in the process environment too, as withOmcMemory does, so every reader sees the same switch.
    const saved = process.env.OMC_MEMORY;
    process.env.OMC_MEMORY = '1';
    try {
      await capture('tu-wt-off');
      expect(sent).toEqual([]);
      expect(existsSync(bridge.remoteSpoolPath(checkout))).toBe(false);
      expect(existsSync(bridge.remoteSpoolPath(main))).toBe(false);
      expect(inboxFiles(checkout)).toEqual([]);

      rmSync(join(main, '.claude'), { recursive: true, force: true });
      await capture('tu-wt-on');
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-wt-on']);
      // Under OMC_MEMORY=1 the events of a linked worktree name the project of its main worktree, which the reader uses.
      expect(sent[0].project).toBe(basename(main));
      expect(spoolLines(checkout)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = saved;
    }
  });

  it('names a linked worktree by its own checkout when OMC_MEMORY is not set', async () => {
    const checkout = linkedWorktreeOf(mainWithCommit('remote-wt-dev-'));
    const sent = [];
    await bridge.captureRemoteEvent({
      payload: bashPayload(checkout, 'ingest-wt-dev', 'tu-wt-dev', 'echo dev'),
      root: checkout,
      env: ingestEnv('https://ingest.example.com'),
      fetchImpl: async (_url, init) => {
        sent.push(...JSON.parse(init.body).batch);
        return new Response('{"accepted":1}', { status: 202 });
      },
    });
    expect(sent.map(envelope => envelope.project)).toEqual([basename(checkout)]);
  });

  it('an entry queued in a linked worktree outlives the removal of the worktree and leaves from the main worktree', async () => {
    const main = mainWithCommit('remote-wt-removed-');
    const checkout = linkedWorktreeOf(main);
    const env = { ...ingestEnv('https://ingest.example.com'), OMC_MEMORY: '1' };
    await withOmcMemory(async () => {
      // The service is down for the worktree, so its entry stays in the queue, which is the one of the main worktree.
      await bridge.captureRemoteEvent({
        payload: bashPayload(checkout, 'ingest-rm', 'tu-rm', 'echo rm'),
        root: checkout,
        cwd: checkout,
        env,
        fetchImpl: async () => { throw new Error('connection refused'); },
      });
      expect(spoolLines(main).map(line => JSON.parse(line).payload.tool_use_id)).toEqual(['tu-rm']);
      execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: main, stdio: 'ignore' });
      expect(existsSync(checkout)).toBe(false);

      const sent = [];
      await bridge.captureRemoteEvent({
        payload: bashPayload(main, 'ingest-rm', 'tu-main', 'echo main'),
        root: main,
        cwd: main,
        env,
        fetchImpl: async (_url, init) => {
          sent.push(...JSON.parse(init.body).batch);
          return new Response('{"accepted":2}', { status: 202 });
        },
      });
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-rm', 'tu-main']);
      // The origin is local: it never reaches the service.
      expect(sent.every(envelope => !('origin' in envelope))).toBe(true);
      expect(spoolLines(main)).toEqual([]);
    });
  });

  it('a switch set in a linked worktree holds that worktree\'s entry, and the entries of the main worktree still go out', async () => {
    const main = mainWithCommit('remote-wt-switch-');
    const checkout = linkedWorktreeOf(main);
    const env = { ...ingestEnv('https://ingest.example.com'), OMC_MEMORY: '1' };
    const sent = [];
    const accept = async (_url, init) => {
      sent.push(...JSON.parse(init.body).batch);
      return new Response('{"accepted":1}', { status: 202 });
    };
    await withOmcMemory(async () => {
      await bridge.captureRemoteEvent({
        payload: bashPayload(checkout, 'ingest-sw', 'tu-sw-held', 'echo held'),
        root: checkout,
        cwd: checkout,
        env,
        fetchImpl: async () => { throw new Error('connection refused'); },
      });
      // The switch is written in the worktree after its entry was queued.
      disableExternalLLMFor(checkout);
      await bridge.captureRemoteEvent({ payload: bashPayload(main, 'ingest-sw', 'tu-sw-main', 'echo main'), root: main, cwd: main, env, fetchImpl: accept });
      // The entry of the main worktree goes out; the entry of the checkout waits in the queue, with its origin.
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-sw-main']);
      const queued = spoolLines(main);
      expect(queued.map(line => JSON.parse(line).payload.tool_use_id)).toEqual(['tu-sw-held']);
      expect(JSON.parse(queued[0]).origin).toBe(checkout);

      rmSync(join(checkout, '.claude'), { recursive: true, force: true });
      await bridge.captureRemoteEvent({ payload: bashPayload(main, 'ingest-sw', 'tu-sw-later', 'echo later'), root: main, cwd: main, env, fetchImpl: accept });
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-sw-main', 'tu-sw-held', 'tu-sw-later']);
      expect(spoolLines(main)).toEqual([]);
    });
  });

  it('a switch set in a linked worktree holds its entries behind the main worktree entries, and keeps the order of both groups', async () => {
    const main = mainWithCommit('remote-wt-order-');
    const checkout = linkedWorktreeOf(main);
    const env = { ...ingestEnv('https://ingest.example.com'), OMC_MEMORY: '1' };
    const queue = (cwd, id) => bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-order', id, `echo ${id}`),
      root: cwd,
      cwd,
      env,
      fetchImpl: async () => { throw new Error('connection refused'); },
    });
    await withOmcMemory(async () => {
      // Queued while the service is down: checkout, main, checkout, main.
      await queue(checkout, 'tu-b1');
      await queue(main, 'tu-a');
      await queue(checkout, 'tu-b2');
      await queue(main, 'tu-c');
      disableExternalLLMFor(checkout);
      const sent = [];
      await bridge.captureRemoteEvent({
        payload: bashPayload(main, 'ingest-order', 'tu-d', 'echo tu-d'),
        root: main,
        cwd: main,
        env,
        fetchImpl: async (_url, init) => {
          sent.push(...JSON.parse(init.body).batch);
          return new Response('{"accepted":3}', { status: 202 });
        },
      });
      expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-a', 'tu-c', 'tu-d']);
      const held = spoolLines(main);
      expect(held.map(line => JSON.parse(line).payload.tool_use_id)).toEqual(['tu-b1', 'tu-b2']);
      expect(held.every(line => JSON.parse(line).origin === checkout)).toBe(true);
    });
  });

  it('a session whose switch is in its root A sends nothing and queues nothing, though its working directory is in B', async () => {
    const a = mainWithCommit('remote-session-a-');
    const b = mainWithCommit('remote-session-b-');
    disableExternalLLMFor(a);
    const env = ingestEnv('https://ingest.example.com');
    const sent = [];
    const accept = async (_url, init) => {
      sent.push(...JSON.parse(init.body).batch);
      return new Response('{"accepted":1}', { status: 202 });
    };
    const capture = (id) => bridge.captureRemoteEvent({
      payload: bashPayload(b, 'ingest-session', id, `echo ${id}`), root: a, cwd: b, env, fetchImpl: accept,
    });
    await capture('tu-off');
    expect(sent).toEqual([]);
    expect(existsSync(bridge.remoteSpoolPath(a))).toBe(false);
    expect(existsSync(bridge.remoteSpoolPath(b))).toBe(false);

    rmSync(join(a, '.claude'), { recursive: true, force: true });
    await capture('tu-on');
    expect(sent.map(envelope => envelope.payload.tool_use_id)).toEqual(['tu-on']);
    expect(spoolLines(a)).toEqual([]);
  });

  it('a remote ingest server at a loopback address gets nothing under the switch, and the entry queued before it stays', async () => {
    const cwd = tempDir('remote-loopback-off-');
    const server = await startServer(() => ({ status: 202, body: '{"accepted":1}' }));
    const env = ingestEnv(server.url);
    await bridge.captureRemoteEvent({
      payload: bashPayload(cwd, 'ingest-loop', 'tu-held', 'echo held'),
      root: cwd,
      env,
      fetchImpl: async () => { throw new Error('connection refused'); },
    });
    expect(spoolLines(cwd)).toHaveLength(1);

    disableExternalLLMFor(cwd);
    await bridge.captureRemoteEvent({ payload: bashPayload(cwd, 'ingest-loop', 'tu-off', 'echo off'), root: cwd, env });
    expect(server.requests).toHaveLength(0);
    expect(spoolLines(cwd)).toHaveLength(1);
  });
});
