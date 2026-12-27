// Autonomous memory pipeline with the endpoint backend (OMC_BACKGROUND_BACKEND=endpoint): batching by the profile batchSize,
// masking, refusal of a remote profile, retriable failures, the gaps listing and the default claude backend.
// The endpoint is a loopback HTTP server in this process; the pipeline runs as a child process (async, so the server answers).
import { execFile } from 'node:child_process';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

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

const boxes = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'auto-memory-endpoint-'));
  boxes.push(root);
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  return { root, home: join(root, 'home'), cfg: join(root, 'claude'), project, bin, log: join(root, 'claude-calls.jsonl') };
}

function transcriptDir(box) {
  return join(box.cfg, 'projects', realpathSync(box.project).replace(/[^A-Za-z0-9]/g, '-'));
}

function writeSession(box, sid, idleMs, text = 'Done: the build uses tabs.') {
  const dir = transcriptDir(box);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sid}.jsonl`);
  const stamp = new Date().toISOString();
  writeFileSync(file, [
    JSON.stringify({ type: 'user', timestamp: stamp, message: { role: 'user', content: 'Fix the build.' } }),
    JSON.stringify({ type: 'assistant', timestamp: stamp, message: { role: 'assistant', content: [{ type: 'text', text }] } }),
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
    CLAUDE_CONFIG_DIR: box.cfg,
    OMC_AUTO_MEMORY: '1',
    OMC_CLAUDE_CHILD_BIN: box.bin,
    FAKE_LOG: box.log,
    OMC_BACKGROUND_BACKEND: '',
    OMC_ENDPOINT_PROFILES_FILE: '',
    OMC_ENDPOINT_KEY_1: 'k1-secret',
    CLAUDE_PLUGIN_ROOT: '',
    OMC_STATE_DIR: '',
    ...extraEnv,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [PIPELINE, ...args], { cwd: box.project, env, encoding: 'utf8', timeout: 120000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

const rebuild = (box, extra = [], env = {}) => runAsync(box, ['--rebuild', '--project', box.project, ...extra], env);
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
