// Kiro as the reference of a mixture-of-agents preset. The reference profile is a Kiro profile: the proxy must send the Kiro
// service headers and read the binary event stream of the answer, so the aggregator gets the reference text. Both upstreams
// are local fakes on 127.0.0.1; no account and no live endpoint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import process from 'node:process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error the test helper is a plain .mjs module without a declaration file
import { fakeKeyFile, makeTmp, writeProfile } from './provider/_helpers.mjs';

const require = createRequire(import.meta.url);
const SCRIPT = fileURLToPath(new URL('../../scripts/provider/provider-proxy.mjs', import.meta.url));
const kiro = require('../../scripts/provider/lib/kiro-wire.cjs');
const KIRO_TARGET = 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse';
const KIRO_KEY = 'ksk_test_kiro_reference_key';
const KIRO_TEXT = 'answer from the kiro reference';
const KIRO_MODEL = { id: 'auto', wireApi: 'kiro' };

interface Upstream {
  url: string;
  close: () => Promise<void>;
}

interface KiroSeen {
  target: string | undefined;
  auth: string | undefined;
}

interface ChatSeen {
  model: string | undefined;
  body: string;
}

// One AWS event stream frame with string headers, as the Kiro runtime sends it.
function frame(headers: Record<string, string>, payload: Buffer = Buffer.alloc(0)): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const valueBytes = Buffer.from(value, 'utf8');
    const head = Buffer.alloc(1 + nameBytes.length + 1 + 2);
    head.writeUInt8(nameBytes.length, 0);
    nameBytes.copy(head, 1);
    head.writeUInt8(7, 1 + nameBytes.length);
    head.writeUInt16BE(valueBytes.length, 2 + nameBytes.length);
    parts.push(head, valueBytes);
  }
  const headerBlock = Buffer.concat(parts);
  const total = 12 + headerBlock.length + payload.length + 4;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(headerBlock.length, 4);
  out.writeUInt32BE(kiro.crc32(out.subarray(0, 8)), 8);
  headerBlock.copy(out, 12);
  payload.copy(out, 12 + headerBlock.length);
  out.writeUInt32BE(kiro.crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}

const eventFrame = (type: string, body: unknown): Buffer => frame({ ':message-type': 'event', ':event-type': type }, Buffer.from(JSON.stringify(body)));

// The binary answer of a Kiro call that says KIRO_TEXT.
const KIRO_ANSWER = Buffer.concat([
  eventFrame('assistantResponseEvent', { content: KIRO_TEXT.slice(0, 10) }),
  eventFrame('assistantResponseEvent', { content: KIRO_TEXT.slice(10) }),
  eventFrame('metadataEvent', { tokenUsage: { uncachedInputTokens: 5, outputTokens: 2 } }),
]);

function listen(server: http.Server): Promise<Upstream> {
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      done({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((closed) => {
          server.closeAllConnections();
          server.close(() => closed());
        }),
      });
    });
  });
}

// Fake Kiro runtime: records the operation and the credential of each call, and answers the binary event stream.
async function fakeKiro(seen: KiroSeen[]): Promise<Upstream> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ target: req.headers['x-amz-target'] as string | undefined, auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      res.end(KIRO_ANSWER);
    });
  });
  return listen(server);
}

// Fake chat provider for the aggregator: records every request and answers with its model name.
async function fakeChat(seen: ChatSeen[]): Promise<Upstream> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const model = (JSON.parse(body) as { model?: string }).model;
      seen.push({ model, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: `answer from ${model}` }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  return listen(server);
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; err: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk;
    });
    child.on('exit', (code) => done({ code, err }));
  });
}

describe.skipIf(process.platform === 'win32')('provider proxy: Kiro as a mixture-of-agents reference', () => {
  let tmp: ReturnType<typeof makeTmp>;
  let chat: Upstream;
  let kiroUpstream: Upstream;
  const kiroSeen: KiroSeen[] = [];
  const chatSeen: ChatSeen[] = [];
  let stateDir: string;
  let proxyEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    tmp = makeTmp('provider-moa-kiro-');
    chat = await fakeChat(chatSeen);
    kiroUpstream = await fakeKiro(kiroSeen);
    // The main profile answers the aggregator; the reference profile "kiroref" is a Kiro runtime with its own key.
    const { file, env } = writeProfile(tmp.dir, {
      baseUrl: chat.url,
      moa: { presets: { kiro: { reference_models: [{ model: 'auto', profile: 'kiroref' }], aggregator: { model: 'agg' } } } },
    });
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const keyDir = join(tmp.dir, 'kiro-key');
    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    doc.profiles.kiroref = {
      baseUrl: `${kiroUpstream.url}/`,
      apiKey: { file: fakeKeyFile(keyDir, KIRO_KEY) },
      models: { opus: KIRO_MODEL, sonnet: KIRO_MODEL, haiku: KIRO_MODEL, default: 'sonnet' },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    stateDir = join(tmp.dir, 'proxy-state');
    proxyEnv = { ...env, OMC_MOA: '1', OMC_KIRO: '1' };
    const started = await run(['start', '--profile', 'acme', '--state-dir', stateDir, '--port', '0', '--client-token', 'none', '--idle-timeout', '120'], proxyEnv);
    expect(started.code, started.err).toBe(0);
  }, 60000);

  afterAll(async () => {
    await run(['stop', '--state-dir', stateDir], proxyEnv);
    await chat.close();
    await kiroUpstream.close();
    tmp.cleanup();
  }, 30000);

  function postMessage(body: unknown): Promise<{ status: number | undefined; text: string }> {
    const port = Number(readFileSync(join(stateDir, 'proxy.port'), 'utf8').trim());
    const payload = JSON.stringify(body);
    return new Promise((done, fail) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => done({ status: res.statusCode, text }));
      });
      req.on('error', fail);
      req.end(payload);
    });
  }

  it('the Kiro reference is sent with the Kiro service headers, and its binary answer reaches the aggregator', async () => {
    const res = await postMessage({
      model: 'claude-moa-kiro',
      max_tokens: 256,
      system: 'S',
      messages: [{ role: 'user', content: 'plan X' }],
      stream: false,
    });
    expect(res.status, res.text).toBe(200);
    expect(kiroSeen).toHaveLength(1);
    expect(kiroSeen[0].target).toBe(KIRO_TARGET);
    expect(kiroSeen[0].auth).toBe(`Bearer ${KIRO_KEY}`);
    const aggregator = chatSeen.filter((r) => r.model === 'agg');
    expect(aggregator).toHaveLength(1);
    expect(aggregator[0].body).toContain(KIRO_TEXT);
  }, 30000);

  it('a Kiro reference writes the Kiro notice once to the server.out of the gateway', () => {
    const text = readFileSync(join(stateDir, 'server.out'), 'utf8');
    expect(text.split('Kiro requests carry the Kiro CLI identity').length - 1).toBe(1);
  });
});
