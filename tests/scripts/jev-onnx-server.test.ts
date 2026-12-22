// Local Jev decision server (`omc jev-onnx serve`): answers, the HTTP contract, the model catalog and the probe.
// The classifier is a fake in every test: no model file, no native runtime and no network is touched.
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { scoreOf } from '../../scripts/lib/jev-answers.mjs';
import { createClassifier, installRuntime, JevOnnxRuntimeError, JevOnnxUnsupportedModelError } from '../../scripts/lib/jev-onnx/classify.mjs';
import { answerFor, classifiedInput, instructionsText, questionLabels, JevOnnxInputError } from '../../scripts/lib/jev-onnx/answers.mjs';
import {
  DEFAULT_MODEL_ID,
  MODELS,
  downloadModel,
  exportInstructModel,
  exportScriptPathFor,
  findModel,
  onnxRootOf,
  verifyModel,
} from '../../scripts/lib/jev-onnx/models.mjs';
import { answerJevRequest, DEFAULT_MAX_CHARS, JEV_PATH, JevOnnxConfigError, MAX_QUESTIONS, startJevOnnxServer } from '../../scripts/jev-onnx-server.mjs';
import { JEV_POINTS, JEV_POINT_NAMES } from '../../scripts/lib/jev-points.mjs';
import { serializeQuestions } from '../../scripts/jev-resolve.mjs';
// The compaction batch size and the question shapes the removed hooks module sent. The server answers
// any question set of these shapes; the texts are the wording the module sent.
const BATCH = 40;
const COMPACTION_MAIN = {
  instructions:
    "How much will the tool result described under this question's name in state.results still be needed for further work on the user's task (state.task)? " +
    'Judge whether further work will use it, not whether it was needed before.',
  criteria: [
    'Not needed: the work it served is finished, or the result is easy to reproduce (a file listing, repository status, a write confirmation, a result repeated later).',
    'Probably not needed: background from which further work needs at most a conclusion already written in the conversation.',
    'May be useful: details that further work may come back to.',
    'Needed: data that further work relies on and that is nowhere else in the conversation (file contents before an edit, numbers for later calculations, findings, an error to fix).',
  ],
};
const COMPACTION_NAMED = {
  question: "How much will the tool result `results.<NAME>` still be needed for further work on the user's task (`task`)?",
  compare: ['`results.<NAME>`', '`task`'],
  focus: 'Judge whether further work will use it, not whether it was needed before.',
  criteria: COMPACTION_MAIN.criteria.map((what) => ({ what })),
};
const COMPACTION_BLOCK = {
  question:
    "Is the block still needed word for word for further work on the owner's tasks? What the owner asked for and decided in their messages is the direction of the agent's work. There is no task list in the state: open tasks are inferred from the owner's messages (`task` holds only the latest of them, earlier ones are among the blocks). `budget` is a signal of the size of the conversation against its limit, not an order to lower levels.",
  focus: 'Judge the effect on further work if only a trace and a file were left of the block. The rules of judging are in `block_rules`.',
  levels: [
    'Not needed: it concerns a finished task or none; only a trace with the file stays (the length, no start of the text).',
    'Probably not needed: it concerns a finished, abandoned or no task; the start (60 characters), the length and the file stay.',
    'May be useful: work on an open task may come back to its details; the block stays word for word.',
    'Needed word for word: without its literal text an open task cannot be finished; the block stays word for word.',
  ],
  sharedInstructionsTemplate: 'Rate the block `blocks.<NAME>` by the question and the levels in `block_assessment`.',
};
const COMPACTION_PASTES = {
  pasted: {
    type: 'noul',
    instructions:
      'Is state.fragment.text entirely text that the user pasted from elsewhere (an answer of another AI, a document, a log, the output of a command), with no part of it written by the user themselves: no instruction to the assistant, decision, answer, opinion, comment, question, note, draft or message of their own?',
    criteria: {
      true: "Everything in it is pasted material; nothing in it is the user's own writing.",
      false: 'The user wrote at least a part of it (even one sentence or a comment between quotations), or it cannot be told.',
    },
  },
};
// The score question of one result: plain, or named in the endpoint's documented shape (`<NAME>` is the result's key).
function compactionScoreQuestion(name: string, named: boolean) {
  if (!named) return { type: 'score', instructions: COMPACTION_MAIN.instructions, criteria: COMPACTION_MAIN.criteria };
  return {
    type: 'score',
    instructions: {
      question: COMPACTION_NAMED.question.replaceAll('<NAME>', name),
      compare: COMPACTION_NAMED.compare.map((text) => text.replaceAll('<NAME>', name)),
      focus: COMPACTION_NAMED.focus,
    },
    criteria: COMPACTION_NAMED.criteria,
  };
}
// The question about one block: full (the block and the task in backticks) or shared (the wording once, the level names as criteria).
function compactionBlockQuestion(name: string, mode: 'full' | 'shared' = 'full') {
  if (mode === 'shared') {
    return {
      type: 'score',
      instructions: COMPACTION_BLOCK.sharedInstructionsTemplate.replaceAll('<NAME>', name),
      criteria: COMPACTION_BLOCK.levels.map((what) => what.split(':')[0]),
    };
  }
  return {
    type: 'score',
    instructions: {
      question: COMPACTION_BLOCK.question.replace('the block', `the block \`blocks.${name}\``),
      compare: [`\`blocks.${name}\``, '`task`'],
      focus: COMPACTION_BLOCK.focus,
    },
    criteria: COMPACTION_BLOCK.levels.map((what) => ({ what })),
  };
}
import { jevOnnxDownloadCommand, jevOnnxModelsCommand, jevOnnxProbeCommand, jevOnnxServeCommand, jevOnnxVerifyCommand } from '../../src/cli/commands/jev-onnx.js';
import { formatProbe, parseExamples, runProbe } from '../../scripts/lib/jev-onnx/probe.mjs';
import { JevClientError, queryJev, validateJevResponse } from '../../src/hooks/jev/client.js';

