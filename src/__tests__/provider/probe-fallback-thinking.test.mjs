/* global Buffer, process */
// Owner probe of the fallback route with thinking blocks (scripts/provider/probe-fallback-thinking.cjs). Every provider is a local
// stand-in on 127.0.0.1: nothing reaches a real provider, and the keys are placeholders that must never be printed.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { URL } from 'node:url';
import { PLACEHOLDER_KEY, fakeKeyFile, makeTmp } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const { main } = require('../../../scripts/provider/probe-fallback-thinking.cjs');

const FIRST_KEY = 'FIRST-KEY-0123456789';
const SECOND_KEY = 'SECOND-KEY-0123456789';

// A Messages stand-in. The kind of a request follows its history: one user message asks for the thinking answer, a thinking block in
// the history is the replay, and a history without one is the control. An answer per kind is a status code, 'drop' (the connection is
// closed before any answer) or 'garbage' (a 200 whose body is no Messages answer). Error answers carry `errorType` and a message that
// must never be printed.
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
      const answer = answers[kind] ?? 200;
      if (answer === 'drop') {
        req.socket.destroy();
        return;
      }
      if (answer === 'garbage') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not a Messages answer</html>');
        return;
      }
      let json;
      if (answer !== 200) {
        json = { type: 'error', error: { type: answers.errorType ?? 'invalid_request_error', message: 'upstream text that must not be printed' } };
      } else if (kind === 'source') {
        const thinking = answers.noThinking ? [] : [{ type: 'thinking', thinking: 'private reasoning', signature: answers.unsigned ? '' : 'SIG-TEST' }];
        json = {
          type: 'message',
          content: [...thinking, { type: 'text', text: '2' }],
          usage: { input_tokens: 21, output_tokens: 77 },
        };
      } else {
        json = { type: 'message', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 30, output_tokens: 2 } };
      }
      res.writeHead(answer, { 'content-type': 'application/json' });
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
// twoAccounts gives main two accounts (first, then second); without it main has the single placeholder key. mainId and fallbackId are
// the model ids of each profile (all tiers); mainExtra is merged into the main profile.
async function withPair({ mainAnswers = {}, fallbackAnswers = {}, fallbackWireApi, noFallback, twoAccounts, mainId = 'acme-large', fallbackId = 'acme-large-b', mainExtra = {}, args = [] }, check) {
  const tmp = makeTmp('probe-fallback-thinking-test-');
  const mainServer = await fakeMessages(mainAnswers);
  const fallbackServer = await fakeMessages(fallbackAnswers);
  try {
    const keyFile = fakeKeyFile(tmp.dir);
    const fallbackProfile = profileOf(fallbackServer.url, keyFile, fallbackId, join(tmp.dir, 'state-fallback'), { accountPool: { enabled: true } });
    if (fallbackWireApi) {
      for (const tier of ['opus', 'sonnet', 'haiku']) fallbackProfile.models[tier] = { ...fallbackProfile.models[tier], wireApi: fallbackWireApi };
    }
    const mainProfile = profileOf(mainServer.url, keyFile, mainId, join(tmp.dir, 'state-main'), {
      accountPool: noFallback ? { enabled: true } : { enabled: true, fallbackProfile: 'fallback' },
      ...mainExtra,
    });
    if (twoAccounts) {
      delete mainProfile.apiKey;
      mainProfile.accounts = [
        { id: 'first', label: 'first', type: 'api-key', key: { file: fakeKeyFile(join(tmp.dir, 'first'), FIRST_KEY) } },
        { id: 'second', label: 'second', type: 'api-key', key: { file: fakeKeyFile(join(tmp.dir, 'second'), SECOND_KEY) } },
      ];
    }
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

// The same answers from both stand-ins, so that both directions see them.
const bothSides = (answers) => ({ mainAnswers: answers, fallbackAnswers: answers });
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

  it('without --yes the plan names the thinking field of each call, and still sends nothing', async () => {
    await withPair({ mainId: 'claude-sonnet-5', fallbackId: 'claude-haiku-4-5-20251001' }, ({ code, out, mainServer, fallbackServer }) => {
      expect(code).toBe(0);
      expect(out).toContain('main -> fallback: answer claude-sonnet-5 with thinking {"type":"adaptive"}; replay and control claude-haiku-4-5-20251001 with thinking {"type":"enabled","budget_tokens":1024}');
      expect(out).toContain('fallback -> main: answer claude-haiku-4-5-20251001 with thinking {"type":"enabled","budget_tokens":1024}; replay and control claude-sonnet-5 with thinking {"type":"adaptive"}');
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

  it('sends adaptive thinking to a model that takes it and the budget form to a 4.5 model that takes only that, and every call stays small', async () => {
    await withPair({ mainId: 'claude-sonnet-5', fallbackId: 'claude-haiku-4-5-20251001', args: ['--yes'] }, ({ mainServer, fallbackServer }) => {
      expect(mainServer.requests.length).toBe(3);
      expect(fallbackServer.requests.length).toBe(3);
      for (const request of mainServer.requests) expect(request.body.thinking).toEqual({ type: 'adaptive' });
      for (const request of fallbackServer.requests) expect(request.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
      for (const request of [...mainServer.requests, ...fallbackServer.requests]) {
        expect(request.url).toBe('/v1/messages');
        expect(request.body.max_tokens).toBe(1280);
      }
    });
  });

  it('sends the budget form to Opus 4.5 on both sides', async () => {
    await withPair({ mainId: 'claude-opus-4-5-20251101', fallbackId: 'claude-opus-4-5-20251101', args: ['--yes'] }, ({ out, mainServer, fallbackServer }) => {
      expect(out).toContain('main -> fallback: accepted (control answered)');
      for (const request of [...mainServer.requests, ...fallbackServer.requests]) expect(request.body.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
    });
  });

  it('the thinking field of the profile extraBody wins over the form of its model, and the other extraBody fields still go', async () => {
    const mainExtra = { extraBody: { thinking: { type: 'adaptive', display: 'summarized' }, top_k: 20 } };
    await withPair({ mainId: 'claude-opus-4-5-20251101', mainExtra, args: ['--yes'] }, ({ mainServer, fallbackServer }) => {
      expect(mainServer.requests.length).toBe(3);
      for (const request of mainServer.requests) {
        expect(request.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
        expect(request.body.top_k).toBe(20);
      }
      for (const request of fallbackServer.requests) expect(request.body.thinking).toEqual({ type: 'adaptive' });
    });
  });

  it('a limit of one sends exactly one call, and the calls after it are not sent', async () => {
    await withPair({ args: ['--limit', '1', '--yes'] }, ({ code, out, mainServer, fallbackServer }) => {
      expect(code).toBe(0);
      expect(mainServer.requests.length).toBe(1);
      expect(sent(mainServer, fallbackServer)).toBe(1);
      expect(out).toContain('main -> fallback: inconclusive (control: not sent: --limit reached; replay: not sent: --limit reached)');
      expect(out).toContain('fallback -> main: inconclusive (no answer with a thinking block: not sent: --limit reached)');
    });
  });

  it('uses the first account of a profile and prints neither key', async () => {
    await withPair({ twoAccounts: true, args: ['--yes'] }, ({ out, mainServer }) => {
      expect(mainServer.requests.length).not.toBe(0);
      for (const request of mainServer.requests) expect(request.authorization).toBe(`Bearer ${FIRST_KEY}`);
      expect(out).not.toContain(FIRST_KEY);
      expect(out).not.toContain(SECOND_KEY);
    });
  });

  it('a 400 invalid_request_error on the replay with the control answered is refused, and only the error type is printed', async () => {
    await withPair({ ...bothSides({ replay: 400 }), args: ['--yes'] }, ({ code, out }) => {
      expect(code).toBe(0);
      expect(out).toContain('main -> fallback: refused (replay http 400 invalid_request_error; control answered)');
      expect(out).toContain('fallback -> main: refused (replay http 400 invalid_request_error; control answered)');
      expect(out).not.toContain('upstream text that must not be printed');
    });
  });

  it('a 422 invalid_request_error on the replay with the control answered is refused', async () => {
    await withPair({ ...bothSides({ replay: 422 }), args: ['--yes'] }, ({ out }) => {
      expect(out).toContain('main -> fallback: refused (replay http 422 invalid_request_error; control answered)');
    });
  });

  it('a replay answer other than 400 or 422 is inconclusive with its reason, never refused', async () => {
    const cases = [
      { status: 401, type: 'authentication_error' },
      { status: 403, type: 'permission_error' },
      { status: 404, type: 'not_found_error' },
      { status: 408, type: 'timeout_error' },
      { status: 429, type: 'rate_limit_error' },
      { status: 500, type: 'api_error' },
      { status: 529, type: 'overloaded_error' },
      { status: 400, type: 'api_error' },
    ];
    for (const { status, type } of cases) {
      await withPair({ ...bothSides({ replay: status, errorType: type }), args: ['--yes'] }, ({ out }) => {
        expect(out).toContain(`main -> fallback: inconclusive (replay: http ${status} ${type}; control answered)`);
        expect(out).toContain(`fallback -> main: inconclusive (replay: http ${status} ${type}; control answered)`);
        expect(out).not.toContain('refused');
      });
    }
  });

  it('a replay answered 529 is inconclusive, not refused', async () => {
    await withPair({ ...bothSides({ replay: 529, errorType: 'overloaded_error' }), args: ['--yes'] }, ({ out }) => {
      expect(out).toContain('main -> fallback: inconclusive (replay: http 529 overloaded_error; control answered)');
      expect(out).not.toContain('refused');
    });
  });

  it('a replay whose connection is dropped is inconclusive, not refused', async () => {
    await withPair({ ...bothSides({ replay: 'drop' }), args: ['--yes'] }, ({ out }) => {
      expect(out).toContain('main -> fallback: inconclusive (replay: no answer (transport error or timeout); control answered)');
      expect(out).toContain('fallback -> main: inconclusive (replay: no answer (transport error or timeout); control answered)');
      expect(out).not.toContain('refused');
    });
  });

  it('a replay with an unreadable 200 answer is inconclusive, not refused', async () => {
    await withPair({ ...bothSides({ replay: 'garbage' }), args: ['--yes'] }, ({ out }) => {
      expect(out).toContain('main -> fallback: inconclusive (replay: http 200, the answer is not a Messages answer; control answered)');
      expect(out).not.toContain('refused');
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

  it('an answer without a thinking block says so, and no replay is sent for it', async () => {
    await withPair({ ...bothSides({ noThinking: true }), args: ['--yes'] }, ({ out, mainServer, fallbackServer }) => {
      expect(out).toContain('main -> fallback: inconclusive (the first answer has no thinking block: nothing to replay)');
      expect(out).toContain('fallback -> main: inconclusive (the first answer has no thinking block: nothing to replay)');
      expect(sent(mainServer, fallbackServer)).toBe(2);
    });
  });

  it('an answer whose thinking block has no signature is inconclusive, and no replay is sent for it', async () => {
    await withPair({ mainAnswers: { unsigned: true }, fallbackAnswers: { unsigned: true }, args: ['--yes'] }, ({ out, mainServer, fallbackServer }) => {
      expect(out).toContain("main -> fallback: inconclusive (the first answer's thinking block has no signature)");
      expect(out).toContain("fallback -> main: inconclusive (the first answer's thinking block has no signature)");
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

  it('--help prints the usage and the first-account rule, and sends nothing', async () => {
    for (const flag of ['--help', '-h']) {
      const out = [];
      const err = [];
      const code = await main([flag], {}, (line) => out.push(line), (line) => err.push(line));
      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(out.join('\n')).toContain('usage: probe-fallback-thinking.cjs');
      expect(out.join('\n')).toContain('the first account of each profile is used');
      expect(out.join('\n')).toContain('a history without a tool loop (no tool_use or tool_result block)');
    }
  });
});
