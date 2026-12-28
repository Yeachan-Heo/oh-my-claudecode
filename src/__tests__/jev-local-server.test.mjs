/* global fetch */
/**
 * The local Jev server (scripts/jev-local-server.mjs) against a fake OpenAI-compatible engine: a real HTTP server
 * on 127.0.0.1 that answers chat completions with scripted logprobs. No model, no network beyond loopback.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';

import { createJevLocalServer, JEV_LOCAL_PATH } from '../../scripts/jev-local-server.mjs';
import { validateJevResponse } from '../../scripts/jev-resolve.mjs';

const ROUTE = {
  type: 'choice',
  instructions: 'Which model fits the task?',
  criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' },
};
const SCALE = {
  type: 'score',
  criteria: { a: 'lowest', b: 'low', c: 'middle', d: 'high', e: 'highest' },
};
const DONE = { type: 'noul', instructions: 'Is the task complete?', criteria: { done: 'the work is finished' } };

/** Logprob entries as the engine returns them: { token, logprob } with the probability as exp(logprob). */
function topLogprobs(entries) {
  return entries.map(([token, p]) => ({ token, logprob: Math.log(p), bytes: null }));
}

/** A chat completion whose first output token carries the given top logprobs. */
function logprobReply(entries, content = '') {
  return {
    model: 'fake-engine',
    choices: [{
      message: { role: 'assistant', content },
      logprobs: { content: [{ token: content, logprob: Math.log(entries[0][1]), top_logprobs: topLogprobs(entries) }] },
    }],
  };
}

/** A chat completion without logprobs: the reply text alone. */
function plainReply(content) {
  return { model: 'fake-engine', choices: [{ message: { role: 'assistant', content }, logprobs: null }] };
}

let engine = null;
let engineUrl = '';
let engineHandler = null;
let engineRequests = [];
let server = null;
let base = '';
let logLines = [];