/** A classifier answer for a state that the classifier read whole. */
const whole = (probabilities: number[]) => ({ probabilities, truncated: false });

describe('answers of the local decision server', () => {
  it('answers a choice with the most probable criterion name, its probabilities and its confidence', () => {
    const question = { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } };
    expect(questionLabels(question)).toEqual({ type: 'choice', keys: ['small', 'large'], labels: ['tiny change', 'big change'] });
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

  it('scores a noul with no criteria on yes and no, the question being its rubric', () => {
    expect(questionLabels({ type: 'noul', criteria: {} }).labels).toEqual(['yes', 'no']);
    expect(answerFor({ type: 'noul', criteria: {} }, [0.9, 0.1])).toEqual({ type: 'noul', noul: 0.9 });
  });

  it('reads the {what} criteria of a score and the criterion descriptions of a choice as labels', () => {
    expect(questionLabels({ type: 'score', criteria: [{ what: 'low' }, { what: 'high' }] }).labels).toEqual(['low', 'high']);
    expect(questionLabels({ type: 'choice', criteria: { a: 'the first rubric', b: 'the second rubric' } }).labels)
      .toEqual(['the first rubric', 'the second rubric']);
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

  it('keeps the instructions whole and cuts the state to the character limit', () => {
    expect(classifiedInput('Rubric.', { task: 'fix typo' }, 1000))
      .toEqual({ instructions: 'Rubric.', state: '{"task":"fix typo"}', truncated: false });
    expect(classifiedInput('', 'abcdefgh', 3)).toEqual({ instructions: '', state: 'abc', truncated: true });
    expect(classifiedInput(undefined, null, 100)).toEqual({ instructions: '', state: 'null', truncated: false });
  });

  it('marks an answer truncated when the state was cut to maxChars or by the classifier, and only then', async () => {
    const size = { size: { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } } };
    const answer = async (state: unknown, maxChars: number, truncated: boolean) => {
      const classify = async () => ({ probabilities: [0.8, 0.2], truncated });
      return (await answerJevRequest({ state, questions: size }, { classify, models: ['gliclass-edge-v3.0'], maxChars })).answers.size;
    };
    expect(await answer({ task: 'fix typo' }, 1000, false)).not.toHaveProperty('truncated');
    expect(await answer('x'.repeat(50), 10, false)).toMatchObject({ type: 'choice', choice: 'small', truncated: true });
    expect(await answer({ task: 'fix typo' }, 1000, true)).toMatchObject({ type: 'choice', truncated: true });
  });

  it('gives a truncated score no score, and the same answer unmarked a score', () => {
    const score = { type: 'score', score: 2, confidence: 0.5 };
    // scoreOf needs the score range; 0..3 is the four-level scale the removed compaction helper read.
    expect(scoreOf(score, 0, 3)).toBeDefined();
    expect(scoreOf({ ...score, truncated: true }, 0, 3)).toBeUndefined();
  });
});

describe('the question shapes the senders really send', () => {
  /** Every question set the registry defines, with the path it belongs to, and the compaction questions copied from the removed hooks module. */
  function sentSets(): { path: string; set: Record<string, unknown> }[] {
    const sets: { path: string; set: Record<string, unknown> }[] = [];
    for (const point of JEV_POINT_NAMES) {
      const variants = JEV_POINTS[point].variants as Record<string, { questionSets?: Record<string, unknown>[] }>;
      for (const [path, variant] of Object.entries(variants)) {
        for (const set of variant.questionSets ?? []) sets.push({ path: `${point}/${path}`, set });
      }
    }
    sets.push(
      { path: 'compaction/hook main', set: { r1: compactionScoreQuestion('r1', false) } },
      { path: 'compaction/hook main, named', set: { r1: compactionScoreQuestion('r1', true) } },
      { path: 'compaction/hook block, full', set: { b1: compactionBlockQuestion('b1', 'full') } },
      { path: 'compaction/hook block, shared', set: { b1: compactionBlockQuestion('b1', 'shared') } },
      { path: 'compaction/hook pastes', set: COMPACTION_PASTES },
      // The item question of F2, built inline in the hook: the block levels as its {what} criteria.
      { path: 'compaction/F2 item', set: { i1: { type: 'score', instructions: 'Rate the item.', criteria: COMPACTION_BLOCK.levels.map((what) => ({ what })) } } },
    );
    return sets;
  }

  it('answers every question set the registry and the compaction questions send, as they go out on the wire', async () => {
    const sets = sentSets();
    expect(sets.length).toBeGreaterThanOrEqual(15);
    const classify = async (_input: unknown, labels: string[]) => whole(labels.map(() => 1 / labels.length));
    const state = { task: 'fix typo', results: { r1: 'output' }, blocks: { b1: 'text' }, items: { i1: 'x' }, fragment: { text: 'pasted' } };
    for (const { path, set } of sets) {
      const names = Object.keys(serializeQuestions(set)).sort();
      const answered = await answerJevRequest({ state, questions: serializeQuestions(set) }, { classify, models: ['gliclass-edge-v3.0'], maxChars: DEFAULT_MAX_CHARS })
        .then((result) => Object.keys(result.answers).sort(), (error: Error) => `${path}: ${error.message}`);
      expect(answered, path).toEqual(names);
    }
  });

  it('classifies a choice against its descriptions, which carry its rubric, and keys the answer by the name', async () => {
    const set = JEV_POINTS['task-size'].variants.ts.questionSets[0] as { 'task-size': { criteria: Record<string, string> } };
    const seen: string[][] = [];
    const classify = async (_input: unknown, labels: string[]) => {
      seen.push(labels);
      return whole(labels.map(() => 1 / labels.length));
    };
    const result = await answerJevRequest({ state: { task: 'x' }, questions: set }, { classify, models: ['gliclass-edge-v3.0'], maxChars: DEFAULT_MAX_CHARS });
    expect(seen).toEqual([Object.values(set['task-size'].criteria)]);
    expect(seen[0][0]).toMatch(/^Single-file or few-line change/);
    expect(Object.keys((result.answers['task-size'] as { probabilities: object }).probabilities)).toEqual(['small', 'medium', 'large']);
  });
});

// The fake classifier: it gives the probabilities the test asks for, by the labels it is called with.
const fakeClassify = async (_input: unknown, labels: string[]) => {
  if (labels[0] === 'tiny change') return whole(labels.map((label) => (label === 'tiny change' ? 0.8 : 0.2)));
  if (labels[0] === 'The user asks for a change.') return whole([0.7, 0.3]);
  return whole([0, 0, 0.5, 0.5, 0]);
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
async function serve(classify: (input: unknown, labels: string[]) => Promise<{ probabilities: number[]; truncated: boolean }>): Promise<string> {
  server = await startJevOnnxServer({ port: 0, classify, models: ['gliclass-edge-v3.0'] });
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

  it('answers 422 when the classifier refuses an input it cannot fit, and keeps the detail of a failing classifier out of the body', async () => {
    const url = await serve(async () => {
      throw new JevOnnxInputError('the instructions and the criteria alone exceed the GLiClass 512-token limit');
    });
    const refused = await post(url, JSON.stringify(TASK_BODY));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: 'the instructions and the criteria alone exceed the GLiClass 512-token limit' });
    await stop();

    const failing = await serve(async () => {
      throw new Error('native crash at /secret/path');
    });
    const failed = await post(failing, JSON.stringify(TASK_BODY));
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('/secret/path');
  });

  it('answers a compaction batch of BATCH named questions with 200, and refuses one more with 422', async () => {
    expect(MAX_QUESTIONS).toBeGreaterThanOrEqual(BATCH);
    const batchOf = (count: number) => serializeQuestions(
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`r${index + 1}`, compactionScoreQuestion(`r${index + 1}`, true)])),
    );
    const url = await serve(async (_input, labels) => whole(labels.map(() => 1 / labels.length)));
    const batch = await post(url, JSON.stringify({ state: { task: 'fix typo' }, questions: batchOf(BATCH) }));
    expect(batch.status).toBe(200);
    expect(Object.keys((await batch.json() as { answers: object }).answers)).toHaveLength(BATCH);
    const over = await post(url, JSON.stringify({ state: { task: 'fix typo' }, questions: batchOf(MAX_QUESTIONS + 1) }));
    expect(over.status).toBe(422);
    expect(await over.json()).toEqual({ error: `a request needs 1-${MAX_QUESTIONS} questions, got ${MAX_QUESTIONS + 1}` });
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
    const url = await serve(async (_text, labels) => whole(labels.map((label) => (label === 'small' ? 0.8 : 0.2))));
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

const SIZE_QUESTION = { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } };

