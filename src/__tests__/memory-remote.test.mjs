/* global Buffer, URL, clearTimeout, process, setTimeout */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  tempDirs.push(dir);
  return dir;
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
      res.writeHead(reply.status, reply.headers ?? { 'content-type': 'application/json' });
      res.end(reply.body ?? '{}');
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

function writeClaudeMemConfig(cwd, baseUrl) {
  const file = join(cwd, 'external-memory.json');
  writeFileSync(file, JSON.stringify({
    provider: { type: 'claude-mem', baseUrl, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
    scope: { userId: 'test-user' },
    autoRecall: { repositoryRoot: cwd, timeoutMs: 1500 },
  }));
  return file;
}

function ingestEnv(url) {
  return {
    OMC_MEMORY_REMOTE_INGEST: '1',
    OMC_MEMORY_REMOTE_URL: url,
    OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_TEST_REMOTE_KEY',
    OMC_TEST_REMOTE_KEY: 'test-remote-key',
  };
}

// A hook run as a child process. Asynchronous on purpose: the claude-mem and ingest servers live in this process, so a
// blocking spawn would leave their requests unanswered until the hook's own timeout ends.
function runChild(script, cwd, input, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(NODE, [script], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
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

// The untrusted envelope line that SessionStart adds to additionalContext.
function envelopeOf(stdout) {
  const additional = JSON.parse(stdout.trim()).hookSpecificOutput.additionalContext;
  const line = additional.split('\n').find(text => text.includes('untrusted_external_context'));
  return JSON.parse(line);
}

describe('claude-mem as an external memory dialect (OMC_MEMORY_EXTERNAL_CONFIG)', () => {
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

  it('sends one GET with scope=session-start at SessionStart and injects the context in a 6 KB envelope', async () => {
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
    const get = server.requests.find(request => request.method === 'GET' && request.url.startsWith('/api/hooks/context'));
    expect(get, `hook stdout: ${result.stdout.slice(0, 300)} stderr: ${result.stderr.slice(-1500)}`).toBeDefined();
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

  it('waits 60 seconds after a 429 with Retry-After: 60 before it sends again', async () => {
    const server = await startServer(() => ({ status: 429, headers: { 'retry-after': '60' }, body: '{}' }));
    const cwd = tempDir('remote-429-');
    const env = ingestEnv(server.url);
    await runObservation(bashPayload(cwd, 'ingest-5', 'tu-1', 'echo 1'), env);
    expect(server.requests.length).toBe(1);
    expect(spoolLines(cwd).length).toBe(1);

    await runObservation(bashPayload(cwd, 'ingest-5', 'tu-2', 'echo 2'), env);
    expect(server.requests.length).toBe(1);
    expect(spoolLines(cwd).length).toBe(2);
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
      OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_TEST_REMOTE_KEY',
      OMC_TEST_REMOTE_KEY: 'test-remote-key',
    });
    expect(hook.status).toBe(0);
    expect(hook.stdout.trim()).toBe('');
    expect(server.requests.length).toBe(0);
    expect(existsSync(bridge.remoteSpoolPath(cwd))).toBe(false);
  });
});