beforeEach(async () => {
  engineRequests = [];
  engineHandler = null;
  logLines = [];
  engine = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      engineRequests.push({ url: req.url, body });
      engineHandler(body, res);
    });
  });
  await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve));
  engineUrl = `http://127.0.0.1:${engine.address().port}/v1`;
  server = createJevLocalServer({
    backend: engineUrl,
    model: 'gemma3:1b',
    log: (line) => logLines.push(line),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}${JEV_LOCAL_PATH}`;
});

afterEach(async () => {
  // A silent engine leaves its request open: drop the connections so the servers close at once.
  engine.closeAllConnections();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => engine.close(resolve));
});

function jevPost(body) {
  return fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('jev-local-server answers', () => {
  it('maps the logprob of letter A to the first choice and keeps its probability', async () => {
    engineHandler = (_body, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(logprobReply([['A', 0.7], ['B', 0.2], ['C', 0.05]], 'A')));
    };
    const response = await jevPost({ state: { task: 'rename a variable' }, questions: { route: ROUTE }, model: 'jev-latest' });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(() => validateJevResponse(body)).not.toThrow();
    expect(body.answers.route.type).toBe('choice');
    expect(body.answers.route.choice).toBe('haiku');
    expect(body.answers.route.probabilities.haiku).toBeGreaterThanOrEqual(0.69);
    expect(body.answers.route.probabilities.haiku).toBeLessThanOrEqual(0.71);
    expect(body.model).toBe('gemma3:1b');
  });

  it('asks the engine for one token with logprobs and lists the criteria by letter', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['A', 1]], 'A')));
    await jevPost({ state: { task: 'x' }, questions: { route: ROUTE } });
    expect(engineRequests).toHaveLength(1);
    const [{ url, body }] = engineRequests;
    expect(url).toBe('/v1/chat/completions');
    expect(body).toMatchObject({ model: 'gemma3:1b', max_tokens: 1, logprobs: true, temperature: 0 });
    expect(body.messages.map((m) => m.content).join('\n')).toContain('A: simple');
    expect(body.messages.map((m) => m.content).join('\n')).toContain('C: complex');
  });

  it('takes the score as the expected digit over the logprobs of the digits, keyed by index', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['2', 0.5], ['3', 0.5]], '2')));
    const body = await (await jevPost({ state: { task: 'x' }, questions: { effort: SCALE } })).json();
    expect(body.answers.effort.type).toBe('score');
    expect(body.answers.effort.score).toBeCloseTo(2.5, 6);
    expect(body.answers.effort.probabilities).toMatchObject({ 2: 0.5, 3: 0.5 });
  });

  it('reads a noul answer as the probability of yes', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['yes', 0.8], ['no', 0.1]], 'yes')));
    const body = await (await jevPost({ state: { task: 'x' }, questions: { done: DONE } })).json();
    expect(body.answers.done.type).toBe('noul');
    expect(body.answers.done.noul).toBeCloseTo(0.8, 6);
  });

  it('keeps a noul answer within 0-1 when the spellings of yes add up to more than 1', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['yes', 0.7], ['Yes', 0.4]], 'yes')));
    const response = await jevPost({ state: { task: 'x' }, questions: { done: DONE } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(() => validateJevResponse(body)).not.toThrow();
    expect(body.answers.done.noul).toBe(1);
    expect(body.answers.done.confidence).toBeLessThanOrEqual(1);
  });

  it('without engine logprobs answers from the reply text at confidence 0.5, writes a log line, and claims no distribution', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(plainReply('B')));
    const body = await (await jevPost({ state: { task: 'x' }, questions: { route: ROUTE } })).json();
    expect(body.answers.route.choice).toBe('sonnet');
    expect(body.answers.route.confidence).toBe(0.5);
    expect(body.answers.route).not.toHaveProperty('probabilities');
    expect(logLines.join('\n')).toContain('no-logprobs');
  });

  it('without engine logprobs refuses an empty reply (502) instead of taking the first choice or score 0', async () => {
    for (const content of ['', '\n', '   ', null]) {
      engineHandler = (_body, res) => res.end(JSON.stringify(plainReply(content)));
      const choice = await jevPost({ state: { task: 'x' }, questions: { route: ROUTE } });
      expect(choice.status).toBe(502);
      const score = await jevPost({ state: { task: 'x' }, questions: { effort: SCALE } });
      expect(score.status).toBe(502);
    }
  });

  it('answers 504 when the engine stays silent past the per-question limit', async () => {
    engineHandler = () => {};
    const started = Date.now();
    const response = await jevPost({ state: { task: 'x' }, questions: { route: ROUTE } });
    const elapsed = Date.now() - started;
    expect(response.status).toBe(504);
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('jev-local-server renders object-form questions', () => {
  it('sends the question, compare and focus of object-form instructions and the {what} criteria as text', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['A', 1]], 'A')));
    const response = await jevPost({
      state: { task: 'x' },
      questions: {
        route: {
          type: 'choice',
          instructions: { question: 'Which model fits the task?', compare: ['`task`'], focus: 'Judge the effort.' },
          criteria: { haiku: { what: 'simple' }, opus: { what: 'complex' } },
        },
      },
    });
    expect(response.status).toBe(200);
    const sent = engineRequests.map((r) => r.body.messages.map((m) => m.content).join('\n')).join('\n');
    expect(sent).not.toContain('[object Object]');
    expect(sent).toContain('Which model fits the task?');
    expect(sent).toContain('Compare: `task`.');
    expect(sent).toContain('Judge the effort.');
    expect(sent).toContain('A: simple');
    expect(sent).toContain('B: complex');
  });

  it('lists the {what} entries of a score question by index', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['0', 1]], '0')));
    const response = await jevPost({
      state: { task: 'x' },
      questions: {
        effort: { type: 'score', instructions: { question: 'How much effort?' }, criteria: [{ what: 'low' }, { what: 'high' }] },
      },
    });
    expect(response.status).toBe(200);
    const sent = engineRequests.map((r) => r.body.messages.map((m) => m.content).join('\n')).join('\n');
    expect(sent).not.toContain('[object Object]');
    expect(sent).toContain('0: low');
    expect(sent).toContain('1: high');
  });
});

describe('jev-local-server refuses', () => {
  it('a Host header that is not the loopback address (DNS rebinding)', async () => {
    const { port } = server.address();
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: JEV_LOCAL_PATH,
        method: 'POST',
        headers: { Host: 'evil.example', 'Content-Type': 'application/json' },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify({ state: {}, questions: { route: ROUTE } }));
    });
    expect(status).toBe(403);
    expect(engineRequests).toHaveLength(0);
  });

  it('another path than the Jev path, and a method other than POST', async () => {
    expect((await fetch(`http://127.0.0.1:${server.address().port}/other`, { method: 'POST', body: '{}' })).status).toBe(404);
    const get = await fetch(base, { method: 'GET' });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });

  it('a body without a question of a known type', async () => {
    const response = await jevPost({ state: {}, questions: { route: { type: 'essay', criteria: {} } } });
    expect(response.status).toBe(400);
    expect(engineRequests).toHaveLength(0);
  });

  it('a body whose Content-Type is not application/json (a page cannot send that cross-origin without a preflight)', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['A', 1]], 'A')));
    const response = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ state: {}, questions: { route: ROUTE } }),
    });
    expect(response.status).toBe(415);
    expect(engineRequests).toHaveLength(0);
  });

  it('an instructions or a criterion that is not text, which the server cannot render', async () => {
    engineHandler = (_body, res) => res.end(JSON.stringify(logprobReply([['A', 1]], 'A')));
    const badInstructions = await jevPost({ state: {}, questions: { route: { ...ROUTE, instructions: { question: 42 } } } });
    const badCriterion = await jevPost({ state: {}, questions: { route: { ...ROUTE, criteria: { haiku: { what: 7 }, sonnet: 'standard' } } } });
    expect(badInstructions.status).toBe(400);
    expect(badCriterion.status).toBe(400);
    expect(engineRequests).toHaveLength(0);
  });

  it('a body that is not JSON', async () => {
    const response = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not json' });
    expect(response.status).toBe(400);
  });

  it('an engine redirect, which would carry the question to another host', async () => {
    let elsewhere = 0;
    const other = createHttpServer((_req, res) => {
      elsewhere += 1;
      res.end(JSON.stringify(logprobReply([['A', 1]], 'A')));
    });
    await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      engineHandler = (_body, res) => {
        res.writeHead(307, { Location: `http://127.0.0.1:${other.address().port}/v1/chat/completions` });
        res.end();
      };
      const response = await jevPost({ state: {}, questions: { route: ROUTE } });
      expect(response.status).toBe(502);
      expect(elsewhere).toBe(0);
    } finally {
      other.closeAllConnections();
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it('to start without an engine address', () => {
    expect(() => createJevLocalServer({ backend: '' })).toThrow(/backend/);
    expect(() => createJevLocalServer({ backend: 'ftp://127.0.0.1/' })).toThrow(/backend/);
  });
});