/** A request sent with the given headers, whatever they say (fetch would not send a Host header of its own choice). */
function rawPost(url: string, headers: Record<string, string>, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers: { 'Content-Length': String(Buffer.byteLength(body)), ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('the local decision server refuses what a page on another site or a dropped client sends', () => {
  it('refuses a Host that is not a loopback address, and a body that is not application/json', async () => {
    const url = await serve(fakeClassify);
    const body = JSON.stringify(TASK_BODY);
    const port = (server!.address() as AddressInfo).port;
    expect(await rawPost(url, { 'Content-Type': 'application/json', Host: 'attacker.example' }, body)).toBe(403);
    expect(await rawPost(url, { 'Content-Type': 'application/json', Host: `localhost:${port}` }, body)).toBe(403);
    expect(await rawPost(url, { 'Content-Type': 'text/plain', Host: `127.0.0.1:${port}` }, body)).toBe(415);
    expect(await rawPost(url, { 'Content-Type': 'application/json; charset=utf-8', Host: `127.0.0.1:${port}` }, body)).toBe(200);
    expect(await rawPost(url, { 'Content-Type': 'application/json', Host: `[::1]:${port}` }, body)).toBe(200);
  });

  it('answers 503 once 8 requests are in flight, and answers the held ones when they finish', async () => {
    // The server's cap on requests in flight (MAX_PENDING): one more than this gets 503.
    const MAX_PENDING = 8;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    const url = await serve(async () => {
      entered++;
      await gate;
      return whole([0.8, 0.2]);
    });
    const body = JSON.stringify({ state: { task: 'x' }, questions: { size: SIZE_QUESTION } });
    const held = Array.from({ length: MAX_PENDING }, () => post(url, body));
    await vi.waitFor(() => expect(entered).toBe(MAX_PENDING));
    expect((await post(url, body)).status).toBe(503);
    release();
    for (const response of await Promise.all(held)) expect(response.status).toBe(200);
  });

  it('stops a batch after the current question when its client goes away', async () => {
    let calls = 0;
    let client: ClientRequest | undefined;
    const url = await serve(async () => {
      calls++;
      if (calls === 1) {
        client!.destroy();
        // The server sees the closed connection while this question is still being classified.
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return whole([0.8, 0.2]);
    });
    const body = JSON.stringify({ state: { task: 'x' }, questions: { a: SIZE_QUESTION, b: SIZE_QUESTION, c: SIZE_QUESTION } });
    const req = httpRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) } });
    req.on('error', () => {});
    client = req;
    req.end(body);
    await vi.waitFor(() => expect(calls).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toBe(1);
  });
});

