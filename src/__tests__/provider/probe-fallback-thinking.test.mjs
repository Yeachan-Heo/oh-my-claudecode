/* global Buffer, process */
// Owner probe of the fallback route with thinking blocks (scripts/provider/probe-fallback-thinking.cjs). Every provider is a local
// stand-in on 127.0.0.1: nothing reaches a real provider, and the key is a placeholder that must never be printed.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PLACEHOLDER_KEY, fakeKeyFile, makeTmp } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const { main } = require('../../../scripts/provider/probe-fallback-thinking.cjs');

// A Messages stand-in. The kind of a request follows its history: one user message asks for the thinking answer, a thinking block in
// the history is the replay, and a history without one is the control. Each kind answers with the status given in `answers`;
// every error answer carries `errorType` and a message that must never be printed.
async function fakeMessages(answers = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      // Anything but the probe's own call (another client may reach the port) is answered 404 and not counted.
      if (req.method !== 'POST' || req.url !== '/v1/messages') {
        res.writeHead(404);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const hasThinking = body.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'));
      const kind = body.messages.length === 1 ? 'source' : hasThinking ? 'replay' : 'control';
      requests.push({ url: req.url, authorization: req.headers.authorization ?? null, body, kind });
      const status = answers[kind] ?? 200;
      let json;
      if (status !== 200) {
        json = { type: 'error', error: { type: answers.errorType ?? 'invalid_request_error', message: 'upstream text that must not be printed' } };
      } else if (kind === 'source') {
        json = {
          type: 'message',
          content: [{ type: 'thinking', thinking: 'private reasoning', signature: answers.unsigned ? '' : 'SIG-TEST' }, { type: 'text', text: '2' }],
          usage: { input_tokens: 21, output_tokens: 77 },
        };
      } else {
        json = { type: 'message', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 30, output_tokens: 2 } };
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

// A profile of the stand-in at `baseUrl`, with the models of one id.
function profileOf(baseUrl, keyFile, id, stateDir, extra = {}) {
  return {
    baseUrl,
    apiKey: { file: keyFile },
    shimNames: [],
    stateDir,
    models: { opus: { id }, sonnet: { id }, haiku: { id: `${id}-small` }, default: 'sonnet' },
    modelIdPrefixes: ['acme-'],
    roles: ['executor'],
    limits: { maxSessions: 6 },
    ...extra,
  };
}

// Runs main() on a profiles file with `main` and its fallback `fallback`, each on its own stand-in. `args` follow --profile main.
async function withPair({ mainAnswers, fallbackAnswers, fallbackWireApi, noFallback, args = [] }, check) {
  const tmp = makeTmp('probe-fallback-thinking-test-');
  const mainServer = await fakeMessages(mainAnswers);
  const fallbackServer = await fakeMessages(fallbackAnswers);
  try {
    const keyFile = fakeKeyFile(tmp.dir);
    const fallbackProfile = profileOf(fallbackServer.url, keyFile, 'acme-large-b', join(tmp.dir, 'state-fallback'), { accountPool: { enabled: true } });
    if (fallbackWireApi) {
      for (const tier of ['opus', 'sonnet', 'haiku']) fallbackProfile.models[tier] = { ...fallbackProfile.models[tier], wireApi: fallbackWireApi };
    }
    const mainProfile = profileOf(mainServer.url, keyFile, 'acme-large', join(tmp.dir, 'state-main'), {
      accountPool: noFallback ? { enabled: true } : { enabled: true, fallbackProfile: 'fallback' },
    });
    const file = join(tmp.dir, 'providers.jsonc');
    const profiles = { main: mainProfile, fallback: fallbackProfile };
    writeFileSync(file, `${JSON.stringify({ defaultProfile: 'main', profiles }, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(tmp.dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file };
    const out = [];
    const err = [];
    const code = await main(['--profile', 'main', ...args], env, (line) => out.push(line), (line) => err.push(line));
    return check({ code, out: out.join('\n'), err: err.join('\n'), mainServer, fallbackServer });
  } finally {
    await mainServer.close();
    await fallbackServer.close();
    tmp.cleanup();
  }
}

const sent = (...servers) => servers.reduce((total, server) => total + server.requests.length, 0);

describe('probe-fallback-thinking.cjs', () => {
  it('without --yes it names the planned calls and the hosts, and sends nothing', async () => {
    await withPair({}, ({ code, out, mainServer, fallbackServer }) => {
      expect(code).toBe(0);
      expect(out).toContain(`main profile main at 127.0.0.1:${new URL(mainServer.url).port}`);
      expect(out).toContain(`fallback profile fallback at 127.0.0.1:${new URL(fallbackServer.url).port}`);
      expect(out).toContain('6 calls at most');
      expect(out).toContain('nothing sent');
      expect(sent(mainServer, fallbackServer)).toBe(0);
    });
  });

  it('with --yes both directions are accepted: six calls, usage of each, and the key is never printed', async () => {
    await withPair({ args: ['--yes'] }, ({ code, out, err, mainServer, fallbackServer }) => {
      expect(code).toBe(0);
      expect(err).toBe('');
      expect(out).toContain('main -> fallback: accepted (control answered)');
      expect(out).toContain('fallback -> main: accepted (control answered)');
      expect(out).toContain('input_tokens=21 output_tokens=77');
      expect(sent(mainServer, fallbackServer)).toBe(6);
      expect(out).not.toContain(PLACEHOLDER_KEY);
      expect(mainServer.requests[0].authorization).toBe(`Bearer ${PLACEHOLDER_KEY}`);
    });
  });

  it('keeps every call small and sets the thinking budget in each one', async () => {
    await withPair({ args: ['--yes'] }, ({ mainServer, fallbackServer }) => {
      for (const request of [...mainServer.requests, ...fallbackServer.requests]) {
        expect(request.url).toBe('/v1/messages');
        expect(request.body.max_tokens).toBe(1280);
        expect(request.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
      }
    });
  });

  it('a 400 on the replay with the control answered is refused, and only the error type is printed', async () => {
    await withPair({ mainAnswers: { replay: 400 }, fallbackAnswers: { replay: 400 }, args: ['--yes'] }, ({ code, out }) => {
      expect(code).toBe(0);
      expect(out).toContain('main -> fallback: refused (replay http 400 invalid_request_error; control answered)');
      expect(out).toContain('fallback -> main: refused (replay http 400 invalid_request_error; control answered)');
      expect(out).not.toContain('upstream text that must not be printed');
    });
  });

  it('a failing control gives inconclusive, not refused', async () => {
    await withPair({ fallbackAnswers: { replay: 400, control: 500, errorType: 'api_error' }, args: ['--yes'] }, ({ out }) => {
      expect(out).toContain('main -> fallback: inconclusive (control: http 500 api_error; replay: http 400 api_error)');
    });
  });

  it('a limit of three sends three calls, and the second direction is inconclusive without its thinking answer', async () => {
    await withPair({ args: ['--limit', '3', '--yes'] }, ({ code, out, mainServer, fallbackServer }) => {
      expect(code).toBe(0);
      expect(mainServer.requests.length).toBe(1);
      expect(fallbackServer.requests.length).toBe(2);
      expect(out).toContain('fallback -> main: inconclusive (no answer with a thinking block: not sent: --limit reached)');
    });
  });

  it('an answer without a signed thinking block is inconclusive, and no replay is sent for it', async () => {
    await withPair({ mainAnswers: { unsigned: true }, fallbackAnswers: { unsigned: true }, args: ['--yes'] }, ({ out, mainServer, fallbackServer }) => {
      expect(out).toContain('main -> fallback: inconclusive (the answer has no signed thinking block)');
      expect(out).toContain('fallback -> main: inconclusive (the answer has no signed thinking block)');
      expect(sent(mainServer, fallbackServer)).toBe(2);
    });
  });

  it('a translated profile is refused with exit 2, and no call is sent', async () => {
    await withPair({ fallbackWireApi: 'chat-completions', args: ['--yes'] }, ({ code, err, mainServer, fallbackServer }) => {
      expect(code).toBe(2);
      expect(err).toContain('translates its models');
      expect(sent(mainServer, fallbackServer)).toBe(0);
    });
  });

  it('a profile without a fallbackProfile is refused with exit 2', async () => {
    await withPair({ noFallback: true, args: ['--yes'] }, ({ code, err, mainServer }) => {
      expect(code).toBe(2);
      expect(err).toContain('has no accountPool.fallbackProfile');
      expect(mainServer.requests.length).toBe(0);
    });
  });

  it('a limit outside 1 to 6 is refused with exit 2 and no call is sent', async () => {
    for (const limit of ['0', '7', 'many']) {
      await withPair({ args: ['--limit', limit, '--yes'] }, ({ code, err, mainServer, fallbackServer }) => {
        expect(code).toBe(2);
        expect(err).toContain('--limit expects a whole number from 1 to 6');
        expect(sent(mainServer, fallbackServer)).toBe(0);
      });
    }
  });
});
