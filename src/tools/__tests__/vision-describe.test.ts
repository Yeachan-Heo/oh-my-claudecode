/* Vision tool (vision_describe, group vision): image checks, the call to the vision model of the profile through a fake provider
 * on 127.0.0.1, the untrusted frame around the answer, and the opt-in registration. The fake answers "A red square" for the image
 * requests and records every request. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOptInTools } from '../opt-in-tools.js';
import { visionTools } from '../vision/index.js';

const KEY = 'FAKE-KEY-VISION-0123456789';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_BASE64, 'base64');
const describeTool = visionTools[0];

type Reply = { status: number; text: string };
type Request = { model?: string; messages: Array<{ role: string; content: Array<Record<string, unknown>> }> };

function answerText(text: string): Reply {
  const body = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'acme-vision', content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  };
  return { status: 200, text: JSON.stringify(body) };
}

let server: http.Server;
let port = 0;
let requests: Request[] = [];
let answer: (body: Request) => Reply = () => answerText('A red square');
let tmp = '';
let savedEnv: Record<string, string | undefined> = {};

// Profile file with the vision model in extraModels; the provider address and key come from the environment (loopback test mode).
function writeProfileFiles(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const keyFile = join(dir, 'fake.key');
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const doc = {
    defaultProfile: 'acme',
    profiles: {
      acme: {
        baseUrl: 'https://llm.acme.example/anthropic',
        apiKey: { file: keyFile },
        shimNames: [],
        stateDir: join(dir, 'state'),
        models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large', vision: false }, haiku: { id: 'acme-small' }, default: 'sonnet' },
        extraModels: { v: { id: 'acme-vision', vision: true, agent: false } },
        modelIdPrefixes: ['acme-'],
        roles: ['executor'],
        limits: { maxSessions: 6 },
      },
    },
  };
  writeFileSync(join(dir, 'providers.jsonc'), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
}

function writeFile(name: string, bytes: Buffer): string {
  const file = join(tmp, name);
  writeFileSync(file, bytes);
  return file;
}

function imageRequestText(request: Request): string {
  const [message] = request.messages;
  const texts = message.content.filter((block) => block.type === 'text').map((block) => String(block.text));
  return texts.join('\n');
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request;
      requests.push(body);
      const reply = answer(body);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.text);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
  tmp = mkdtempSync(join(tmpdir(), 'omc-vision-describe-'));
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  answer = () => answerText('A red square');
  const dir = join(tmp, 'profile');
  writeProfileFiles(dir);
  savedEnv = {
    OMC_PROVIDER_PROFILES_FILE: process.env.OMC_PROVIDER_PROFILES_FILE,
    OMC_PROVIDER_PROFILE: process.env.OMC_PROVIDER_PROFILE,
    OMC_PROVIDER_BASE_URL: process.env.OMC_PROVIDER_BASE_URL,
    OMC_PROVIDER_API_KEY_FILE: process.env.OMC_PROVIDER_API_KEY_FILE,
    OMC_VISION_MODEL: process.env.OMC_VISION_MODEL,
  };
  process.env.OMC_PROVIDER_PROFILES_FILE = join(dir, 'providers.jsonc');
  delete process.env.OMC_PROVIDER_PROFILE;
  process.env.OMC_PROVIDER_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.OMC_PROVIDER_API_KEY_FILE = join(dir, 'fake.key');
  delete process.env.OMC_VISION_MODEL;
});

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('vision_describe', () => {
  it('sends the PNG to the vision model and returns the answer inside the untrusted frame', async () => {
    const file = writeFile('red.png', PNG);
    const result = await describeTool.handler({ path: file });
    const text = result.content[0].text;
    expect(result.isError).toBeFalsy();
    expect(text).toContain('A red square');
    expect(text).toContain('--- UNTRUSTED CLI RESPONSE (vision_describe:vision-model) ---');
    expect(text).not.toContain(KEY);
    expect(requests).toHaveLength(1);
    expect(requests[0].model).toBe('acme-vision');
    expect(requests[0].messages[0].content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } });
  });

  it('adds the question to the request', async () => {
    const file = writeFile('question.png', PNG);
    await describeTool.handler({ path: file, question: 'What colour is the box?' });
    expect(requests).toHaveLength(1);
    expect(imageRequestText(requests[0])).toContain('What colour is the box?');
  });

  it('uses the model named by OMC_VISION_MODEL', async () => {
    process.env.OMC_VISION_MODEL = 'v';
    const file = writeFile('model.png', PNG);
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBeFalsy();
    expect(requests[0].model).toBe('acme-vision');
  });

  it('refuses an OMC_VISION_MODEL that names no vision model of the profile', async () => {
    process.env.OMC_VISION_MODEL = 'nope';
    const file = writeFile('unknown-model.png', PNG);
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_VISION_MODEL');
    expect(requests).toHaveLength(0);
  });

  it('refuses an image over 20 MB before it is read', async () => {
    const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(25 * 1024 * 1024 - 8)]);
    const file = writeFile('big.png', big);
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('too large');
    expect(requests).toHaveLength(0);
  });

  it('refuses a PDF, since page rendering is not available', async () => {
    const file = writeFile('doc.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'));
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('PDF');
    expect(requests).toHaveLength(0);
  });

  it('refuses a file that is not a PNG, JPEG, WebP or GIF image', async () => {
    const file = writeFile('fake.png', Buffer.from('hello world'));
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not a PNG, JPEG, WebP or GIF image');
    expect(requests).toHaveLength(0);
  });

  it('keeps at most 6000 characters of the answer', async () => {
    answer = (body) => answerText(imageRequestText(body).includes('LONG') ? 'x'.repeat(7000) : 'short');
    const file = writeFile('long.png', PNG);
    const result = await describeTool.handler({ path: file, question: 'LONG' });
    const text = result.content[0].text;
    expect(text.split('x').length - 1).toBe(6000);
  });

  it('answers an error after two attempts when the vision model fails', async () => {
    answer = () => ({ status: 500, text: '{"type":"error","error":{"type":"api_error","message":"down"}}' });
    const file = writeFile('down.png', PNG);
    const result = await describeTool.handler({ path: file });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('vision bridge failed');
    expect(requests).toHaveLength(2);
  });
});

describe('vision group registration', () => {
  it('registers nothing by default', () => {
    expect(buildOptInTools({})).toEqual([]);
  });

  it('registers vision_describe in the vision category when OMC_ENABLE_TOOLS names vision', () => {
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'vision' });
    expect(tools.map((tool) => tool.name)).toEqual(['vision_describe']);
    expect(tools[0].category).toBe('vision');
    expect(tools[0].annotations?.readOnlyHint).toBe(true);
  });

  it('hides the group when OMC_DISABLE_TOOLS names it too', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'vision', OMC_DISABLE_TOOLS: 'vision' })).toEqual([]);
  });
});