const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');
const REVISION = 'a'.repeat(40);

/** A hub model with the given files; its pins are the bytes of the texts given. */
function testModel(files: Array<{ name: string; text: string }>) {
  return {
    id: 'test-model',
    name: 'Test model',
    family: 'gliclass' as const,
    maxTokens: 512,
    source: {
      kind: 'hub' as const,
      repository: 'owner/test',
      revision: REVISION,
      files: files.map(({ name, text }) => ({
        name,
        path: `onnx/${name}`,
        bytes: Buffer.byteLength(text),
        sha256: sha256Of(text),
      })),
    },
  };
}

describe('the model catalog', () => {
  it('pins every hub file to a 40-character revision, a size and a SHA-256, with a unique id per model', () => {
    const ids = MODELS.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEFAULT_MODEL_ID).toBe('gliclass-edge-v3.0');
    for (const model of MODELS) {
      expect(model.source.revision, model.id).toMatch(/^[a-f0-9]{40}$/);
      if (model.source.kind === 'hub') {
        expect(model.source.files.map((file) => file.name), model.id).toContain('model.onnx');
        for (const file of model.source.files) {
          expect(file.sha256, `${model.id}/${file.name}`).toMatch(/^[a-f0-9]{64}$/);
          expect(file.bytes, `${model.id}/${file.name}`).toBeGreaterThan(0);
        }
      }
    }
    expect(findModel('gliner2.5-small-v1')).toBeUndefined();
    expect(findModel('gliclass-instruct-edge-v1.0')?.source.kind).toBe('local-export');
    expect(findModel('no-such-model')).toBeUndefined();
  });
});

