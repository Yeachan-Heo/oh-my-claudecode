/* global process, Buffer, setTimeout, clearTimeout */
// Image turns in the gateway (router.visionModel or OMC_PROVIDER_VISION=1) and the vision timeout command. Each case starts a
// real detached gateway. The upstream is one fake provider on 127.0.0.1 that answers for the main model and for the vision
// model, and records every request. The vision model is named in extraModels.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { fakeKeyFile, makeTmp } from './_helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const KEY = 'FAKE-KEY-VISION-0123456789';
const MAIN = 'acme-main';
const VISION = 'acme-vision';
const PLACEHOLDER = '[image omitted: handled by the vision model in an earlier turn]';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
const IMAGE_2 = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAAC0aWvaAAAABlBMVEUAAAD///+l2Z/dAAAAAXRSTlMAQObYZgAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAAABJRU5ErkJggg==' } };
const TOOLS = [{ name: 'Read', input_schema: { type: 'object' } }];
const imageN = (n) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: `FAKE-IMAGE-${n}` } });
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

describe.skipIf(process.platform === 'win32')('gateway image turns (router.visionModel)', () => {
  let tmp;
  let counter = 0;
  const fakes = [];
  const gateways = [];

  beforeAll(() => {
    tmp = makeTmp('provider-vision-');
  });
  afterEach(async () => {
    while (gateways.length) await gateways.pop()();
    while (fakes.length) await fakes.pop().close();
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // Control command in a child process; a detached gateway that it starts outlives the command.
  function run(args, env, timeoutMs = 40000) {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ code, out, err });
      });
    });
  }

  // Fake provider. Requests for the vision model answer "a red square" after visionDelayMs; the others answer "ok".
  function fakeProvider({ visionDelayMs = 0 } = {}) {
    const seen = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(body);
        seen.push({ url: req.url, headers: req.headers, body, parsed });
        const isVision = parsed.model === VISION;
        const answer = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            type: 'message',
            role: 'assistant',
            model: parsed.model,
            content: [{ type: 'text', text: isVision ? 'a red square' : 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }));
        };
        if (isVision && visionDelayMs > 0) setTimeout(answer, visionDelayMs);
        else answer();
      });
    });
    return new Promise((done) => {
      server.listen(0, '127.0.0.1', () => {
        const fake = {
          url: `http://127.0.0.1:${server.address().port}`,
          seen,
          close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
        };
        fakes.push(fake);
        done(fake);
      });
    });
  }

  // A case: profile "acme" with one key file, the main model MAIN (vision false) and extraModels as given.
  function newCase(name, { upstream, router = { visionModel: true }, extraModels = { v: { id: VISION, vision: true, agent: true } } }) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const keyFile = fakeKeyFile(dir, KEY);
    const c = { dir, stateDir: join(dir, 'state'), file: join(dir, 'providers.jsonc') };
    const models = {
      opus: { id: MAIN, vision: false },
      sonnet: { id: MAIN, vision: false },
      haiku: { id: MAIN, vision: false },
      default: 'sonnet',
    };
    const profile = {
      baseUrl: upstream,
      accounts: [{ id: 'main', label: 'main', type: 'api-key', key: { file: keyFile } }],
      models,
      extraModels,
      router,
    };
    writeFileSync(c.file, `${JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }, null, 2)}\n`, { mode: 0o600 });
    c.env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: c.file };
    return c;
  }

  // Starts the gateway of a case; returns its port. The stop function is queued for afterEach.
  async function startGateway(c, upstream, extra = [], env = c.env) {
    const started = await run(['start', '--profile', 'acme', '--upstream', upstream, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20', ...extra], env);
    expect(started.code, started.err).toBe(0);
    gateways.push(async () => { await run(['stop', '--state-dir', c.stateDir], env); });
    return Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
  }

  // Client request through the gateway. The body is a string (sent as it is) or an object.
  function post(port, body, session = 'sess-1', path = '/v1/messages') {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { 'content-type': 'application/json', authorization: 'Bearer client-placeholder', 'x-claude-code-session-id': session };
    return new Promise((done, fail) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', fail);
      });
      req.on('error', fail);
      req.end(payload);
    });
  }

  const imageTurn = (question = 'what is this?') => ({
    model: MAIN,
    max_tokens: 16,
    tools: TOOLS,
    messages: [{ role: 'user', content: [IMAGE, { type: 'text', text: question }] }],
  });
  const toolContinuation = () => ({
    model: MAIN,
    max_tokens: 16,
    tools: TOOLS,
    messages: [
      { role: 'user', content: [IMAGE, { type: 'text', text: 'read the file' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] },
    ],
  });
  const imagesIn = (parsed) => JSON.stringify(parsed).split('"type":"image"').length - 1;

  it('(a) the switch off: the body reaches the main model byte for byte', async () => {
    const fake = await fakeProvider();
    const c = newCase('off', { upstream: fake.url, router: { visionModel: false } });
    const port = await startGateway(c, fake.url);
    const body = JSON.stringify(imageTurn());
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(sha256(fake.seen[0].body)).toBe(sha256(body));
  }, 60000);

  it('(a) the switch off with a translated extra model: count_tokens is forwarded as before', async () => {
    const fake = await fakeProvider();
    const c = newCase('off-extra', { upstream: fake.url, router: { visionModel: false }, extraModels: { x: { id: 'acme-chat', wireApi: 'chat-completions' } } });
    const port = await startGateway(c, fake.url);
    const answer = await post(port, { model: MAIN, messages: [{ role: 'user', content: 'hi' }] }, 'sess-1', '/v1/messages/count_tokens');
    expect(answer.status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].url).toBe('/v1/messages/count_tokens');
  }, 60000);

  it('(a) the switch on: a main tier with vision true gets the body byte for byte', async () => {
    const fake = await fakeProvider();
    const c = newCase('tier-vision', { upstream: fake.url });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    for (const tier of ['opus', 'sonnet', 'haiku']) doc.profiles.acme.models[tier].vision = true;
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const port = await startGateway(c, fake.url);
    const body = JSON.stringify(imageTurn());
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].parsed.model).toBe(MAIN);
    expect(sha256(fake.seen[0].body)).toBe(sha256(body));
  }, 60000);

  it('(a) the switch on: a text-only body reaches the main model byte for byte', async () => {
    const fake = await fakeProvider();
    const c = newCase('text-only', { upstream: fake.url });
    const port = await startGateway(c, fake.url);
    const body = JSON.stringify({ model: MAIN, max_tokens: 16, messages: [{ role: 'user', content: 'plain text' }] });
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(sha256(fake.seen[0].body)).toBe(sha256(body));
  }, 60000);

  it('(a) the switch on: a request that names the vision model id is not rerouted', async () => {
    const fake = await fakeProvider();
    const c = newCase('vision-id', { upstream: fake.url });
    const port = await startGateway(c, fake.url);
    const body = JSON.stringify({ ...imageTurn(), model: VISION });
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].parsed.model).toBe(VISION);
    expect(sha256(fake.seen[0].body)).toBe(sha256(body));
  }, 60000);

  it('(a) OMC_PROVIDER_VISION=1 switches the route on without the profile field', async () => {
    const fake = await fakeProvider();
    const c = newCase('env', { upstream: fake.url, router: { visionModel: false } });
    const port = await startGateway(c, fake.url, [], { ...c.env, OMC_PROVIDER_VISION: '1' });
    expect((await post(port, imageTurn())).status).toBe(200);
    expect(fake.seen[0].parsed.model).toBe(VISION);
  }, 60000);

  it('(b) an image turn goes to the agent vision model with the original image blocks; the answer names the client model', async () => {
    const fake = await fakeProvider();
    const c = newCase('agent', { upstream: fake.url });
    const port = await startGateway(c, fake.url);
    const answer = await post(port, imageTurn());
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text).model).toBe(MAIN);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].parsed.model).toBe(VISION);
    expect(fake.seen[0].parsed.messages[0].content[0]).toEqual(IMAGE);
  }, 60000);

  it('(c) a tool continuation stays on the vision model; a new text turn returns to the main model with placeholders', async () => {
    const fake = await fakeProvider();
    const c = newCase('turns', { upstream: fake.url });
    const port = await startGateway(c, fake.url);
    expect((await post(port, toolContinuation())).status).toBe(200);
    expect(fake.seen[0].parsed.model).toBe(VISION);
    const next = {
      model: MAIN,
      max_tokens: 16,
      messages: [
        { role: 'user', content: [IMAGE, { type: 'text', text: 'look' }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and now a text question' },
      ],
    };
    expect((await post(port, next)).status).toBe(200);
    const sent = fake.seen[1].parsed;
    expect(sent.model).toBe(MAIN);
    expect(sent.messages[0].content[0]).toEqual({ type: 'text', text: PLACEHOLDER });
    expect(imagesIn(sent)).toBe(0);
  }, 60000);

  it('(d) without an agent the vision model transcribes the image and the main model gets [image 1: ...]', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    expect((await post(port, imageTurn())).status).toBe(200);
    const bridged = fake.seen.filter((r) => r.parsed.model === VISION);
    expect(bridged).toHaveLength(1);
    expect(bridged[0].parsed.messages[0].content[0]).toEqual(IMAGE);
    const main = fake.seen.find((r) => r.parsed.model === MAIN);
    expect(main.parsed.messages[0].content[0]).toEqual({ type: 'text', text: '[image 1: a red square]' });
    expect(imagesIn(main.parsed)).toBe(0);
  }, 60000);

  it('(d) the bridge describes an image once: a tool continuation with the same image reuses the description', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge-cache', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    expect((await post(port, imageTurn())).status).toBe(200);
    expect((await post(port, toolContinuation())).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
    const mains = fake.seen.filter((r) => r.parsed.model === MAIN);
    expect(mains).toHaveLength(2);
    expect(mains[1].parsed.messages[0].content[0]).toEqual({ type: 'text', text: '[image 1: a red square]' });
    const other = { ...toolContinuation(), messages: [{ role: 'user', content: [IMAGE_2, { type: 'text', text: 'and this one' }] }] };
    expect((await post(port, other)).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(2);
  }, 60000);

  it('(d) the bridge call uses the key the gateway runs with, not the first account key of the profile', async () => {
    const GATEWAY_KEY = 'FAKE-KEY-GATEWAY-0123456789';
    const fake = await fakeProvider();
    const c = newCase('bridge-key', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    writeFileSync(join(c.dir, 'gateway-key'), `${GATEWAY_KEY}\n`, { mode: 0o600 });
    const port = await startGateway(c, fake.url, ['--api-key-file', join(c.dir, 'gateway-key')]);
    expect((await post(port, imageTurn())).status).toBe(200);
    const bridged = fake.seen.filter((r) => r.parsed.model === VISION);
    expect(bridged).toHaveLength(1);
    expect(bridged[0].headers.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
  }, 60000);

  it('(d) a cache mark on the image does not split the description cache; the mark moves to the placeholder text', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge-mark', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    const marked = { ...imageTurn(), messages: [{ role: 'user', content: [{ ...IMAGE, cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'what is this?' }] }] };
    expect((await post(port, marked)).status).toBe(200);
    expect((await post(port, imageTurn())).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
    const mains = fake.seen.filter((r) => r.parsed.model === MAIN);
    expect(mains).toHaveLength(2);
    expect(mains[0].parsed.messages[0].content[0]).toEqual({ type: 'text', text: '[image 1: a red square]', cache_control: { type: 'ephemeral' } });
    expect(mains[1].parsed.messages[0].content[0]).toEqual({ type: 'text', text: '[image 1: a red square]' });
  }, 60000);

  it('(d) an image inside a tool_result of the current turn is described and replaced in place', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge-tool-result', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    const body = {
      model: MAIN,
      max_tokens: 16,
      tools: TOOLS,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read the file' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [IMAGE] }] },
      ],
    };
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
    const main = fake.seen.find((r) => r.parsed.model === MAIN);
    expect(main.parsed.messages[2].content[0].content).toEqual([{ type: 'text', text: '[image 1: a red square]' }]);
    expect(imagesIn(main.parsed)).toBe(0);
  }, 60000);

  it('(e) the bridge sends no gateway key to another origin: the profile key goes to profile.baseUrl when --upstream names another origin', async () => {
    const GATEWAY_KEY = 'FAKE-KEY-GATEWAY-0123456789';
    const profileFake = await fakeProvider();
    const upstreamFake = await fakeProvider();
    const c = newCase('bridge-origin', { upstream: profileFake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    writeFileSync(join(c.dir, 'gateway-key'), `${GATEWAY_KEY}\n`, { mode: 0o600 });
    const port = await startGateway(c, upstreamFake.url, ['--api-key-file', join(c.dir, 'gateway-key')]);
    expect((await post(port, imageTurn())).status).toBe(200);
    const bridged = profileFake.seen.filter((r) => r.parsed.model === VISION);
    expect(bridged).toHaveLength(1);
    expect(bridged[0].headers.authorization).toBe(`Bearer ${KEY}`);
  }, 60000);

  it('(e) a client that goes away does not fail the request that waits for the same image description', async () => {
    const fake = await fakeProvider({ visionDelayMs: 400 });
    const c = newCase('bridge-disconnect', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    const turn = imageTurn('same picture');
    const gone = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/v1/messages',
      headers: { 'content-type': 'application/json', authorization: 'Bearer client-placeholder', 'x-claude-code-session-id': 'sess-a' },
    });
    gone.on('error', () => {});
    gone.end(JSON.stringify(turn));
    await new Promise((done) => setTimeout(done, 100));
    const waiting = post(port, turn, 'sess-b');
    gone.destroy();
    expect((await waiting).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
  }, 60000);

  it('(d) the bridge call carries the profile extraHeaders and extraBody', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge-headers', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.extraHeaders = { 'x-team': 'team-a' };
    doc.profiles.acme.extraBody = { metadata: { tag: 'bridge' } };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const port = await startGateway(c, fake.url);
    expect((await post(port, imageTurn())).status).toBe(200);
    const bridged = fake.seen.filter((r) => r.parsed.model === VISION);
    expect(bridged).toHaveLength(1);
    expect(bridged[0].headers['x-team']).toBe('team-a');
    expect(bridged[0].parsed.metadata).toEqual({ tag: 'bridge' });
  }, 60000);

  it('(d) two requests with the same new image at the same time make one bridge call', async () => {
    const fake = await fakeProvider({ visionDelayMs: 300 });
    const c = newCase('bridge-parallel', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    const turn = imageTurn('same picture');
    const [first, second] = await Promise.all([post(port, turn, 'sess-a'), post(port, turn, 'sess-b')]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
  }, 60000);

  it('(d) the description cache drops the least recently used image: a hit keeps an image, the next new one evicts another', async () => {
    const fake = await fakeProvider();
    const c = newCase('bridge-lru', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    const visionCalls = () => fake.seen.filter((r) => r.parsed.model === VISION).length;
    const turnWith = (n) => ({ model: MAIN, max_tokens: 16, messages: [{ role: 'user', content: [imageN(n), { type: 'text', text: 'what is it?' }] }] });
    for (let n = 0; n < 256; n++) expect((await post(port, turnWith(n))).status).toBe(200);
    expect(visionCalls()).toBe(256);
    expect((await post(port, turnWith(0))).status).toBe(200);
    expect((await post(port, turnWith(256))).status).toBe(200);
    expect(visionCalls()).toBe(257);
    expect((await post(port, turnWith(0))).status).toBe(200);
    expect(visionCalls()).toBe(257);
  }, 120000);

  it('(d) an image-only first message (no text in the conversation) is the current turn: the bridge describes it', async () => {
    const fake = await fakeProvider();
    const c = newCase('image-only', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url);
    expect((await post(port, { model: MAIN, max_tokens: 16, messages: [{ role: 'user', content: [IMAGE] }] })).status).toBe(200);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(1);
    const main = fake.seen.find((r) => r.parsed.model === MAIN);
    expect(main.parsed.messages[0].content[0]).toEqual({ type: 'text', text: '[image 1: a red square]' });
  }, 60000);

  it('(d) the bridge answers 502 after one retry when the vision model is too slow; the main model gets nothing', async () => {
    const fake = await fakeProvider({ visionDelayMs: 300 });
    const c = newCase('slow', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url, ['--vision-timeout', '100']);
    const answer = await post(port, imageTurn());
    expect(answer.status).toBe(502);
    expect(answer.text).toMatch(/vision bridge failed/);
    expect(fake.seen.filter((r) => r.parsed.model === VISION)).toHaveLength(2);
    expect(fake.seen.filter((r) => r.parsed.model === MAIN)).toHaveLength(0);
  }, 60000);

  it('(d) vision --timeout 90s in a running gateway: the next bridge call waits for 90000 ms', async () => {
    const fake = await fakeProvider({ visionDelayMs: 300 });
    const c = newCase('command', { upstream: fake.url, extraModels: { v: { id: VISION, vision: true, agent: false } } });
    const port = await startGateway(c, fake.url, ['--vision-timeout', '100']);
    expect((await post(port, imageTurn())).status).toBe(502);
    const set = await run(['vision', '--timeout', '90s', '--state-dir', c.stateDir], c.env);
    expect(set.code, set.err).toBe(0);
    expect((await post(port, imageTurn())).status).toBe(200);
  }, 60000);

  it('(d) no vision model in the profile: an image turn is refused with 400 and the main model gets nothing', async () => {
    const fake = await fakeProvider();
    const c = newCase('novision', { upstream: fake.url, extraModels: {} });
    const port = await startGateway(c, fake.url);
    expect((await post(port, imageTurn())).status).toBe(400);
    expect(fake.seen).toHaveLength(0);
  }, 60000);

  it('(e) vision --model keeps the valid entries of the settings file and drops the others', async () => {
    const c = newCase('timeout-model', { upstream: 'http://127.0.0.1:9' });
    const file = join(c.stateDir, 'route', 'vision-settings.json');
    mkdirSync(join(c.stateDir, 'route'), { recursive: true });
    writeFileSync(file, JSON.stringify({ timeoutMs: 'soon', models: { v: 'slow', w: 5000 } }));
    const res = await run(['vision', '--timeout', '5s', '--model', 'v', '--profile', 'acme', '--state-dir', c.stateDir], c.env);
    expect(res.code, res.err).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ models: { w: 5000, v: 5000 } });
  }, 60000);

  it('(e) vision --timeout accepts seconds, s and ms and writes the value; bad values exit 2 and leave the file unchanged', async () => {
    const c = newCase('timeout', { upstream: 'http://127.0.0.1:9' });
    const file = join(c.stateDir, 'route', 'vision-settings.json');
    const good = [['60', 60000], ['60s', 60000], ['60000ms', 60000], ['2147483647ms', 2147483647]];
    for (const [text, ms] of good) {
      const res = await run(['vision', '--timeout', text, '--state-dir', c.stateDir], c.env);
      expect(res.code, `${text}: ${res.err}`).toBe(0);
      expect(JSON.parse(readFileSync(file, 'utf8')).timeoutMs).toBe(ms);
    }
    const before = readFileSync(file, 'utf8');
    for (const text of ['0', '-1', '1.5', '60m', '2147483648ms', '']) {
      const res = await run(['vision', '--timeout', text, '--state-dir', c.stateDir], c.env);
      expect(res.code, `"${text}"`).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
    expect(existsSync(file)).toBe(true);
  }, 60000);
});
