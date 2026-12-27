// Kiro through the gateway: a scripted fake Kiro runtime answers the proxy, which translates the Anthropic request and the
// binary answer. No real endpoint and no account: the fake is the only upstream.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createRequire } from 'node:module';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const SCRIPT = join(PROVIDER_DIR, 'provider-proxy.mjs');
const kiro = require(join(PROVIDER_DIR, 'lib', 'kiro-wire.cjs'));
const PLACEHOLDER_KEY = 'ksk_test_placeholder_key';
const POOL_KEYS = { alpha: 'ksk_test_alpha_key', beta: 'ksk_test_beta_key' };
const TARGET = 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse';

// The bytes of a buffer cut into pieces of `size` bytes.
const slices = (buffer, size) => Array.from({ length: Math.ceil(buffer.length / size) }, (_, i) => buffer.subarray(i * size, (i + 1) * size));

// The parsed data of each Server-Sent event of a text answer.
function sseEvents(text) {
  return text.split('\n\n').map((block) => block.split('\n').find((line) => line.startsWith('data: '))).filter(Boolean).map((line) => JSON.parse(line.slice('data: '.length)));
}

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
const exceptionFrame = (type, message, reason) => frame({ ':message-type': 'exception', ':exception-type': type }, Buffer.from(JSON.stringify(reason ? { message, reason } : { message })));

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
        const entry = { target: req.headers['x-amz-target'], auth: req.headers.authorization, attempt: req.headers['amz-sdk-request'], encoding: req.headers['accept-encoding'], body: Buffer.concat(chunks).toString('utf8') };
        seen.push(entry);
        const next = answers.shift() ?? { status: 500, body: Buffer.alloc(0) };
        res.writeHead(next.status, { 'content-type': 'application/vnd.amazon.eventstream' });
        // An array body goes out in pieces, so the proxy reads frames that span two reads.
        const pieces = Array.isArray(next.body) ? next.body : [next.body];
        let sent = 0;
        const send = () => {
          if (sent === pieces.length) {
            entry.endedAt = Date.now();
            res.end();
            return;
          }
          res.write(pieces[sent++]);
          setTimeout(send, 5);
        };
        send();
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

  // The status and the raw body of an answer, for streamed answers (stream: true) that postMessage cannot parse.
  function postRaw(body, dir = stateDir) {
    const port = Number(readFileSync(join(dir, 'proxy.port'), 'utf8').trim());
    return new Promise((done, fail) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        const chunks = [];
        let firstAt = null;
        res.on('data', (chunk) => {
          if (firstAt === null) firstAt = Date.now();
          chunks.push(chunk);
        });
        res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), firstAt }));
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
    expect(seen[0].attempt).toContain('attempt=1;');
    expect(seen[1].attempt).toContain('attempt=2;');
    expect(seen[1].body).toBe(seen[0].body);
    expect(seen[0].target).toBe('AmazonCodeWhispererStreamingService.GenerateAssistantResponse');
    expect(seen[0].auth).toBe(`Bearer ${PLACEHOLDER_KEY}`);
    expect(seen[0].encoding).toBe('identity');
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

  it('answers a whole answer whose exception comes after text with the status of that exception', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: Buffer.concat([eventFrame('assistantResponseEvent', { content: 'Hel' }), exceptionFrame('ValidationException', 'Input is too long.')]) });
    const answer = await postMessage(request);
    expect(answer.status).toBe(400);
    expect(seen).toHaveLength(1);
  });

  it('answers an exception of an unknown type behind a 200 once, and does not retry it', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: exceptionFrame('SomeNewException', 'new failure') });
    const answer = await postMessage(request);
    expect(answer.status).toBe(502);
    expect(seen).toHaveLength(1);
  });

  it('retries a throttling exception behind a 200 in a streamed request and streams the answer of the retry', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: exceptionFrame('throttlingException', 'slow down') }, { status: 200, body: answerText('Hello') });
    const answer = await postRaw({ ...request, stream: true });
    expect(answer.status).toBe(200);
    const text = sseEvents(answer.text).filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta').map((event) => event.delta.text).join('');
    expect(text).toBe('Hello');
    expect(seen).toHaveLength(2);
  });

  it('answers a context overflow of a streamed request with 400 and sends the request once', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: exceptionFrame('ValidationException', 'Input is too long.') });
    const answer = await postRaw({ ...request, stream: true });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain('capability_rejected: prompt_too_long');
    expect(seen).toHaveLength(1);
  });

  it('keeps the reason of an exception in the error event, where the classifier reads it', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: Buffer.concat([eventFrame('assistantResponseEvent', { content: 'Hel' }), exceptionFrame('throttlingException', 'slow down', 'MONTHLY_REQUEST_COUNT')]) });
    const answer = await postRaw({ ...request, stream: true });
    expect(answer.text).toContain('throttlingException: slow down (MONTHLY_REQUEST_COUNT)');
    expect(seen).toHaveLength(1);
  });

  it('sends an image of a tool result in the user turn that carries the result', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: answerText('It is a cat') });
    const body = { model: 'auto', max_tokens: 64, messages: [
      { role: 'user', content: 'Read the screenshot' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_img', name: 'Read', input: { file_path: 'shot.png' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_img', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }] },
    ] };
    const answer = await postMessage(body);
    expect(answer.status).toBe(200);
    const sent = JSON.parse(seen[0].body).conversationState.currentMessage.userInputMessage;
    expect(sent.images).toEqual([{ format: 'png', source: { bytes: 'iVBORw0KGgo=' } }]);
    expect(sent.userInputMessageContext.toolResults[0].content[0].text).toBe('[image]');
  });

  it('streams a text answer and a tool call that come in pieces, as Anthropic events', async () => {
    seen.length = 0;
    const body = Buffer.concat([
      eventFrame('assistantResponseEvent', { content: 'Hel' }),
      eventFrame('assistantResponseEvent', { content: 'lo' }),
      eventFrame('toolUseEvent', { toolUseId: 'tu_1', name: 'Read', input: '{"file_path":' }),
      eventFrame('toolUseEvent', { toolUseId: 'tu_1', input: '"a"}', stop: true }),
      eventFrame('metadataEvent', { tokenUsage: { uncachedInputTokens: 10, outputTokens: 4 } }),
    ]);
    answers.push({ status: 200, body: slices(body, 7) });
    const answer = await postRaw({ ...request, stream: true });
    expect(answer.status).toBe(200);
    const events = sseEvents(answer.text);
    const text = events.filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta').map((event) => event.delta.text).join('');
    expect(text).toBe('Hello');
    const tool = events.find((event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use');
    expect(tool.content_block.name).toBe('Read');
    const input = events.filter((event) => event.type === 'content_block_delta' && event.delta.type === 'input_json_delta').map((event) => event.delta.partial_json).join('');
    expect(JSON.parse(input)).toEqual({ file_path: 'a' });
    expect(events.find((event) => event.type === 'message_delta').delta.stop_reason).toBe('tool_use');
    expect(seen).toHaveLength(1);
    // The first text reached the client before the upstream wrote its last piece, so the answer is streamed, not buffered.
    expect(answer.firstAt).toBeLessThan(seen[0].endedAt);
  });

  it('ends a stream whose exception comes after text with an error event, and does not retry', async () => {
    seen.length = 0;
    answers.push({ status: 200, body: Buffer.concat([eventFrame('assistantResponseEvent', { content: 'Hel' }), exceptionFrame('throttlingException', 'slow down')]) });
    const answer = await postRaw({ ...request, stream: true });
    expect(answer.status).toBe(200);
    const text = sseEvents(answer.text).filter((event) => event.type === 'content_block_delta' && event.delta.type === 'text_delta').map((event) => event.delta.text).join('');
    expect(text).toBe('Hel');
    expect(answer.text).toContain('event: error');
    expect(answer.text).toContain('throttlingException: slow down');
    expect(seen).toHaveLength(1);
  });

  describe('through the account pool', () => {
    let poolState;

    beforeAll(async () => {
      poolState = join(dir, 'pool');
      mkdirSync(poolState, { recursive: true });
      const accountList = Object.entries(POOL_KEYS).map(([id, key]) => {
        const file = join(dir, `key-${id}`);
        writeFileSync(file, `${key}\n`, { mode: 0o600 });
        return { id, label: `${id} label`, type: 'api-key', key: { file } };
      });
      const model = { id: 'auto', wireApi: 'kiro' };
      const profilesFile = join(dir, 'pool-providers.json');
      writeFileSync(profilesFile, JSON.stringify({ defaultProfile: 'kiro', profiles: { kiro: { baseUrl: upstreamUrl, stateDir: poolState, models: { opus: model, sonnet: model, haiku: model, default: 'sonnet' }, accounts: accountList, accountPool: { enabled: true, throttleBenchAfter: 1 } } } }), { mode: 0o600 });
      const started = await runProxy(['start', '--profile', 'kiro', '--state-dir', poolState, '--port', '0', '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'], { OMC_KIRO: '1', OMC_PROVIDER_PROFILES_FILE: profilesFile });
      expect(started.code, started.err).toBe(0);
    });

    afterAll(async () => {
      await runProxy(['stop', '--state-dir', poolState], {});
    });

    it('retries a throttling exception behind a 200 on the other account, signed with that account key', async () => {
      seen.length = 0;
      answers.push({ status: 200, body: exceptionFrame('throttlingException', 'slow down') }, { status: 200, body: answerText('Hello') });
      const answer = await postRaw(request, poolState);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text).content[0]).toEqual({ type: 'text', text: 'Hello' });
      expect(seen).toHaveLength(2);
      expect(seen.map((entry) => entry.target)).toEqual([TARGET, TARGET]);
      expect(seen.map((entry) => entry.auth).sort()).toEqual([`Bearer ${POOL_KEYS.alpha}`, `Bearer ${POOL_KEYS.beta}`]);
      expect(seen.map((entry) => entry.encoding)).toEqual(['identity', 'identity']);
    });
  });

  describe('a Kiro fallback profile of an account pool', () => {
    let mainState;
    beforeAll(async () => {
      mainState = join(dir, 'fallback-main');
      mkdirSync(mainState, { recursive: true });
      const accountKey = join(dir, 'fallback-account-key');
      writeFileSync(accountKey, `${POOL_KEYS.alpha}\n`, { mode: 0o600 });
      const anthropic = { id: 'claude-sonnet-4-5' };
      const kiroModel = { id: 'auto', wireApi: 'kiro' };
      const profilesFile = join(dir, 'fallback-providers.json');
      const profiles = {
        main: { baseUrl: upstreamUrl, stateDir: mainState, models: { opus: anthropic, sonnet: anthropic, haiku: anthropic, default: 'sonnet' }, accounts: [{ id: 'alpha', label: 'alpha label', type: 'api-key', key: { file: accountKey } }], accountPool: { enabled: true, fallbackProfile: 'kiro-fallback' } },
        'kiro-fallback': { baseUrl: upstreamUrl, stateDir: join(dir, 'fallback-kiro'), apiKey: { file: join(dir, 'key') }, accountPool: { enabled: true }, models: { opus: kiroModel, sonnet: kiroModel, haiku: kiroModel, default: 'sonnet' } },
      };
      writeFileSync(profilesFile, JSON.stringify({ defaultProfile: 'main', profiles }), { mode: 0o600 });
      const started = await runProxy(['start', '--profile', 'main', '--state-dir', mainState, '--port', '0', '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'], { OMC_KIRO: '1', OMC_PROVIDER_PROFILES_FILE: profilesFile });
      expect(started.code, started.err).toBe(0);
    });

    afterAll(async () => {
      await runProxy(['stop', '--state-dir', mainState], {});
    });

    it('a Kiro fallback profile writes the Kiro notice once to the server.out of the gateway', () => {
      const text = readFileSync(join(mainState, 'server.out'), 'utf8');
      expect(text.split('Kiro requests carry the Kiro CLI identity').length - 1).toBe(1);
    });
  });

  it('the Kiro notice is one line in server.out, and a restart of the gateway on the same state directory adds none', async () => {
    const count = () => readFileSync(join(stateDir, 'server.out'), 'utf8').split('Kiro requests carry the Kiro CLI identity').length - 1;
    expect(count()).toBe(1);
    expect(existsSync(join(stateDir, 'kiro-notice'))).toBe(true);
    await runProxy(['stop', '--state-dir', stateDir], {});
    const restarted = await runProxy(['start', '--profile', 'kiro', '--state-dir', stateDir, '--port', '0', '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'], { OMC_KIRO: '1', OMC_PROVIDER_PROFILES_FILE: join(dir, 'providers.json') });
    expect(restarted.code, restarted.err).toBe(0);
    expect(count()).toBe(1);
  });
});

describe('probe-kiro-session.sh', () => {
  it('starts the gateway before the session and stops it in its exit trap', () => {
    const text = readFileSync(join(PROVIDER_DIR, 'probe-kiro-session.sh'), 'utf8');
    const start = text.indexOf('provider-proxy.mjs" start');
    const launch = text.indexOf('provider-launch.cjs" --settings');
    expect(start).toBeGreaterThan(-1);
    expect(launch).toBeGreaterThan(start);
    expect(text).toContain('trap cleanup EXIT');
    expect(text).toContain('provider-proxy.mjs" stop --profile kiro');
  });
});
