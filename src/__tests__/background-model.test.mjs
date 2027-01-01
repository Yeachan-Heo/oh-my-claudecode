/* global Response */
// Shared background model call (scripts/lib/background-model.mjs): the claude child by default, the endpoint profile with
// OMC_BACKGROUND_BACKEND=endpoint. The endpoint is a loopback HTTP server; the claude binary is a fake on OMC_CLAUDE_CHILD_BIN.
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { backgroundBatchSize, backgroundRefusal, completeInBackground, recordFirstUse } from '../../scripts/lib/background-model.mjs';
import { createMemoryEgress } from '../../scripts/lib/memory-egress.mjs';

const boxes = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

const FAKE_CLAUDE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'claude says hi', total_cost_usd: 0.01 }) + '\\n');
`;

function box() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'background-model-')));
  boxes.push(root);
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  const b = { root, bin, log: join(root, 'claude-calls.jsonl'), hold: join(root, 'state', 'endpoint-hold.json'), project: join(root, 'project'), worktree: join(root, 'worktree'), xdg: join(root, 'xdg'), appdata: join(root, 'appdata') };
  b.egress = egressOf(b);
  return b;
}

// The egress object of a box: the project directory is its working directory, `extraDirs` are the other directories the switch may stand
// in. The user configuration is read from the box's own config directory: APPDATA on Windows, XDG_CONFIG_HOME elsewhere.
function egressOf(b, { cwd = b.project, extraDirs = [], env = { XDG_CONFIG_HOME: b.xdg, APPDATA: b.appdata } } = {}) {
  return createMemoryEgress({ cwd, gitTop: null, anchor: cwd, root: cwd, memoryRoot: null, locationUnknown: false, extraDirs, env });
}

// Turns the switch on in a directory's project config (.claude/omc.jsonc).
function disableIn(dir) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
}

// Turns the switch on in the user configuration of the box, in the directory externalLlmDisabled reads on this platform.
function disableUser(b) {
  const configDir = join(process.platform === 'win32' ? b.appdata : b.xdg, 'claude-omc');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.jsonc'), '{"security":{"disableExternalLLM":true}}');
}

function server() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      hits.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'endpoint says hi' } }] }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, hits, close: () => new Promise((done) => srv.close(done)) })));
}

// A loopback endpoint that answers every request with a redirect to `target`, and records the requests.
function redirecting(target) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(302, { location: target });
    res.end();
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, hits, close: () => new Promise((done) => srv.close(done)) })));
}

function profilesFile(root, profile) {
  const file = join(root, 'endpoints.jsonc');
  writeFileSync(file, JSON.stringify({ primary: 'main', profiles: { main: profile } }));
  return file;
}

const env = (b, extra = {}) => ({ ...process.env, OMC_BACKGROUND_BACKEND: '', OMC_CLAUDE_CHILD_BIN: b.bin, FAKE_LOG: b.log, OMC_ENDPOINT_KEY_1: 'k1-secret', ...extra });
const messages = (secret = 'plain') => [{ role: 'system', content: 'Summarize.' }, { role: 'user', content: `transcript: ${secret}` }];

describe('background model: backend choice', () => {
  it('without OMC_BACKGROUND_BACKEND the claude child is called once and the endpoint gets no request', async () => {
    const b = box();
    const srv = await server();
    try {
      const file = profilesFile(b.root, { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] });
      const answer = await completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, model: 'haiku', maxTurns: 1 });
      expect(answer).toMatchObject({ text: 'claude says hi' });
      expect(readFileSync(b.log, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(srv.hits).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('an unknown backend is a refusal that carries its message, not a throw', () => {
    const b = box();
    expect(backgroundRefusal(env(b, { OMC_BACKGROUND_BACKEND: 'carrier-pigeon' }))).toMatch(/OMC_BACKGROUND_BACKEND must be claude or endpoint/);
  });

  it('an unknown backend is fatal', async () => {
    const b = box();
    await expect(completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'carrier-pigeon' }), holdFile: b.hold, egress: b.egress })).rejects.toMatchObject({ kind: 'fatal' });
  });
});

describe('background model: refusal and first use', () => {
  it('refuses a primary profile without keySlots when two endpoint keys are set, the same ambiguity complete() would fail on', () => {
    const b = box();
    const file = join(b.root, 'endpoints.jsonc');
    writeFileSync(file, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'http://localhost:9/v1', model: 'm1' } } }));
    const base = { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file };
    expect(backgroundRefusal({ ...base, OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_2: 'k2' }, b.egress)).toEqual(expect.any(String));
    expect(backgroundRefusal({ ...base, OMC_ENDPOINT_KEY_1: 'k1' }, b.egress)).toBeUndefined();
  });

  it('records the first use of a remote profile once in the state directory; a local profile is not recorded', () => {
    const stateDir = join(box().root, 'state');
    const remote = { name: 'fast', baseUrl: 'https://api.example.com/v1' };
    expect(recordFirstUse(stateDir, remote, 'session memory')).toBe(true);
    expect(recordFirstUse(stateDir, remote, 'session memory')).toBe(false);
    const seen = JSON.parse(readFileSync(join(stateDir, 'endpoint-first-use.json'), 'utf8'));
    expect(seen.fast).toMatchObject({ baseUrl: 'https://api.example.com/v1', purpose: 'session memory' });
    expect(recordFirstUse(stateDir, { name: 'local', baseUrl: 'http://localhost:9/v1' }, 'session memory')).toBe(false);
    expect(seen.local).toBeUndefined();
  });
});

describe('background model: endpoint backend', () => {
  it('the first call to a remote endpoint profile records its first use before the call', async () => {
    const b = box();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content: 'remote says hi' } }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      const file = profilesFile(b.root, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
      const answer = await completeInBackground({ purpose: 'observer', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress });
      expect(answer.text).toBe('remote says hi');
      const seen = JSON.parse(readFileSync(join(b.root, 'state', 'endpoint-first-use.json'), 'utf8'));
      expect(seen.main).toMatchObject({ baseUrl: 'https://api.example.test/v1', purpose: 'observer' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the observer purpose reaches the endpoint once and the masked transcript is what is sent', async () => {
    const b = box();
    const srv = await server();
    try {
      const file = profilesFile(b.root, { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] });
      const answer = await completeInBackground({ purpose: 'observer', messages: messages('key sk-ant-abc123def456'), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress });
      expect(answer.text).toBe('endpoint says hi');
      expect(srv.hits).toHaveLength(1);
      expect(srv.hits[0]).not.toContain('abc123def456');
      expect(existsSync(b.log)).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('a remote profile without remoteOk is refused before any request leaves', async () => {
    const b = box();
    const srv = await server();
    try {
      const file = profilesFile(b.root, { baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1] });
      await expect(completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress })).rejects.toMatchObject({ kind: 'refused' });
      expect(srv.hits).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('under security.disableExternalLLM a remote fallback is left out: the local primary answers and no remote request or record is made', async () => {
    const b = box();
    const srv = await server();
    const realFetch = globalThis.fetch;
    const remoteCalls = [];
    vi.stubGlobal('fetch', async (url, init) => {
      if (String(url).startsWith('https://')) {
        remoteCalls.push(String(url));
        return new Response('{}', { status: 500 });
      }
      return realFetch(url, init);
    });
    try {
      const file = join(b.root, 'endpoints.jsonc');
      writeFileSync(file, JSON.stringify({
        primary: 'main',
        fallback: 'remote',
        profiles: {
          main: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] },
          remote: { baseUrl: 'https://example.test/v1', model: 'm2', keySlots: [2], remoteOk: true },
        },
      }));
      const answer = await completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file, OMC_SECURITY: 'strict' }), holdFile: b.hold, egress: egressOf(b, { env: { XDG_CONFIG_HOME: b.xdg, OMC_SECURITY: 'strict' } }) });
      expect(answer.text).toBe('endpoint says hi');
      expect(remoteCalls).toHaveLength(0);
      expect(existsSync(join(b.root, 'state', 'endpoint-first-use.json'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      await srv.close();
    }
  });

  it('the first call records every remote profile of the pool in the state directory, a fallback that is not reached included', async () => {
    const b = box();
    const srv = await server();
    try {
      const file = join(b.root, 'endpoints.jsonc');
      writeFileSync(file, JSON.stringify({
        primary: 'main',
        fallback: 'remote',
        profiles: {
          main: { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] },
          remote: { baseUrl: 'https://example.test/v1', model: 'm2', keySlots: [2], remoteOk: true },
        },
      }));
      await completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress });
      const first = JSON.parse(readFileSync(join(b.root, 'state', 'endpoint-first-use.json'), 'utf8'));
      expect(first.remote).toMatchObject({ baseUrl: 'https://example.test/v1', purpose: 'test' });
      expect(first.main).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('the endpoint backend without an egress object is refused before any request, whatever the profile is', async () => {
    const b = box();
    const srv = await server();
    try {
      const file = profilesFile(b.root, { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] });
      const endpoint = env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file });
      expect(backgroundRefusal(endpoint)).toContain('egress is required');
      await expect(completeInBackground({ purpose: 'test', messages: messages(), env: endpoint, holdFile: b.hold })).rejects.toMatchObject({ kind: 'fatal' });
      expect(srv.hits).toHaveLength(0);
    } finally {
      await srv.close();
    }
  });

  it('a switch written between two requests stops the second, and the remote profile is asked once', async () => {
    const b = box();
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'remote says hi' } }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchStub);
    try {
      const file = profilesFile(b.root, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
      const endpoint = env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file });
      expect((await completeInBackground({ purpose: 'test', messages: messages(), env: endpoint, holdFile: b.hold, egress: b.egress })).text).toBe('remote says hi');
      disableUser(b);
      await expect(completeInBackground({ purpose: 'test', messages: messages(), env: endpoint, holdFile: b.hold, egress: b.egress })).rejects.toMatchObject({ kind: 'refused' });
      expect(fetchStub).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a switch in another checkout of the project stops the send, though the working directory holds none', async () => {
    const b = box();
    disableIn(b.worktree);
    const fetchStub = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetchStub);
    try {
      const file = profilesFile(b.root, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
      const endpoint = env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file });
      const egress = egressOf(b, { extraDirs: [b.worktree] });
      expect(backgroundRefusal(endpoint, egress)).toContain('security.disableExternalLLM');
      await expect(completeInBackground({ purpose: 'test', messages: messages(), env: endpoint, holdFile: b.hold, egress })).rejects.toMatchObject({ kind: 'refused' });
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('under the switch a local address is sent with redirect refused, and a redirect to a remote address is not followed', async () => {
    const b = box();
    disableUser(b);
    const redirects = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      redirects.push(init.redirect);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'local says hi' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    try {
      const file = profilesFile(b.root, { baseUrl: 'http://localhost:9/v1', model: 'm', keySlots: [1] });
      const answer = await completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress });
      expect(answer.text).toBe('local says hi');
      expect(redirects).toEqual(['error']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('under the switch a real loopback server that redirects to another loopback address gets no follow-up request', async () => {
    const b = box();
    disableUser(b);
    const target = await server();
    const srv = await redirecting(`http://127.0.0.1:${target.port}/v1/chat/completions`);
    try {
      const file = profilesFile(b.root, { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] });
      const error = await completeInBackground({ purpose: 'test', messages: messages(), env: env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), holdFile: b.hold, egress: b.egress }).catch((caught) => caught);
      expect(error).toMatchObject({ kind: 'retriable' });
      expect(srv.hits).toHaveLength(1);
      expect(target.hits).toHaveLength(0);
    } finally {
      await srv.close();
      await target.close();
    }
  });

  it('the batch size of the endpoint backend is the primary profile batchSize; the claude backend has 1', () => {
    const b = box();
    const file = profilesFile(b.root, { baseUrl: 'http://127.0.0.1:9/v1', model: 'm', batchSize: 4 });
    expect(backgroundBatchSize(env(b, { OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: file }), b.egress)).toBe(4);
    expect(backgroundBatchSize(env(b, { OMC_ENDPOINT_PROFILES_FILE: file }))).toBe(1);
  });
});