describe('model files: verify, download and export', () => {
  let root: string;
  let onnxRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jev-onnx-models-'));
    onnxRoot = onnxRootOf(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function placeFiles(model: ReturnType<typeof testModel>, texts: Record<string, string>): string {
    const dir = join(onnxRoot, model.id);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(texts)) writeFileSync(join(dir, name), text);
    return dir;
  }

  it('verifies files whose size and SHA-256 match, and names the one that differs', async () => {
    const model = testModel([{ name: 'model.onnx', text: 'abcd' }, { name: 'tokenizer.json', text: '{}' }]);
    const dir = placeFiles(model, { 'model.onnx': 'abcd', 'tokenizer.json': '{}' });
    await expect(verifyModel(onnxRoot, model)).resolves.toEqual(['model.onnx', 'tokenizer.json']);
    writeFileSync(join(dir, 'model.onnx'), 'abce');
    await expect(verifyModel(onnxRoot, model)).rejects.toThrow(/model\.onnx does not match its pinned SHA-256/);
  });

  it('refuses a special file (a FIFO) without waiting for a writer', async () => {
    const model = testModel([{ name: 'model.onnx', text: 'abcd' }]);
    const dir = join(onnxRoot, model.id);
    mkdirSync(dir, { recursive: true });
    execFileSync('mkfifo', [join(dir, 'model.onnx')]);
    await expect(verifyModel(onnxRoot, model)).rejects.toThrow(/model\.onnx is not a regular file/);
  }, 5000);

  it('verify command exits 1 and names the missing file; an unknown model exits 2', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(await jevOnnxVerifyCommand('gliclass-edge-v3.0', { omcRoot: root, io })).toBe(1);
    expect(lines.join('\n')).toMatch(/model\.onnx is missing/);
    expect(await jevOnnxVerifyCommand('no-such-model', { omcRoot: root, io })).toBe(2);
  });

  it('downloads each file from its pinned revision and verifies it', async () => {
    const model = testModel([{ name: 'model.onnx', text: 'abcd' }, { name: 'tokenizer.json', text: '{}' }]);
    const requested: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(String(url).endsWith('model.onnx') ? 'abcd' : '{}', { status: 200 });
    }) as typeof fetch;
    await downloadModel(onnxRoot, model, { fetchFn });
    expect(requested).toEqual([
      `https://huggingface.co/owner/test/resolve/${REVISION}/onnx/model.onnx`,
      `https://huggingface.co/owner/test/resolve/${REVISION}/onnx/tokenizer.json`,
    ]);
    await expect(verifyModel(onnxRoot, model)).resolves.toHaveLength(2);
  });

  it('keeps nothing when a download fails its pin, and never overwrites a file that differs', async () => {
    const model = testModel([{ name: 'model.onnx', text: 'abcd' }]);
    const dir = join(onnxRoot, model.id);
    await expect(downloadModel(onnxRoot, model, { fetchFn: async () => new Response('abce') }))
      .rejects.toThrow(/model\.onnx does not match its pinned size or SHA-256/);
    expect(existsSync(join(dir, 'model.onnx'))).toBe(false);
    expect(readdirSync(dir).filter((name) => name.endsWith('.partial'))).toEqual([]);

    placeFiles(model, { 'model.onnx': 'zzzz' });
    let fetched = false;
    await expect(downloadModel(onnxRoot, model, { fetchFn: async () => { fetched = true; return new Response('abcd'); } }))
      .rejects.toThrow(/model\.onnx does not match/);
    expect(fetched).toBe(false);
    expect(readFileSync(join(dir, 'model.onnx'), 'utf8')).toBe('zzzz');
  });

  it('refuses to download a local export and hands the export to the Python helper with its arguments', async () => {
    const instruct = findModel('gliclass-instruct-edge-v1.0')!;
    const io = { out: () => {}, err: (_line: string) => {} };
    expect(await jevOnnxDownloadCommand('gliclass-instruct-edge-v1.0', { omcRoot: root, io })).toBe(2);
    await expect(downloadModel(onnxRoot, instruct, { fetchFn: async () => new Response('x') })).rejects.toThrow(/local export/);

    const calls: string[][] = [];
    const spawnFn = (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { status: 1, stderr: 'Source model.safetensors does not match the official checkpoint' };
    };
    await expect(exportInstructModel(onnxRoot, instruct, { source: '/checkpoint', python: 'python3', spawnFn }))
      .rejects.toThrow(/does not match the official checkpoint/);
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(['python3', expect.stringMatching(/export-gliclass-instruct\.py$/)]);
    expect(calls[0].slice(2)).toEqual(['--model', 'edge', '--source', '/checkpoint', '--output', join(onnxRoot, instruct.id)]);
  });
});

