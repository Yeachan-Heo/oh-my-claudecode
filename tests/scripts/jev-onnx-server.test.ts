// Local Jev decision server (`omc jev-onnx serve`): answers, the HTTP contract, the model catalog and the probe.
// The classifier is a fake in every test: no model file, no native runtime and no network is touched.
import { afterEach, describe, it, expect } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { answerFor, classifiedText, instructionsText, questionLabels, JevOnnxInputError } from '../../scripts/lib/jev-onnx/answers.mjs';
import { JEV_PATH, JevOnnxConfigError, startJevOnnxServer } from '../../scripts/jev-onnx-server.mjs';
import { JevClientError, queryJev, validateJevResponse } from '../../src/hooks/jev/client.js';

describe('answers of the local decision server', () => {
  it('answers a choice with the most probable criterion name, its probabilities and its confidence', () => {
    const question = { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } };
    expect(questionLabels(question).labels).toEqual(['small', 'large']);
    expect(answerFor(question, [0.8, 0.2])).toEqual({
      type: 'choice',
      choice: 'small',
      probabilities: { small: 0.8, large: 0.2 },
      confidence: 0.8,
    });
  });

  it('answers a noul with the probability of true', () => {
    const question = { type: 'noul', criteria: { true: 'The user asks for a change.', false: 'The user asks nothing.' } };
    expect(answerFor(question, [0.7, 0.3])).toEqual({ type: 'noul', noul: 0.7 });
  });

  it('answers a score with the expected zero-based index of the ordered criteria, on the scale scoreOf reads', () => {
    const question = {
      type: 'score',
      criteria: ['level 0', 'level 1', 'level 2', 'level 3', 'level 4'],
    };
    const answer = answerFor(question, [0, 0, 0.5, 0.5, 0]);
    expect(answer).toEqual({ type: 'score', score: 2.5, confidence: 0.5 });
    expect(scoreOf(answer, 0, 4)).toBe(2.5);
  });

  it('reads a score whose criteria are a map in declaration order', () => {
    const question = { type: 'score', criteria: { low: 'low level', high: 'high level' } };
    expect(questionLabels(question).labels).toEqual(['low level', 'high level']);
    expect(answerFor(question, [0.25, 0.75]).score).toBeCloseTo(0.75, 12);
  });

  it('rescales a distribution whose sum is off one, and rejects one that cannot be a distribution', () => {
    const question = { type: 'choice', criteria: { a: 'first', b: 'second' } };
    expect(answerFor(question, [2, 2]).probabilities).toEqual({ a: 0.5, b: 0.5 });
    expect(() => answerFor(question, [0, 0])).toThrow(/sum to zero/);
    expect(() => answerFor(question, [0.5, Number.NaN])).toThrow(/finite/);
    expect(() => answerFor(question, [1])).toThrow(/count/);
  });

  it('refuses a question it cannot score with an input error', () => {
    const refused: unknown[] = [
      null,
      { type: 'tags', criteria: { a: 'x', b: 'y' } },
      { type: 'choice', criteria: { only: 'one criterion' } },
      { type: 'choice', criteria: { a: '  ', b: 'second' } },
      { type: 'score', criteria: ['same', 'same'] },
      { type: 'noul', criteria: { true: 'yes' } },
      { type: 'noul', criteria: { true: 'yes', false: 'no', maybe: 'maybe' } },
    ];
    for (const question of refused) {
      expect(() => questionLabels(question), JSON.stringify(question)).toThrow(JevOnnxInputError);
    }
  });

  it('reads instructions as a text or as an object of question, compare and focus', () => {
    expect(instructionsText('Judge the task.')).toBe('Judge the task.');
    expect(instructionsText({ question: 'How big is it?', compare: ['small', 'large'], focus: 'Judge the diff.' }))
      .toBe('How big is it?\nCompare: small, large\nJudge the diff.');
    expect(instructionsText(undefined)).toBe('');
    expect(() => instructionsText({ question: 3 })).toThrow(JevOnnxInputError);
  });

  it('cuts the state to the limit and puts the instructions before it', () => {
    expect(classifiedText('Rubric.', { task: 'fix typo' }, 1000)).toBe('Rubric.\n{"task":"fix typo"}');
    expect(classifiedText('', 'abcdefgh', 3)).toBe('abc');
    expect(classifiedText(undefined, null, 100)).toBe('null');
  });
});

