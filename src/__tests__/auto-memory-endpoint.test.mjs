// Autonomous memory pipeline with the endpoint backend (OMC_BACKGROUND_BACKEND=endpoint): batching by the profile batchSize,
// masking, refusal of a remote profile, retriable failures, the gaps listing and the default claude backend.
// The endpoint is a loopback HTTP server in this process; the pipeline runs as a child process (async, so the server answers).
import { execFile } from 'node:child_process';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { closeEvents, insertSummary, openEvents } from '../../scripts/lib/observation-store.mjs';

const PIPELINE = fileURLToPath(new URL('../../scripts/auto-memory.mjs', import.meta.url));
const HOUR = 60 * 60 * 1000;
const EXTRACTION_LINE = '[OMC AUTO MEMORY EXTRACTION]';
const SUMMARY_LINE = '[OMC AUTO MEMORY SUMMARY]';

const FAKE_CLAUDE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'claude extract', total_cost_usd: 0 }) + '\\n');
`;

// Preloaded into the pipeline of the remote tests: a request to example.test (a remote address, so the profile needs remoteOk) goes to the
// endpoint stand-in on the port in MEMORY_TEST_REMOTE_PORT. Without the variable the request is left as it is.
const REMOTE_TO_LOCAL = [
  "'use strict';",
  'const send = globalThis.fetch;',
  'globalThis.fetch = (input, init) => {',
  "  const url = new URL(String(input?.url ?? input));",
  "  if (url.hostname === 'example.test' && process.env.MEMORY_TEST_REMOTE_PORT) {",
  "    url.protocol = 'http:';",
  "    url.host = 'localhost:' + process.env.MEMORY_TEST_REMOTE_PORT;",
  '  }',
  '  return send(url.href, init);',
  '};',
].join('\n') + '\n';

const boxes = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

function sandbox() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'auto-memory-endpoint-')));
  boxes.push(root);
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  const preload = join(root, 'remote-to-local.cjs');
  writeFileSync(preload, REMOTE_TO_LOCAL);
  return { root, home: join(root, 'home'), cfg: join(root, 'claude'), project, bin, log: join(root, 'claude-calls.jsonl'), preload };
}

function transcriptDir(box) {
  return join(box.cfg, 'projects', realpathSync(box.project).replace(/[^A-Za-z0-9]/g, '-'));
}

// The transcript of a session that ran in `cwd`; null writes a transcript that names no cwd.
function writeSession(box, sid, idleMs, text = 'Done: the build uses tabs.', cwd = realpathSync(box.project)) {
  const dir = transcriptDir(box);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sid}.jsonl`);
  const stamp = new Date().toISOString();
  const named = cwd === null ? {} : { cwd };
  writeFileSync(file, [
    JSON.stringify({ type: 'user', timestamp: stamp, ...named, message: { role: 'user', content: 'Fix the build.' } }),
    JSON.stringify({ type: 'assistant', timestamp: stamp, ...named, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n');
  const at = new Date(Date.now() - idleMs);
  utimesSync(file, at, at);
  return file;
}

function storeOf(box) {
  const hash = createHash('sha256').update(realpathSync(box.project)).digest('hex').slice(0, 16);
  return join(box.home, '.omc', 'auto-memory', `${basename(box.project)}-${hash}`);
}

// Endpoint stand-in: a batch answers every `[[SESSION id]]` header of the request with its own extract (except the ids in
// omitFromBatch); a summary answers plainly. `rejectIf(raw, ids)` may return a status that refuses one request.
function endpoint(options = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      hits.push({ raw, auth: req.headers.authorization ?? null });
      const body = JSON.parse(raw);
      const user = body.messages.find((m) => m.role === 'user').content;
      const ids = [...user.matchAll(/^\[\[SESSION ([A-Za-z0-9_-]+)\]\]$/gm)].map((match) => match[1]);
      const status = options.status ?? options.rejectIf?.(raw, ids);
      if (status) {
        res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '60' });
        res.end('{"error":"busy"}');
        return;
      }
      if (options.emptyIf?.(raw)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: null } }], model: 'm1' }));
        return;
      }
      if (options.blankIf?.(raw)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '' } }], model: 'm1' }));
        return;
      }
      let content = 'Single extract.';
      if (user.startsWith(SUMMARY_LINE)) content = 'Summary of the sessions.';
      else if (ids.length > 0) {
        const answered = ids.filter((id) => ids.length === 1 || !(options.omitFromBatch ?? []).includes(id));
        content = answered.map((id) => `[[SESSION ${id}]]\nExtract of ${id}.`).join('\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], model: 'm1' }));
    });
  });
  return new Promise((resolve) => srv.listen(0, 'localhost', () => resolve({ port: srv.address().port, hits, close: () => new Promise((done) => srv.close(done)) })));
}

function profilesFile(box, profile) {
  const file = join(box.root, 'endpoints.jsonc');
  writeFileSync(file, JSON.stringify({ primary: 'main', profiles: { main: profile } }));
  return file;
}