describe('the Python export helper path', () => {
  it('resolves next to the model module in the source tree', () => {
    expect(exportScriptPathFor('/repo/scripts/lib/jev-onnx/models.mjs'))
      .toBe('/repo/scripts/lib/jev-onnx/export-gliclass-instruct.py');
  });

  it('resolves to the same shipped helper from the CLI bundle bridge/cli.cjs', () => {
    expect(exportScriptPathFor('/repo/bridge/cli.cjs'))
      .toBe('/repo/scripts/lib/jev-onnx/export-gliclass-instruct.py');
  });

  it('points the bundled CLI at a helper file that exists in the package', () => {
    const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
    expect(existsSync(exportScriptPathFor(join(packageRoot, 'bridge', 'cli.cjs')))).toBe(true);
  });
});

describe('the classifier and the serve command', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jev-onnx-serve-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('installs the pinned runtime packages from inside the runtime directory, and reports a failed install', () => {
    const calls: { args: string[]; cwd: string }[] = [];
    const ok = (_command: string, args: string[], options: { cwd: string }) => {
      calls.push({ args, cwd: options.cwd });
      return { status: 0 };
    };
    const runtime = join(onnxRootOf(root), 'runtime');
    expect(installRuntime(onnxRootOf(root), { spawnFn: ok })).toBe(runtime);
    expect(calls[0].cwd).toBe(runtime);
    expect(calls[0].args).toEqual(expect.arrayContaining([
      '--prefix',
      '.',
      'onnxruntime-node@1.31.1',
      '@huggingface/tokenizers@0.2.0',
    ]));
    expect(() => installRuntime(onnxRootOf(root), { spawnFn: () => ({ status: 1 }) })).toThrow(JevOnnxRuntimeError);
  });

  it('keeps the runtime path out of the npm arguments when it has a space and an ampersand, so a shell cannot split it', () => {
    const spaced = join(root, 'Jane & Doe', 'omc');
    const calls: { args: string[]; cwd: string }[] = [];
    const runtime = installRuntime(onnxRootOf(spaced), {
      spawnFn: (_command: string, args: string[], options: { cwd: string }) => {
        calls.push({ args, cwd: options.cwd });
        return { status: 0 };
      },
    });
    expect(runtime).toBe(join(onnxRootOf(spaced), 'runtime'));
    expect(calls[0].cwd).toBe(runtime);
    expect(calls[0].args.join(' ')).not.toContain('Jane');
  });

  it('refuses an unknown model and out-of-range threads or loaded models', () => {
    const onnx = onnxRootOf(root);
    expect(() => createClassifier({ onnxRoot: onnx, models: ['gliner2.5-small-v1'] })).toThrow(/unknown model gliner2.5-small-v1/);
    expect(() => createClassifier({ onnxRoot: onnx, models: ['no-such-model'] })).toThrow(JevOnnxUnsupportedModelError);
    expect(() => createClassifier({ onnxRoot: onnx, models: ['gliclass-edge-v3.0'], threads: 9 })).toThrow(/threads/);
    expect(() => createClassifier({ onnxRoot: onnx, models: ['gliclass-edge-v3.0'], maxLoaded: 6 })).toThrow(/maxLoaded/);
    expect(() => createClassifier({ onnxRoot: onnx, models: [] })).toThrow(/at least one model/);
  });

  it('reports a missing runtime at warm-up, before any file is read', async () => {
    const classifier = createClassifier({ onnxRoot: onnxRootOf(root), models: [DEFAULT_MODEL_ID] });
    await expect(classifier.warm()).rejects.toThrow(JevOnnxRuntimeError);
    expect(() => classifier.classify('text', ['a', 'b'], 'other-model')).toThrow(/not served/);
  });

  it('serve is off without OMC_JEV_ONNX=1, and each refused setting, host, model or missing runtime exits 2 with its own message', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const refuse = async (host: string, env: Record<string, string>, models: string[] = []) => {
      const lines: string[] = [];
      const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
      const code = await jevOnnxServeCommand({ host, port: 0, models, omcRoot: root, env, io });
      return { code, text: lines.join('\n') };
    };
    const on = { OMC_JEV_ONNX: '1' };
    const refusals: Array<[string, () => Promise<{ code: number; text: string }>, RegExp]> = [
      ['the switch off', () => refuse('127.0.0.1', {}), /omc jev-onnx serve is off: set OMC_JEV_ONNX=1/],
      ['a non-loopback host', () => refuse('0.0.0.0', on), /host must be a loopback address \(127\.0\.0\.1 or ::1\), got "0\.0\.0\.0"/],
      ['threads over 8', () => refuse('127.0.0.1', { ...on, OMC_JEV_ONNX_THREADS: '9' }), /OMC_JEV_ONNX_THREADS must be an integer 1-8, got "9"/],
      ['loaded models over 5', () => refuse('127.0.0.1', { ...on, OMC_JEV_ONNX_MAX_LOADED: '6' }), /OMC_JEV_ONNX_MAX_LOADED must be an integer 1-5, got "6"/],
      ['zero characters', () => refuse('127.0.0.1', { ...on, OMC_JEV_ONNX_MAX_CHARS: '0' }), /OMC_JEV_ONNX_MAX_CHARS must be an integer 1-100000, got "0"/],
      ['an unknown model', () => refuse('127.0.0.1', on, ['no-such-model']), /unknown model no-such-model/],
      ['a missing runtime', () => refuse('127.0.0.1', on), /the ONNX runtime is not installed or cannot load/],
    ];
    try {
      for (const [name, call, message] of refusals) {
        const result = await call();
        expect(result.code, name).toBe(2);
        expect(result.text, name).toMatch(message);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('serve starts with its settings, answers a request, and stops on SIGINT with exit 0', async () => {
    const seen: Array<{ state: string; labels: string[] }> = [];
    const fake = {
      models: ['gliclass-edge-v3.0'],
      warm: async () => {},
      classify: async (input: { state: string }, labels: string[]) => {
        seen.push({ state: input.state, labels });
        return whole(labels.map(() => 1 / labels.length));
      },
      close: async () => {},
    };
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const running = jevOnnxServeCommand({
      host: '127.0.0.1',
      port: 0,
      models: [],
      omcRoot: root,
      env: { OMC_JEV_ONNX: '1', OMC_JEV_ONNX_MAX_CHARS: '20' },
      io,
      makeClassifier: () => fake as unknown as ReturnType<typeof createClassifier>,
    });
    await vi.waitFor(() => expect(lines.some((line) => line.startsWith('serving '))).toBe(true));
    const port = /127\.0\.0\.1:(\d+)/.exec(lines.find((line) => line.startsWith('serving ')) ?? '')?.[1];
    const response = await post(`http://127.0.0.1:${port}${JEV_PATH}`, JSON.stringify({
      state: 'x'.repeat(100),
      questions: { size: { type: 'choice', criteria: { small: 'tiny change', large: 'big change' } } },
    }));
    expect(response.status).toBe(200);
    const json = await response.json() as { answers: { size: { truncated?: boolean } } };
    // OMC_JEV_ONNX_MAX_CHARS reaches the server: the state is cut to 20 characters and the answer says so.
    expect(seen[0].state).toHaveLength(20);
    expect(json.answers.size.truncated).toBe(true);
    process.emit('SIGINT');
    expect(await running).toBe(0);
  });

  it('prints the model root that models and serve read, so a root of another repository is visible', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(jevOnnxModelsCommand({ omcRoot: root, io })).toBe(0);
    expect(lines).toContain(`onnx root: ${onnxRootOf(root)}`);

    const failing = { warm: async () => { throw new Error('no model'); } };
    const code = await jevOnnxServeCommand({
      host: '127.0.0.1',
      port: 0,
      models: [],
      omcRoot: root,
      env: { OMC_JEV_ONNX: '1' },
      io,
      makeClassifier: () => failing as unknown as ReturnType<typeof createClassifier>,
    });
    expect(code).toBe(1);
    expect(lines).toContain(`onnx root: ${onnxRootOf(root)}`);
  });

  it('prints a URL that parses and answers when served on the IPv6 loopback ::1', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const fake = {
      models: ['gliclass-edge-v3.0'],
      warm: async () => {},
      classify: async (_input: unknown, labels: string[]) => whole(labels.map(() => 1 / labels.length)),
      close: async () => {},
    };
    const running = jevOnnxServeCommand({
      host: '::1',
      port: 0,
      models: [],
      omcRoot: root,
      env: { OMC_JEV_ONNX: '1' },
      io,
      makeClassifier: () => fake as unknown as ReturnType<typeof createClassifier>,
    });
    await vi.waitFor(() => expect(lines.some((line) => line.startsWith('serving '))).toBe(true));
    const printed = /at (\S+) \(Ctrl\+C/.exec(lines.find((line) => line.startsWith('serving ')) ?? '')?.[1] ?? '';
    const url = new URL(printed);
    expect(url.hostname).toBe('[::1]');
    // A GET to the decision path is refused with 405: the request reached the server through the printed URL.
    expect((await fetch(url)).status).toBe(405);
    process.emit('SIGINT');
    expect(await running).toBe(0);
  });
});

describe('the probe', () => {
  it('measures accuracy on examples and reports the spread of the top probabilities', async () => {
    const examples = parseExamples([
      '{"text":"fix typo","labels":["small","large"],"expected":"small"}',
      '',
      '{"text":"rewrite module","labels":["small","large"],"expected":"large"}',
      '{"text":"rename variable","labels":["small","large"],"expected":"small"}',
      '{"text":"new feature","labels":["small","large"],"expected":"large"}',
    ].join('\n'));
    expect(examples).toHaveLength(4);
    // One pick per example: the last example is answered "small" where "large" is expected, so three of four hit.
    const picks = ['small', 'large', 'small', 'small'];
    const result = await runProbe({
      classify: async (_text, labels) => {
        const pick = picks.shift();
        return whole(labels.map((label) => (label === pick ? 0.8 : 0.2)));
      },
      examples,
      modelId: DEFAULT_MODEL_ID,
    });
    expect(result.hits).toBe(3);
    expect(result.accuracy).toBe(0.75);
    expect(formatProbe(result)).toMatch(/^accuracy 0\.75 \(3\/4\)/);
    expect(result.minTop).toBeCloseTo(0.8, 12);
    expect(result.maxTop).toBeCloseTo(0.8, 12);
  });

  it('counts the examples the classifier cut to its token limit, and prints the count only when there are some', async () => {
    const examples = parseExamples([
      '{"text":"a","labels":["x","y"],"expected":"x"}',
      '{"text":"b","labels":["x","y"],"expected":"y"}',
    ].join('\n'));
    const measure = (cut: (call: number) => boolean) => {
      let call = 0;
      return runProbe({
        classify: async (_input, labels) => {
          call++;
          return { probabilities: labels.map((label) => (label === 'x' ? 0.9 : 0.1)), truncated: cut(call) };
        },
        examples,
        modelId: DEFAULT_MODEL_ID,
      });
    };
    const cut = await measure((call) => call === 2);
    expect(cut.rows.map((row) => row.truncated)).toEqual([false, true]);
    expect(cut.truncated).toBe(1);
    expect(formatProbe(cut)).toMatch(/; 1\/2 examples were cut to the token limit$/);
    const uncut = await measure(() => false);
    expect(uncut.truncated).toBe(0);
    expect(formatProbe(uncut)).not.toMatch(/cut/);
  });

  it('refuses an examples file with a bad line, naming the line', () => {
    expect(() => parseExamples('{"text":"a","labels":["x","y"],"expected":"x"}\n{"text":"b","labels":["x"],"expected":"x"}'))
      .toThrow(/line 2: labels must be a list of at least two strings/);
    expect(() => parseExamples('{"text":"a","labels":["x","y"],"expected":"z"}')).toThrow(/expected must be one of its labels/);
    expect(() => parseExamples('\n\n')).toThrow(/has no examples/);
  });

  it('exits 2 for an unknown model or an examples file that is missing', async () => {
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(await jevOnnxProbeCommand('no-such-model', { examples: '/nonexistent.jsonl', io })).toBe(2);
    expect(await jevOnnxProbeCommand(DEFAULT_MODEL_ID, { examples: '/nonexistent/examples.jsonl', io })).toBe(2);
    expect(lines.join('\n')).toMatch(/cannot read the examples file/);
  });
});