// The fake classifier: it gives the probabilities the test asks for, by the labels it is called with.
const fakeClassify = async (_text: string, labels: string[]): Promise<number[]> => {
  if (labels[0] === 'small') return labels.map((label) => (label === 'small' ? 0.8 : 0.2));
  if (labels[0] === 'The user asks for a change.') return [0.7, 0.3];
  return [0, 0, 0.5, 0.5, 0];
};

const TASK_BODY = {
  state: { task: 'fix typo' },
  questions: {
    size: {
      type: 'choice',
      instructions: { question: 'How big is the change?', compare: ['small', 'large'] },
      criteria: { small: 'tiny change', large: 'big change' },
    },
    q: { type: 'noul', criteria: { true: 'The user asks for a change.', false: 'The user asks nothing.' } },
    s: { type: 'score', criteria: ['level 0', 'level 1', 'level 2', 'level 3', 'level 4'] },
  },
  model: 'jev-latest',
};

let server: Server | undefined;

/** Close the running server and its keep-alive connections, so that close() does not wait for them. */
async function stop(): Promise<void> {
  if (!server) return;
  const running = server;
  server = undefined;
  running.closeAllConnections();
  await new Promise<void>((resolve) => running.close(() => resolve()));
}

afterEach(stop);

/** Start the server on a free loopback port and return the Jev endpoint URL. */
async function serve(classify: (text: string, labels: string[]) => Promise<number[]>): Promise<string> {
  server = await startJevOnnxServer({ port: 0, classify, modelId: 'gliclass-edge-v3.0' });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${JEV_PATH}`;
}

function post(url: string, body: string): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

describe('the local decision server over HTTP', () => {
  it('answers a Jev request with every question answered and a body the TypeScript client accepts', async () => {
    const url = await serve(fakeClassify);
    const response = await post(url, JSON.stringify(TASK_BODY));
    expect(response.status).toBe(200);
    const json = await response.json() as { answers: Record<string, Record<string, unknown>>; model: string };
    expect(json.answers.size).toEqual({
      type: 'choice',
      choice: 'small',
      probabilities: { small: 0.8, large: 0.2 },
      confidence: 0.8,
    });
    expect(json.answers.q.noul).toBe(0.7);
    expect(json.answers.s.score).toBe(2.5);
    expect(scoreOf(json.answers.s, 0, 4)).toBe(2.5);
    expect(json.model).toBe('gliclass-edge-v3.0');
    expect(() => validateJevResponse(json)).not.toThrow();
  });

  it('refuses another host, an oversized body, a failing classifier and an unsupported question', async () => {
    await expect(startJevOnnxServer({ host: '0.0.0.0', port: 0, classify: fakeClassify })).rejects.toThrow(JevOnnxConfigError);
    await expect(startJevOnnxServer({ host: 'localhost', port: 0, classify: fakeClassify })).rejects.toThrow(JevOnnxConfigError);

    const url = await serve(fakeClassify);
    const oversized = `{"state":"${'a'.repeat(300 * 1024)}","questions":{}}`;
    expect((await post(url, oversized)).status).toBe(413);
    expect((await post(url, JSON.stringify({ ...TASK_BODY, questions: { x: { type: 'tags', criteria: {} } } }))).status).toBe(422);
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(`http://127.0.0.1:${(server!.address() as AddressInfo).port}/other`)).status).toBe(404);

    await stop();
    const failing = await serve(async () => { throw new Error('model file is not loaded'); });
    const failed = await post(failing, JSON.stringify(TASK_BODY));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('model file');
  });

  it('makes the TypeScript client degrade on a failed classification, and sends no key to a loopback endpoint', async () => {
    const url = await serve(async () => { throw new Error('boom'); });
    await expect(queryJev({ task: 'fix typo' }, { size: { type: 'choice', criteria: { small: 'a', large: 'b' } } }, {
      endpoint: url,
      apiKey: null,
      timeoutMs: 5000,
    })).rejects.toBeInstanceOf(JevClientError);
  });

  it('sends a request to a loopback endpoint without an Authorization header even when a key is set', async () => {
    const url = await serve(async (_text, labels) => labels.map((label) => (label === 'small' ? 0.8 : 0.2)));
    const headers: Array<Record<string, string | string[] | undefined>> = [];
    server!.on('request', (req) => headers.push(req.headers));
    const result = await queryJev({ task: 'fix typo' }, { size: { type: 'choice', criteria: { small: 'tiny', large: 'big' } } }, {
      endpoint: url,
      apiKey: 'secret-key',
      timeoutMs: 5000,
    });
    expect(result.answers.size).toMatchObject({ type: 'choice', choice: 'small' });
    expect(headers).toHaveLength(1);
    expect(headers[0].authorization).toBeUndefined();
  });
});