function runAsync(box, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    CLAUDE_CONFIG_DIR: box.cfg,
    OMC_AUTO_MEMORY: '1',
    OMC_CLAUDE_CHILD_BIN: box.bin,
    FAKE_LOG: box.log,
    OMC_BACKGROUND_BACKEND: '',
    OMC_ENDPOINT_PROFILES_FILE: '',
    OMC_ENDPOINT_KEY_1: 'k1-secret',
    CLAUDE_PLUGIN_ROOT: '',
    OMC_STATE_DIR: '',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${box.preload.replace(/\\/g, '/')}"`.trim(),
    ...extraEnv,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [PIPELINE, ...args], { cwd: box.project, env, encoding: 'utf8', timeout: 120000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

const rebuild = (box, extra = [], env = {}) => runAsync(box, ['--rebuild', '--project', box.project, ...extra], env);

// The environment of a local endpoint (loopback: it needs no remoteOk and leaves no machine).
const localEnv = (box, srv, extra = {}) => ({
  OMC_BACKGROUND_BACKEND: 'endpoint',
  OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] }),
  ...extra,
});

// The environment of a remote endpoint: example.test, answered by the stand-in of `srv` through the preload (see REMOTE_TO_LOCAL).
const remoteEnv = (box, srv, extra = {}) => ({
  OMC_BACKGROUND_BACKEND: 'endpoint',
  OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true }),
  MEMORY_TEST_REMOTE_PORT: String(srv.port),
  ...extra,
});

// Puts the security switch in a directory: a session that ran there is not sent to a remote address.
function sealDir(dir) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}
const extractRequests = (srv) => srv.hits.filter((hit) => hit.raw.includes(EXTRACTION_LINE));

