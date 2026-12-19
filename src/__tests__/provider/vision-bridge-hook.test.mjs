/* global process, Buffer */
// PostToolUse hook for Read (scripts/vision-bridge.mjs, switch OMC_VISION_BRIDGE=1), run through scripts/run.cjs as the hooks
// run it. The upstream is one fake provider on 127.0.0.1 that answers "A red square" and records every request. The main model
// of the profile is text-only (vision false) unless a case says otherwise.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const RUN = fileURLToPath(new URL('../../../scripts/run.cjs', import.meta.url));
const HOOK = fileURLToPath(new URL('../../../scripts/vision-bridge.mjs', import.meta.url));
const KEY = 'FAKE-KEY-VISION-0123456789';
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
// The image result of Read in the shape the hook accepts (assumed; the owner's probe C1-04a confirms it).
const IMAGE_RESULT = { type: 'image', file: { base64: PNG_BASE64, type: 'image/png' } };
const READ_INPUT = { tool_name: 'Read', tool_input: { file_path: '/project/red.png' }, tool_response: IMAGE_RESULT };

let tmp;
let server;
let port = 0;
let requests = [];
let answer = () => answerText('A red square');
let baseEnv;

function answerText(text) {
  const body = {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'acme-vision', content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  };
  return { status: 200, text: JSON.stringify(body) };
}

// Runs the hook with the given environment and JSON input; resolves to the parsed last stdout line.
function runHook(env, input) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [RUN, HOOK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', fail);
    child.on('close', () => {
      const line = out.trim().split('\n').pop();
      done(JSON.parse(line));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// Environment of a provider session with the switch on, the vision model in extraModels and the fake provider as the upstream.
function sessionEnv(overrides = {}, { bridge = true } = {}) {
  const env = { ...baseEnv, ...(bridge ? { OMC_VISION_BRIDGE: '1' } : {}) };
  return { ...env, ...overrides };
}

function profileWith(models = {}) {
  const dir = join(tmp.dir, `profile-${Math.random().toString(36).slice(2, 8)}`);
  const written = writeProfile(dir, {
    models: { sonnet: { id: 'acme-large[1m]', vision: false }, ...models },
    extraModels: { v: { id: 'acme-vision', vision: true, agent: false } },
  });
  return {
    ...written.env,
    OMC_PROVIDER_BASE_URL: `http://127.0.0.1:${port}`,
    OMC_PROVIDER_API_KEY_FILE: join(dir, 'fake.key'),
  };
}

beforeAll(async () => {
  tmp = makeTmp('provider-vision-hook-');
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const reply = answer();
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.text);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done()));
  port = server.address().port;
  baseEnv = profileWith();
});

afterEach(() => {
  requests = [];
  answer = () => answerText('A red square');
});

afterAll(async () => {
  await new Promise((done) => server.close(() => done()));
  tmp.cleanup();
});

describe('vision bridge hook (Read of an image)', () => {
  it('replaces the image with its description when the main model has no vision', async () => {
    const out = await runHook(sessionEnv(), READ_INPUT);
    const updated = out.hookSpecificOutput.updatedToolOutput;
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(updated.type).toBe('text');
    expect(updated.file.content).toContain('A red square');
    expect(updated.file.content).toContain('--- UNTRUSTED CLI RESPONSE (Read:vision-model) ---');
    expect(JSON.stringify(updated)).not.toContain('"type":"image"');
    expect(JSON.stringify(out)).not.toContain(KEY);
    expect(requests).toHaveLength(1);
    expect(requests[0].messages[0].content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } });
  });

  it('changes nothing when the switch is off', async () => {
    const out = await runHook(sessionEnv({}, { bridge: false }), READ_INPUT);
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(0);
  });

  it('changes nothing when the main model reads images (vision true)', async () => {
    const env = profileWith({ sonnet: { id: 'acme-large[1m]', vision: true } });
    const out = await runHook({ ...env, OMC_VISION_BRIDGE: '1' }, READ_INPUT);
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(0);
  });

  it('changes nothing when the result has a shape the hook does not know', async () => {
    const input = { tool_name: 'Read', tool_input: { file_path: '/project/red.png' }, tool_response: { type: 'text', file: { content: 'x' } } };
    const out = await runHook(sessionEnv(), input);
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(0);
  });

  it('changes nothing for a tool other than Read', async () => {
    const out = await runHook(sessionEnv(), { ...READ_INPUT, tool_name: 'Bash' });
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(0);
  });

  it('keeps the original result when the vision model fails', async () => {
    answer = () => ({ status: 500, text: '{"type":"error","error":{"type":"api_error","message":"down"}}' });
    const out = await runHook(sessionEnv(), READ_INPUT);
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(2);
  });

  it('changes nothing without a provider profile', async () => {
    const env = { PATH: process.env.PATH, HOME: join(tmp.dir, 'empty-home'), OMC_VISION_BRIDGE: '1' };
    const out = await runHook(env, READ_INPUT);
    expect(out).toEqual({ continue: true });
    expect(requests).toHaveLength(0);
  });
});
