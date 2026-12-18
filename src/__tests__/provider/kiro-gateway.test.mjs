// Kiro through the gateway: a scripted fake Kiro runtime answers the proxy, which translates the Anthropic request and the
// binary answer. No real endpoint and no account: the fake is the only upstream.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createRequire } from 'node:module';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const SCRIPT = join(PROVIDER_DIR, 'provider-proxy.mjs');
const kiro = require(join(PROVIDER_DIR, 'lib', 'kiro-wire.cjs'));
const PLACEHOLDER_KEY = 'ksk_test_placeholder_key';

// One AWS event stream frame with string headers.
function frame(headers, payload = Buffer.alloc(0)) {
  const parts = [];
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

const eventFrame = (type, body) => frame({ ':message-type': 'event', ':event-type': type }, Buffer.from(JSON.stringify(body)));
const exceptionFrame = (type, message) => frame({ ':message-type': 'exception', ':exception-type': type }, Buffer.from(JSON.stringify({ message })));

function answerText(text) {
  return Buffer.concat([eventFrame('assistantResponseEvent', { content: text.slice(0, 2) }), eventFrame('assistantResponseEvent', { content: text.slice(2) }), eventFrame('metadataEvent', { tokenUsage: { uncachedInputTokens: 5, outputTokens: 2 } })]);
}

function runProxy(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('exit', (code) => done({ code, err }));
  });
}

describe('Kiro through the gateway', () => {
  let dir;
  let stateDir;
  let upstream;
  let upstreamUrl;
  let answers;
  let seen;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'omc-kiro-gw-'));
    stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const keyFile = join(dir, 'key');
    writeFileSync(keyFile, `${PLACEHOLDER_KEY}\n`, { mode: 0o600 });
    answers = [];
    seen = [];
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ target: req.headers['x-amz-target'], auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
        const next = answers.shift() ?? { status: 500, body: Buffer.alloc(0) };
        res.writeHead(next.status, { 'content-type': 'application/vnd.amazon.eventstream' });
        res.end(next.body);
      });
    });
    await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
    upstreamUrl = `http://127.0.0.1:${upstream.address().port}/`;
    const model = { id: 'auto', wireApi: 'kiro' };
    const profilesFile = join(dir, 'providers.json');
    writeFileSync(profilesFile, JSON.stringify({ defaultProfile: 'kiro', profiles: { kiro: { baseUrl: upstreamUrl, apiKey: { file: keyFile }, models: { opus: model, sonnet: model, haiku: model, default: 'sonnet' } } } }), { mode: 0o600 });
    // A profile without a pool is read by the server from OMC_PROVIDER_PROFILES_FILE (the server env), as the launcher does.
    const started = await runProxy(['start', '--profile', 'kiro', '--state-dir', stateDir, '--port', '0', '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'], { OMC_KIRO: '1', OMC_PROVIDER_PROFILES_FILE: profilesFile });
    expect(started.code, started.err).toBe(0);
  });

  afterAll(async () => {
    await runProxy(['stop', '--state-dir', stateDir], {});
    await new Promise((done) => upstream.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  function postMessage(body) {
    const port = Number(readFileSync(join(stateDir, 'proxy.port'), 'utf8').trim());
    return new Promise((done, fail) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
      });
      req.on('error', fail);
      req.end(JSON.stringify(body));
    });
  }

  const request = { model: 'auto', max_tokens: 64, messages: [{ role: 'user', content: 'Say hello' }] };

  it('retries a throttling exception that arrives behind a 200 and answers the retry', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: exceptionFrame('throttlingException', 'slow down') }, { status: 200, body: answerText('Hello') });
    const answer = await postMessage(request);
    expect(answer.status).toBe(200);
    expect(answer.json.content[0]).toEqual({ type: 'text', text: 'Hello' });
    expect(answer.json.stop_reason).toBe('end_turn');
    expect(seen).toHaveLength(2);
    expect(seen[0].target).toBe('AmazonCodeWhispererStreamingService.GenerateAssistantResponse');
    expect(seen[0].auth).toBe(`Bearer ${PLACEHOLDER_KEY}`);
    expect(JSON.parse(seen[1].body).conversationState.currentMessage.userInputMessage.origin).toBe('KIRO_CLI');
  });

  it('answers a context overflow with the capability token and sends the request once', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: exceptionFrame('ValidationException', 'Input is too long.') });
    const answer = await postMessage(request);
    expect(answer.status).toBe(400);
    expect(answer.json.error.type).toBe('invalid_request_error');
    expect(answer.json.error.message).toContain('capability_rejected: prompt_too_long');
    expect(seen).toHaveLength(1);
  });
});