describe('auto memory with the endpoint backend', () => {
  it('batchSize 2 sends three sessions in two extraction requests and writes three extracts', async () => {
    const box = sandbox();
    // Distinct idle times: the queue is newest first, so s3 is the lone request on every machine (equal mtimes fall back to readdir order).
    ['s1', 's2', 's3'].forEach((sid, index) => writeSession(box, sid, (20 + index) * HOUR));
    const srv = await endpoint();
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 2 });
      const result = await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file });
      expect(result.status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(2);
      expect(srv.hits.filter((hit) => hit.raw.includes(SUMMARY_LINE))).toHaveLength(1);
      expect(srv.hits[0].auth).toBe('Bearer k1-secret');
      expect(readFileSync(join(storeOf(box), 'raw', 's1.md'), 'utf8')).toContain('Extract of s1.');
      expect(readFileSync(join(storeOf(box), 'raw', 's3.md'), 'utf8')).toContain('Single extract.');
      expect(existsSync(box.log)).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a key-like text in a transcript never reaches the endpoint or an extract', async () => {
    const box = sandbox();
    writeSession(box, 'leak', 20 * HOUR, 'The token is sk-ant-abc123def456 in the config.');
    const srv = await endpoint();
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes('abc123def456'))).toBe(false);
      expect(existsSync(join(storeOf(box), 'raw', 'leak.md'))).toBe(true);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a remote profile without remoteOk exits 2 and sends nothing', async () => {
    const box = sandbox();
    writeSession(box, 'old', 20 * HOUR);
    const srv = await endpoint();
    try {
      const file = profilesFile(box, { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1] });
      const result = await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file });
      expect(result.status).toBe(2);
      expect(srv.hits).toHaveLength(0);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a 429 from the endpoint leaves the session pending in jobs.json and writes no extract', async () => {
    const box = sandbox();
    writeSession(box, 'busy', 20 * HOUR);
    const srv = await endpoint({ status: 429 });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      const jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.busy.state).toBe('pending');
      expect(existsSync(join(storeOf(box), 'raw', 'busy.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a batch whose answer lacks one session keeps the others when that session is asked alone and refused', async () => {
    const box = sandbox();
    writeSession(box, 's1', 20 * HOUR);
    writeSession(box, 's2', 20 * HOUR, 'Done: MARK-S2 built.');
    writeSession(box, 's3', 20 * HOUR);
    const refuseSingleS2 = (raw, ids) => (ids.length === 0 && raw.includes('MARK-S2') && !raw.includes(SUMMARY_LINE) ? 400 : undefined);
    const srv = await endpoint({ omitFromBatch: ['s2'], rejectIf: refuseSingleS2 });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 's1.md'), 'utf8')).toContain('Extract of s1.');
      expect(readFileSync(join(storeOf(box), 'raw', 's3.md'), 'utf8')).toContain('Extract of s3.');
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).s2.state).toBe('pending');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a batch the endpoint refuses as too large is asked session by session', async () => {
    const box = sandbox();
    for (const sid of ['s1', 's2', 's3']) writeSession(box, sid, 20 * HOUR);
    const srv = await endpoint({ rejectIf: (raw, ids) => (ids.length > 1 ? 413 : undefined) });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      for (const sid of ['s1', 's2', 's3']) expect(readFileSync(join(storeOf(box), 'raw', `${sid}.md`), 'utf8')).toContain('Single extract.');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a refusal of the endpoint (400) leaves the session pending, not failed', async () => {
    const box = sandbox();
    writeSession(box, 'busy', 20 * HOUR);
    const srv = await endpoint({ status: 400 });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).busy.state).toBe('pending');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a 404 from the endpoint stops each start and charges no attempt: no session is failed after three starts', async () => {
    const box = sandbox();
    writeSession(box, 'gone', 20 * HOUR);
    const srv = await endpoint({ status: 404 });
    try {
      const env = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] }) };
      for (let start = 0; start < 3; start += 1) expect((await rebuild(box, [], env)).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(3);
      const jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.gone.state).toBe('pending');
      expect(jobs.gone.attempts ?? 0).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'gone.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a 5xx for one session alone is charged to that session; the other sessions of its batch are extracted', async () => {
    const box = sandbox();
    writeSession(box, 'a', 20 * HOUR);
    writeSession(box, 'b', 21 * HOUR);
    writeSession(box, 'slow', 22 * HOUR, 'Done: ZZ-SLOW build.');
    const srv = await endpoint({ rejectIf: (raw) => (raw.includes('ZZ-SLOW') ? 500 : undefined) });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'a.md'), 'utf8')).toContain('Single extract.');
      expect(readFileSync(join(storeOf(box), 'raw', 'b.md'), 'utf8')).toContain('Single extract.');
      expect(existsSync(join(storeOf(box), 'raw', 'slow.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).slow).toMatchObject({ state: 'pending', attempts: 1 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a full outage charges no session, stops at its first single request, and the next start asks another session first', async () => {
    const box = sandbox();
    writeSession(box, 'x', 20 * HOUR);
    writeSession(box, 'y', 21 * HOUR);
    writeSession(box, 'z', 22 * HOUR);
    const srv = await endpoint({ status: 500 });
    try {
      const env = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 }) };
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(2);
      let jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.x).toMatchObject({ state: 'pending', attempts: 0 });
      expect(jobs.y).toBeUndefined();
      expect(jobs.z).toBeUndefined();
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(4);
      jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.y).toMatchObject({ state: 'pending', attempts: 0 });
      expect(jobs.x).toMatchObject({ state: 'pending', attempts: 0 });
      expect(jobs.z).toBeUndefined();
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session still pending after three attempts is marked failed', async () => {
    const box = sandbox();
    const file = writeSession(box, 'slow', 20 * HOUR);
    mkdirSync(storeOf(box), { recursive: true });
    writeFileSync(join(storeOf(box), 'jobs.json'), JSON.stringify({ slow: { mtimeMs: statSync(file).mtimeMs, state: 'pending', attempts: 2, at: 1 } }));
    const srv = await endpoint({ status: 400 });
    try {
      const profile = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profile })).status).toBe(0);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).slow.state).toBe('failed');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('three starts against an unavailable endpoint charge no attempt; the session is extracted once the endpoint answers', async () => {
    const box = sandbox();
    writeSession(box, 'down', 20 * HOUR);
    const state = { status: 503 };
    const srv = await endpoint(state);
    try {
      const env = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1] }) };
      for (let start = 0; start < 3; start += 1) expect((await rebuild(box, [], env)).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(3);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).down.attempts ?? 0).toBe(0);
      state.status = undefined;
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'down.md'), 'utf8')).toContain('Single extract.');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a 200 with no content is charged to its session alone; the other sessions of its batch are extracted', async () => {
    const box = sandbox();
    writeSession(box, 'a', 20 * HOUR);
    writeSession(box, 'b', 21 * HOUR);
    writeSession(box, 'nul', 22 * HOUR, 'Done: ZZ-NULL build.');
    const srv = await endpoint({ emptyIf: (raw) => raw.includes('ZZ-NULL') });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'a.md'), 'utf8')).toContain('Single extract.');
      expect(readFileSync(join(storeOf(box), 'raw', 'b.md'), 'utf8')).toContain('Single extract.');
      expect(existsSync(join(storeOf(box), 'raw', 'nul.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).nul).toMatchObject({ state: 'pending', attempts: 1 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a 200 with empty text is charged to its session alone, as a 200 without content is; the other sessions of its batch are extracted', async () => {
    const box = sandbox();
    writeSession(box, 'a', 20 * HOUR);
    writeSession(box, 'b', 21 * HOUR);
    writeSession(box, 'blank', 22 * HOUR, 'Done: ZZ-BLANK build.');
    const srv = await endpoint({ blankIf: (raw) => raw.includes('ZZ-BLANK') });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'a.md'), 'utf8')).toContain('Single extract.');
      expect(readFileSync(join(storeOf(box), 'raw', 'b.md'), 'utf8')).toContain('Single extract.');
      expect(existsSync(join(storeOf(box), 'raw', 'blank.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).blank).toMatchObject({ state: 'pending', attempts: 1 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('after one answer, a second retriable failure in a row stops the pass and charges no attempt to the session it stops at', async () => {
    const box = sandbox();
    writeSession(box, 's1', 20 * HOUR);
    writeSession(box, 's2', 21 * HOUR);
    writeSession(box, 's3', 22 * HOUR);
    let calls = 0;
    const srv = await endpoint({ rejectIf: () => { calls += 1; return calls > 1 ? 500 : undefined; } });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 1 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(3);
      expect(readFileSync(join(storeOf(box), 'raw', 's1.md'), 'utf8')).toContain('Single extract.');
      const jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.s2).toMatchObject({ state: 'pending', attempts: 1 });
      expect(jobs.s3).toMatchObject({ state: 'pending' });
      expect(jobs.s3.attempts ?? 0).toBe(0);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('two sessions refused with 400 before any answer are a configuration error: the pass stops and no session is charged', async () => {
    const box = sandbox();
    writeSession(box, 'a', 20 * HOUR);
    writeSession(box, 'b', 21 * HOUR);
    const srv = await endpoint({ status: 400 });
    try {
      const env = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 1 }) };
      for (let start = 0; start < 3; start += 1) expect((await rebuild(box, [], env)).status).toBe(0);
      expect(extractRequests(srv)).toHaveLength(6);
      const jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.a).toMatchObject({ state: 'pending', attempts: 0 });
      expect(jobs.b).toMatchObject({ state: 'pending', attempts: 0 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('two sessions refused with 400 before any answer wait behind the others: the next start extracts the session that is not refused', async () => {
    const box = sandbox();
    writeSession(box, 'bad1', 20 * HOUR, 'Done: ZZ-BAD1 build.');
    writeSession(box, 'bad2', 21 * HOUR, 'Done: ZZ-BAD2 build.');
    writeSession(box, 'good', 22 * HOUR);
    const srv = await endpoint({ rejectIf: (raw) => (raw.includes('ZZ-BAD') ? 400 : undefined) });
    try {
      const env = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 1 }) };
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'good.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'))).toMatchObject({ bad1: { state: 'pending', attempts: 0 }, bad2: { state: 'pending', attempts: 0 } });
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'good.md'), 'utf8')).toContain('Single extract.');
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'))).toMatchObject({ good: { state: 'done' }, bad1: { state: 'pending', attempts: 1 }, bad2: { state: 'pending', attempts: 1 } });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a shared request that fails with a 5xx is not a failure in a row: the first session of its batch is charged alone and the next batch is extracted', async () => {
    const box = sandbox();
    writeSession(box, 's1', 20 * HOUR);
    writeSession(box, 's2', 21 * HOUR);
    writeSession(box, 's3', 22 * HOUR);
    writeSession(box, 's4', 23 * HOUR, 'Done: ZZ-FAIL build.');
    writeSession(box, 's5', 24 * HOUR);
    writeSession(box, 's6', 25 * HOUR);
    const srv = await endpoint({ rejectIf: (raw) => (raw.includes('ZZ-FAIL') ? 500 : undefined) });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 's1.md'), 'utf8')).toContain('Extract of s1.');
      for (const sid of ['s2', 's3', 's5', 's6']) expect(existsSync(join(storeOf(box), 'raw', `${sid}.md`))).toBe(true);
      expect(existsSync(join(storeOf(box), 'raw', 's4.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).s4).toMatchObject({ state: 'pending', attempts: 1 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('the pending session asked longest ago goes first: an always-failing newer session does not hold the queue for the older one', async () => {
    const box = sandbox();
    const older = writeSession(box, 'old', 22 * HOUR);
    const newer = writeSession(box, 'fresh', 20 * HOUR, 'Done: ZZ-FRESH build.');
    mkdirSync(storeOf(box), { recursive: true });
    writeFileSync(join(storeOf(box), 'jobs.json'), JSON.stringify({
      old: { mtimeMs: statSync(older).mtimeMs, state: 'pending', attempts: 1, at: 1000 },
      fresh: { mtimeMs: statSync(newer).mtimeMs, state: 'pending', attempts: 1, at: 2000 },
    }));
    const srv = await endpoint({ rejectIf: (raw) => (raw.includes('ZZ-FRESH') ? 500 : undefined) });
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 1 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'old.md'), 'utf8')).toContain('Single extract.');
      expect(existsSync(join(storeOf(box), 'raw', 'fresh.md'))).toBe(false);
      expect(JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8')).fresh).toMatchObject({ state: 'pending', attempts: 2 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session the endpoint refuses alone fails by itself; the sessions in its batch are asked alone and extracted', async () => {
    const box = sandbox();
    writeSession(box, 'p', 20 * HOUR, 'Poison text ZZ-POISON.');
    writeSession(box, 'a', 21 * HOUR);
    writeSession(box, 'b', 22 * HOUR);
    const srv = await endpoint({ rejectIf: (raw) => (raw.includes('ZZ-POISON') ? 400 : undefined) });
    try {
      const profile = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 3 });
      expect((await rebuild(box, [], { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: profile })).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'a.md'))).toBe(true);
      expect(existsSync(join(storeOf(box), 'raw', 'b.md'))).toBe(true);
      expect(existsSync(join(storeOf(box), 'raw', 'p.md'))).toBe(false);
      const jobs = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'));
      expect(jobs.a.state).toBe('done');
      expect(jobs.b.state).toBe('done');
      expect(jobs.p).toMatchObject({ state: 'pending', attempts: 1 });
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a summary written before the directory of a session got the switch is rebuilt without that session, with no new extract', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    writeSession(box, 'old-a', 20 * HOUR, 'Done: the plain build.');
    writeSession(box, 'old-b', 21 * HOUR, 'Done: the sealed build.', realpathSync(sealed));
    const srv = await endpoint();
    try {
      const env = remoteEnv(box, srv);
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'MEMORY.md'), 'utf8')).toContain('old-b');
      sealDir(sealed);
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      const sent = srv.hits.slice(before);
      expect(sent.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      expect(sent.some((hit) => hit.raw.includes('old-b'))).toBe(false);
      const index = readFileSync(join(storeOf(box), 'MEMORY.md'), 'utf8');
      expect(index).toContain('old-a');
      expect(index).not.toContain('old-b');
      expect(readFileSync(join(storeOf(box), 'memory_summary.md'), 'utf8')).toContain('Summary of the sessions.');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('with no extract left to send nothing goes out, and the summary, the index and the extracts stay on disk', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    writeSession(box, 'only-b', 20 * HOUR, 'Done: the sealed build.', realpathSync(sealed));
    const srv = await endpoint();
    try {
      const env = remoteEnv(box, srv);
      expect((await rebuild(box, [], env)).status).toBe(0);
      sealDir(sealed);
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(srv.hits.slice(before)).toHaveLength(0);
      expect(existsSync(join(storeOf(box), 'raw', 'only-b.md'))).toBe(true);
      expect(readFileSync(join(storeOf(box), 'memory_summary.md'), 'utf8')).toContain('Summary of the sessions.');
      expect(readFileSync(join(storeOf(box), 'MEMORY.md'), 'utf8')).toContain('only-b');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a local endpoint keeps the sessions of a directory with the security switch', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeSession(box, 'loc-sealed', 20 * HOUR, 'Done: local sealed build.', realpathSync(sealed));
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], localEnv(box, srv))).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'loc-sealed.md'), 'utf8')).toContain('Single extract.');
      expect(srv.hits.length).toBeGreaterThan(0);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a local endpoint still gets its requests under the global security switch', async () => {
    const box = sandbox();
    writeSession(box, 'loc-a', 20 * HOUR, 'Done: local build.');
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], localEnv(box, srv, { OMC_SECURITY: 'strict' }))).status).toBe(0);
      expect(readFileSync(join(storeOf(box), 'raw', 'loc-a.md'), 'utf8')).toContain('Single extract.');
      expect(readFileSync(join(storeOf(box), 'memory_summary.md'), 'utf8')).toContain('Summary of the sessions.');
      expect(srv.hits.length).toBeGreaterThan(0);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session whose directory is gone is not sent to a remote endpoint, and its extract leaves the summary', async () => {
    const box = sandbox();
    const wt = join(box.project, 'wt');
    mkdirSync(wt, { recursive: true });
    writeSession(box, 'wt-old', 20 * HOUR, 'Done: the worktree build.', realpathSync(wt));
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], localEnv(box, srv))).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'wt-old.md'))).toBe(true);
      rmSync(wt, { recursive: true, force: true });
      writeSession(box, 'fresh', 20 * HOUR, 'Done: the fresh build.');
      const before = srv.hits.length;
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      const sent = srv.hits.slice(before);
      expect(sent.some((hit) => hit.raw.includes('wt-old'))).toBe(false);
      expect(sent.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      expect(readFileSync(join(storeOf(box), 'MEMORY.md'), 'utf8')).not.toContain('wt-old');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session in a directory with the security switch is not sent to a remote endpoint while it is in the idle window, and the other sessions are extracted', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeSession(box, 'wnd-sealed', 21 * HOUR, 'Done: SEALED-MARK build.', realpathSync(sealed));
    writeSession(box, 'fresh', 20 * HOUR);
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'fresh.md'))).toBe(true);
      expect(existsSync(join(storeOf(box), 'raw', 'wnd-sealed.md'))).toBe(false);
      expect(srv.hits.some((hit) => hit.raw.includes('SEALED-MARK'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session whose transcript names no cwd is not sent to a remote endpoint', async () => {
    const box = sandbox();
    writeSession(box, 'nameless', 20 * HOUR, 'Done: the nameless build.', null);
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      expect(srv.hits).toHaveLength(0);
      expect(existsSync(join(storeOf(box), 'raw', 'nameless.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a remote endpoint gets no extract whose transcript is gone and whose registry entry names no cwd', async () => {
    const box = sandbox();
    writeSession(box, 'gone-old', 20 * HOUR);
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'gone-old.md'))).toBe(true);
      const jobsFile = join(storeOf(box), 'jobs.json');
      const jobs = JSON.parse(readFileSync(jobsFile, 'utf8'));
      delete jobs['gone-old'].cwd;
      writeFileSync(jobsFile, JSON.stringify(jobs));
      rmSync(join(transcriptDir(box), 'gone-old.jsonl'));
      rmSync(join(storeOf(box), 'memory_summary.md'));
      const before = srv.hits.length;
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      expect(srv.hits.slice(before)).toHaveLength(0);
      expect(existsSync(join(storeOf(box), 'memory_summary.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('gaps lists one line per session in the phase 1 window that has no extract', async () => {
    const box = sandbox();
    writeSession(box, 'gap-a', 20 * HOUR);
    writeSession(box, 'gap-b', 26 * HOUR);
    writeSession(box, 'fresh', 1 * HOUR);
    writeSession(box, 'extracted', 20 * HOUR);
    writeSession(box, 'skipped-one', 20 * HOUR);
    writeSession(box, 'too-old', 31 * 24 * HOUR);
    writeSession(box, 'excluded-one', 20 * HOUR);
    mkdirSync(join(storeOf(box), 'raw'), { recursive: true });
    writeFileSync(join(storeOf(box), 'raw', 'extracted.md'), 'an extract\n');
    writeFileSync(join(storeOf(box), 'jobs.json'), JSON.stringify({ 'skipped-one': { mtimeMs: 1, state: 'skipped', at: 1 } }));
    const result = await runAsync(box, ['gaps', '--project', box.project, '--exclude-session', 'excluded-one']);
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n').sort()).toEqual(['gap-a', 'gap-b']);
  }, 120000);

  it('without OMC_BACKGROUND_BACKEND the claude child is used and the endpoint gets no request', async () => {
    const box = sandbox();
    writeSession(box, 'claude-only', 20 * HOUR);
    const srv = await endpoint();
    try {
      const file = profilesFile(box, { baseUrl: `http://localhost:${srv.port}/v1`, model: 'm1', keySlots: [1], batchSize: 2 });
      expect((await rebuild(box, [], { OMC_ENDPOINT_PROFILES_FILE: file })).status).toBe(0);
      expect(srv.hits).toHaveLength(0);
      const calls = readFileSync(box.log, 'utf8').trim().split('\n');
      expect(calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      await srv.close();
    }
  }, 120000);
});

describe('auto memory with the endpoint backend: every directory of a session, the summary limit and the gaps', () => {
  // Memory under OMC_MEMORY=1: the store and the events database are in the project's .omc folder.
  const MEMORY = { OMC_MEMORY: '1' };
  const memoryStoreOf = (box) => {
    const hash = createHash('sha256').update(realpathSync(box.project)).digest('hex').slice(0, 16);
    return join(box.project, '.omc', 'auto-memory', `${basename(box.project)}-${hash}`);
  };
  // An observer batch in the events database of the memory location, written as the observer writes it.
  const seedObserver = (box, sid, text) => {
    const db = openEvents(join(box.project, '.omc'));
    try {
      expect(insertSummary(db, sid, Date.now() - HOUR, { investigated: text, learned: '', completed: '', notes: '' }, box.project)).not.toBeNull();
    } finally {
      closeEvents(db);
    }
  };

  // A session that ran in `cwd` and then, after a `cd`, in `moved`: the records after the change name `moved`.
  function writeMovedSession(box, sid, idleMs, text, cwd, moved) {
    const dir = transcriptDir(box);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sid}.jsonl`);
    const stamp = new Date().toISOString();
    writeFileSync(file, [
      JSON.stringify({ type: 'user', timestamp: stamp, cwd, message: { role: 'user', content: 'Fix the build.' } }),
      JSON.stringify({ type: 'assistant', timestamp: stamp, cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the build uses tabs.' }] } }),
      JSON.stringify({ type: 'user', timestamp: stamp, cwd: moved, message: { role: 'user', content: 'Now the other checkout.' } }),
      JSON.stringify({ type: 'assistant', timestamp: stamp, cwd: moved, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    ].join('\n') + '\n');
    const at = new Date(Date.now() - idleMs);
    utimesSync(file, at, at);
    return file;
  }

  it('an observer session that moved into a directory with the security switch is not sent to a remote endpoint, though its transcript is not read for extraction', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeMovedSession(box, 'obs-moved', 20 * HOUR, 'Done: MOVED-OBS build.', realpathSync(box.project), realpathSync(sealed));
    seedObserver(box, 'obs-moved', 'OBSERVER-SEALED-TEXT');
    writeSession(box, 'plain', 21 * HOUR, 'Done: plain build.');
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv, MEMORY))).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes('OBSERVER-SEALED-TEXT'))).toBe(false);
      expect(srv.hits.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      const index = readFileSync(join(memoryStoreOf(box), 'MEMORY.md'), 'utf8');
      expect(index).toContain('- plain:');
      expect(index).not.toContain('obs-moved');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('with no summary input left, the summary of an observer session stays, as nothing of it was deleted', async () => {
    const box = sandbox();
    const sub = join(box.project, 'sub');
    mkdirSync(sub, { recursive: true });
    writeMovedSession(box, 'obs-sub', 20 * HOUR, 'Done: SUB-OBS build.', realpathSync(box.project), realpathSync(sub));
    seedObserver(box, 'obs-sub', 'OBSERVER-SUB-TEXT');
    const srv = await endpoint();
    try {
      const env = remoteEnv(box, srv, MEMORY);
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(readFileSync(join(memoryStoreOf(box), 'MEMORY.md'), 'utf8')).toContain('- obs-sub:');
      sealDir(sub);
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(srv.hits.slice(before)).toHaveLength(0);
      expect(readFileSync(join(memoryStoreOf(box), 'memory_summary.md'), 'utf8')).toContain('Summary of the sessions.');
      expect(readFileSync(join(memoryStoreOf(box), 'MEMORY.md'), 'utf8')).toContain('- obs-sub:');
    } finally {
      await srv.close();
    }
  }, 120000);

  // Grows an observer's transcript past the size limit; truncate changes the mtime, so the idle time is set again.
  const overLimit = (box, sid) => {
    const file = join(transcriptDir(box), `${sid}.jsonl`);
    truncateSync(file, 64 * 1024 * 1024 + 1);
    const at = new Date(Date.now() - 20 * HOUR);
    utimesSync(file, at, at);
    return file;
  };

  it('an observer session over the size limit stays out of a remote summary once its transcript is deleted', async () => {
    const box = sandbox();
    writeSession(box, 'obs-big', 20 * HOUR, 'Done: OBS-BIG build.');
    seedObserver(box, 'obs-big', 'OBSERVER-BIG-TEXT');
    writeSession(box, 'plain', 21 * HOUR, 'Done: plain build.');
    const big = overLimit(box, 'obs-big');
    const srv = await endpoint();
    try {
      const env = remoteEnv(box, srv, MEMORY);
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes('OBSERVER-BIG-TEXT'))).toBe(false);
      rmSync(big);
      writeSession(box, 'next', 13 * HOUR, 'Done: next build.');
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(srv.hits.slice(before).some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      expect(srv.hits.some((hit) => hit.raw.includes('OBSERVER-BIG-TEXT'))).toBe(false);
      expect(readFileSync(join(memoryStoreOf(box), 'MEMORY.md'), 'utf8')).not.toContain('obs-big');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('an observer session over the size limit, run by the default backend first, stays out of a remote summary once its transcript is deleted', async () => {
    const box = sandbox();
    writeSession(box, 'obs-big', 20 * HOUR, 'Done: OBS-BIG build.');
    seedObserver(box, 'obs-big', 'OBSERVER-BIG-TEXT');
    writeSession(box, 'plain', 21 * HOUR, 'Done: plain build.');
    const big = overLimit(box, 'obs-big');
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], MEMORY)).status).toBe(0);
      expect(srv.hits).toHaveLength(0);
      rmSync(big);
      writeSession(box, 'next', 13 * HOUR, 'Done: next build.');
      expect((await rebuild(box, [], remoteEnv(box, srv, MEMORY))).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      expect(srv.hits.some((hit) => hit.raw.includes('OBSERVER-BIG-TEXT'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('an observer session that moved into a directory with the security switch, run by the default backend first, stays out of a remote summary once its transcript is deleted', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    const file = writeMovedSession(box, 'obs-moved-gone', 20 * HOUR, 'Done: OBS-MOVED-GONE build.', realpathSync(box.project), realpathSync(sealed));
    seedObserver(box, 'obs-moved-gone', 'OBSERVER-MOVED-GONE-TEXT');
    writeSession(box, 'plain', 21 * HOUR, 'Done: plain build.');
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], MEMORY)).status).toBe(0);
      expect(srv.hits).toHaveLength(0);
      rmSync(file);
      writeSession(box, 'next', 13 * HOUR, 'Done: next build.');
      expect((await rebuild(box, [], remoteEnv(box, srv, MEMORY))).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(true);
      expect(srv.hits.some((hit) => hit.raw.includes('OBSERVER-MOVED-GONE-TEXT'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a session that moved into a directory with the security switch is not sent to a remote endpoint, though its first directory is open', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeMovedSession(box, 'moved', 20 * HOUR, 'Done: MOVED-MARK build.', realpathSync(box.project), realpathSync(sealed));
    writeSession(box, 'plain', 21 * HOUR, 'Done: plain build.');
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes('MOVED-MARK'))).toBe(false);
      expect(existsSync(join(storeOf(box), 'raw', 'moved.md'))).toBe(false);
      expect(existsSync(join(storeOf(box), 'raw', 'plain.md'))).toBe(true);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a local endpoint still reads a session that moved into a directory with the security switch', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeMovedSession(box, 'moved-loc', 20 * HOUR, 'Done: MOVED-MARK local build.', realpathSync(box.project), realpathSync(sealed));
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], localEnv(box, srv))).status).toBe(0);
      expect(srv.hits.some((hit) => hit.raw.includes('MOVED-MARK'))).toBe(true);
      expect(readFileSync(join(storeOf(box), 'raw', 'moved-loc.md'), 'utf8')).toContain('Single extract.');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('an extract of a session that moved into a directory with the security switch later is not summarized for a remote endpoint', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    writeMovedSession(box, 'moved-old', 20 * HOUR, 'Done: moved build.', realpathSync(box.project), realpathSync(sealed));
    const srv = await endpoint();
    try {
      const env = remoteEnv(box, srv);
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'moved-old.md'))).toBe(true);
      sealDir(sealed);
      rmSync(join(storeOf(box), 'memory_summary.md'));
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      const sent = srv.hits.slice(before);
      expect(sent.some((hit) => hit.raw.includes(SUMMARY_LINE))).toBe(false);
      expect(sent.some((hit) => hit.raw.includes('moved-old'))).toBe(false);
      expect(existsSync(join(storeOf(box), 'memory_summary.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('the summary reads the newest permitted extracts: extracts of blocked sessions do not take their places in the limit of 40', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    const store = storeOf(box);
    mkdirSync(join(store, 'raw'), { recursive: true });
    const jobs = {};
    const now = Date.now();
    for (let index = 0; index < 40; index += 1) {
      const sid = `blocked-${String(index).padStart(2, '0')}`;
      const file = join(store, 'raw', `${sid}.md`);
      writeFileSync(file, `Extract of ${sid}.\n`);
      const at = new Date(now - (index + 1) * 60 * 1000);
      utimesSync(file, at, at);
      jobs[sid] = { mtimeMs: 1, state: 'done', at: 1, cwd: realpathSync(sealed) };
    }
    const older = join(store, 'raw', 'older-ok.md');
    writeFileSync(older, 'Extract of older-ok.\n');
    const old = new Date(now - 5 * 24 * HOUR);
    utimesSync(older, old, old);
    jobs['older-ok'] = { mtimeMs: 1, state: 'done', at: 1, cwd: realpathSync(box.project) };
    writeFileSync(join(store, 'jobs.json'), JSON.stringify(jobs));
    const srv = await endpoint();
    try {
      expect((await rebuild(box, [], remoteEnv(box, srv))).status).toBe(0);
      const summary = srv.hits.find((hit) => hit.raw.includes(SUMMARY_LINE));
      expect(summary).toBeDefined();
      const prompt = JSON.parse(summary.raw).messages.find((message) => message.role === 'user').content;
      expect(prompt).toContain('<extract name="older-ok">');
      expect(prompt).not.toContain('blocked-');
    } finally {
      await srv.close();
    }
  }, 120000);

  it('gaps lists only the sessions the next rebuild reads: none in a directory with the security switch for a remote endpoint', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    sealDir(sealed);
    writeSession(box, 'gap-sealed', 21 * HOUR, 'Done: gap sealed.', realpathSync(sealed));
    writeSession(box, 'gap-plain', 20 * HOUR);
    const srv = await endpoint();
    try {
      const remote = await runAsync(box, ['gaps', '--project', box.project], remoteEnv(box, srv));
      expect(remote.status).toBe(0);
      expect(remote.stdout.trim().split('\n')).toEqual(['gap-plain']);
      const local = await runAsync(box, ['gaps', '--project', box.project], localEnv(box, srv));
      expect(local.stdout.trim().split('\n').sort()).toEqual(['gap-plain', 'gap-sealed']);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('gaps does not list a session over the transcript size limit for a remote endpoint, as the rebuild does not read it', async () => {
    const box = sandbox();
    const big = writeSession(box, 'gap-big', 21 * HOUR, 'Done: gap big.');
    // Sparse growth past the limit; truncate changes the mtime, so the idle time is set again.
    truncateSync(big, 64 * 1024 * 1024 + 1);
    const at = new Date(Date.now() - 21 * HOUR);
    utimesSync(big, at, at);
    writeSession(box, 'gap-small', 20 * HOUR);
    const srv = await endpoint();
    try {
      const remote = await runAsync(box, ['gaps', '--project', box.project], remoteEnv(box, srv));
      expect(remote.status).toBe(0);
      expect(remote.stdout.trim().split('\n')).toEqual(['gap-small']);
    } finally {
      await srv.close();
    }
  }, 120000);

  it('a failed call after a session moved into a directory, then that directory gets the switch: the summary leaves the session out', async () => {
    const box = sandbox();
    const sealed = join(box.project, 'sealed');
    mkdirSync(sealed, { recursive: true });
    const state = { fail: false };
    writeMovedSession(box, 'moved-fail', 20 * HOUR, 'Done: MOVED-FAIL build.', realpathSync(box.project), realpathSync(sealed));
    writeSession(box, 'plain-ok', 21 * HOUR, 'Done: plain build.');
    // A 5xx holds no key, so the next rebuild sends at once; a 429 would hold the only key for its Retry-After.
    const srv = await endpoint({ rejectIf: (raw) => (state.fail && raw.includes('MOVED-FAIL') ? 500 : undefined) });
    try {
      const env = remoteEnv(box, srv);
      // Both sessions are extracted while the moved-to directory is open; the registry keeps the directories the session ran in.
      expect((await rebuild(box, [], env)).status).toBe(0);
      expect(existsSync(join(storeOf(box), 'raw', 'moved-fail.md'))).toBe(true);
      // The transcript changes and the next call fails: the record of the session is replaced by a pending one.
      writeMovedSession(box, 'moved-fail', 19 * HOUR, 'Done: MOVED-FAIL build.', realpathSync(box.project), realpathSync(sealed));
      state.fail = true;
      expect((await rebuild(box, [], env)).status).toBe(0);
      const pending = JSON.parse(readFileSync(join(storeOf(box), 'jobs.json'), 'utf8'))['moved-fail'];
      expect(pending).toMatchObject({ state: 'pending' });
      expect(pending.cwds).toHaveLength(2);
      // The moved-to directory gets the security switch. The summary is rebuilt and must not read the extract of the session.
      sealDir(sealed);
      state.fail = false;
      rmSync(join(storeOf(box), 'memory_summary.md'));
      const before = srv.hits.length;
      expect((await rebuild(box, [], env)).status).toBe(0);
      const summary = srv.hits.slice(before).find((hit) => hit.raw.includes(SUMMARY_LINE));
      expect(summary).toBeDefined();
      expect(summary.raw).toContain('plain-ok');
      expect(summary.raw).not.toContain('moved-fail');
    } finally {
      await srv.close();
    }
  }, 120000);
});
