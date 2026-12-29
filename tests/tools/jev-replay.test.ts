import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decisionOf, endpointProblem, identityOf, isSameFile, outAliasProblem, parseArgs, requestHeaders, wireQuestions } from '../../tools/diagnostics/jev_replay.mjs'
import { LOOP_CONTINUATION_NOUL_YES_THRESHOLD } from '../../scripts/lib/jev-points.mjs';

// Tests for tools/diagnostics/jev_replay.mjs. Two stub endpoints run on 127.0.0.1 in this process; the tool runs as a CLI in a
// child process started with an async spawn (spawnSync would block the stubs). Synthetic log rows and a temp directory only.
const TOOLS = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tools', 'diagnostics');
const REPLAY = join(TOOLS, 'jev_replay.mjs');
const WILSON = join(TOOLS, 'wilson_threshold.mjs');

const KEY_A = 'replay-test-key-a-7f3c9d1e';
const KEY_B = 'replay-test-key-b-2b8a0c44';
const HEADER = 'result\tconfidence\tpoint\tjev_model';
const QUESTIONS = { route: { type: 'noul', instructions: 'Is the routing right?', criteria: { yes: 'the routing is right' } } };
/** The two question sets of loop-continuation as the hooks write them: the Noul call and the Score call of the same state. */
const NOUL_SET = { task_complete: { type: 'noul', instructions: 'Is the task complete?', criteria: {} } };
const SCORE_SET = {
  iteration_progress: {
    type: 'score',
    instructions: 'How much progress?',
    criteria: {
      no_progress: 'No progress',
      minor_progress: 'Minor progress',
      moderate_progress: 'Moderate progress',
      substantial_progress: 'Substantial progress',
    },
  },
};

let dir: string;
let questionsFile: string;
let fileCounter = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-replay-test-'));
  questionsFile = join(dir, 'questions.json');
  writeFileSync(questionsFile, JSON.stringify(QUESTIONS), 'utf8');
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A path in the test temp directory under a unique name; no file is created. */
function uniquePath(name: string): string {
  fileCounter += 1;
  return join(dir, `${fileCounter}-${name}`);
}

/** Writes a file into the test temp directory under a unique name and returns its path. */
function scratch(name: string, content: string): string {
  const file = uniquePath(name);
  writeFileSync(file, content, 'utf8');
  return file;
}

/** A shadow row as the hooks write it: an answered row with the served model. */
function row(state: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: '2026-12-07T10:00:00.000Z',
    point: 'model-routing',
    mode: 'shadow',
    state,
    answers: { route: { type: 'noul', noul: 0.9, confidence: 0.9 } },
    model: 'jev-2026-11-01',
    ...extra,
  };
}

/** A log file: one JSON line per row, a string is written as it is. */
function logFile(lines: Array<Record<string, unknown> | string>): string {
  return scratch('shadow.jsonl', lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
}

interface Reply {
  status?: number;
  body?: unknown;
  delayMs?: number;
  redirectTo?: string;
}

interface Seen {
  authorization: string | undefined;
  body: { state: unknown; questions: unknown; model: string };
}

interface Stub {
  url: string;
  seen: Seen[];
  close: () => Promise<void>;
}

let inFlight = 0;
let maxInFlight = 0;

/** A stub endpoint on 127.0.0.1; `reply` decides each answer from the state and the questions of the request. */
async function startStub(reply: (state: unknown, questions: unknown) => Reply): Promise<Stub> {
  const seen: Seen[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as Seen['body'];
      seen.push({ authorization: req.headers.authorization, body });
      const { status = 200, body: answer = {}, delayMs = 0, redirectTo } = reply(body.state, body.questions);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const timer = setTimeout(() => {
        timers.delete(timer);
        inFlight -= 1;
        res.writeHead(status, { 'content-type': 'application/json', ...(redirectTo === undefined ? {} : { location: redirectTo }) });
        res.end(JSON.stringify(answer));
      }, delayMs);
      timers.add(timer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    seen,
    close: () => new Promise<void>((resolve) => {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** The reply of a noul answer. */
function noulReply(noul: number, confidence: number, model: string): Reply {
  return { body: { answers: { route: { type: 'noul', noul, confidence } }, model } };
}

/** Endpoint A says yes to every row. */
const A_REPLY = (): Reply => noulReply(0.9, 0.95, 'stub-a-1');

/** Endpoint B says yes for state n 1, no for n 2, and fails with HTTP 503 for n 3. */
function B_REPLY(state: unknown): Reply {
  const n = (state as { n: number }).n;
  if (n === 3) return { status: 503, body: { error: 'busy' } };
  return n === 1 ? noulReply(0.8, 0.8, 'stub-b-1') : noulReply(0.2, 0.6, 'stub-b-1');
}

/** A loop-continuation answer to the question set a request carries: noul for task_complete, score for iteration_progress. */
function setReply(questions: unknown, answer: { noul: number; score: number; confidence: number; model: string }): Reply {
  if (Object.hasOwn(questions as object, 'task_complete')) {
    return { body: { answers: { task_complete: { type: 'noul', noul: answer.noul, confidence: answer.confidence } }, model: answer.model } };
  }
  return { body: { answers: { iteration_progress: { type: 'score', score: answer.score, confidence: answer.confidence } }, model: answer.model } };
}

/** The two rows the hooks log for one loop-continuation state: the Noul call (task_complete) and the Score call (iteration_progress). */
function loopRows(n: number): Array<Record<string, unknown>> {
  return [
    row({ n }, { point: 'loop-continuation', answers: { task_complete: { type: 'noul', noul: 0.9, confidence: 0.9 } } }),
    row({ n }, { point: 'loop-continuation', answers: { iteration_progress: { type: 'score', score: 3, confidence: 0.9 } } }),
  ];
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the replay tool. The keys are the given ones only: the variables are removed from the inherited environment first. */
function replay(args: string[], keys: { a?: string; b?: string } = { a: KEY_A, b: KEY_B }): Promise<Run> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.JEV_REPLAY_KEY_A;
  delete env.JEV_REPLAY_KEY_B;
  if (keys.a !== undefined) env.JEV_REPLAY_KEY_A = keys.a;
  if (keys.b !== undefined) env.JEV_REPLAY_KEY_B = keys.b;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [REPLAY, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** The options of a run over the log, the questions file and two endpoints. */
function runArgs(log: string, endpointA: string, endpointB: string, extra: string[] = []): string[] {
  return ['--log', log, '--questions', questionsFile, '--endpoint-a', endpointA, '--endpoint-b', endpointB, ...extra];
}

/** The result column of a run's TSV output, one entry per replayed row; the header (the first line) is not counted. */
function results(stdout: string): string[] {
  return stdout.split('\n').slice(1, -1).map((line) => line.split('\t')[0]);
}

/** The states of the requests an endpoint received, as their n values. */
function ns(stub: Stub): number[] {
  return stub.seen.map((request) => (request.body.state as { n: number }).n);
}

describe('jev_replay.mjs with two stub endpoints', () => {
  it('writes one row per replayable log row, in log order, and sends each state to both endpoints', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([
        row({ n: 1 }),
        row({ n: 2 }),
        row({ n: 3 }),
        row('[state not sent: mask failed]', { answers: null, mode: 'degraded', model: null }),
        'not json',
      ]);
      const out = join(dir, 'replay-1.tsv');
      const r = await replay(runArgs(log, a.url, b.url, ['--out', out]));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe('');
      expect(readFileSync(out, 'utf8')).toBe([
        HEADER,
        '1\t0.800000\tmodel-routing\tstub-b-1',
        '0\t0.600000\tmodel-routing\tstub-b-1',
        '\t\tmodel-routing\t',
        '',
      ].join('\n'));
      expect(ns(a)).toEqual([1, 2, 3]);
      expect(ns(b)).toEqual([1, 2, 3]);
      expect(a.seen[0].body.model).toBe('jev-latest');
      expect(a.seen[0].body.questions).toEqual(QUESTIONS);
      expect(r.stderr).toContain('replayed 3');
      expect(r.stderr).toContain('endpoint A: requests 3, answered 3, failed none');
      expect(r.stderr).toContain('endpoint B: requests 3, answered 2, failed http-503 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('sends no key to a literal loopback endpoint, even when its variable is set, and prints neither key', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(() => ({ status: 503, body: {} }));
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      // Both stubs are literal loopback addresses: neither gets an Authorization header, though both key variables are set (a remote endpoint gets its key: see the helper test).
      expect(a.seen.map((request) => request.authorization)).toEqual([undefined]);
      expect(b.seen.map((request) => request.authorization)).toEqual([undefined]);
      expect(r.stdout).not.toContain(KEY_A);
      expect(r.stdout).not.toContain(KEY_B);
      expect(r.stderr).not.toContain(KEY_A);
      expect(r.stderr).not.toContain(KEY_B);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('needs no key for literal loopback endpoints: with no key variable set, both are replayed and no Authorization header is sent', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 }), row({ n: 2 })]), a.url, b.url), {});
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-b-1', '0\t0.600000\tmodel-routing\tstub-b-1', ''].join('\n'));
      expect(ns(a)).toEqual([1, 2]);
      expect(ns(b)).toEqual([1, 2]);
      expect(a.seen.map((request) => request.authorization)).toEqual([undefined, undefined]);
      expect(b.seen.map((request) => request.authorization)).toEqual([undefined, undefined]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('still needs the key of a remote endpoint when the other endpoint is literal loopback: the run stops before any request', async () => {
    const a = await startStub(A_REPLY);
    try {
      const log = logFile([row({ n: 1 })]);
      const remoteB = await replay(runArgs(log, a.url, 'https://candidate.example/'), {});
      expect(remoteB.status).toBe(2);
      expect(remoteB.stderr).toContain('JEV_REPLAY_KEY_B is not set');
      expect(remoteB.stdout).toBe('');
      const remoteA = await replay(runArgs(log, 'https://reference.example/', a.url), { b: KEY_B });
      expect(remoteA.status).toBe(2);
      expect(remoteA.stderr).toContain('JEV_REPLAY_KEY_A is not set');
      expect(remoteA.stdout).toBe('');
      expect(a.seen).toHaveLength(0);
    } finally {
      await a.close();
    }
  });

  it('a network failure of an endpoint leaves the result empty and prints no key', async () => {
    const a = await startStub(A_REPLY);
    const gone = await startStub(A_REPLY);
    const unreachable = gone.url;
    await gone.close();
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 }), row({ n: 2 })]), a.url, unreachable));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '\t\tmodel-routing\t', '\t\tmodel-routing\t', ''].join('\n'));
      expect(r.stderr).toMatch(/endpoint B: requests 2, answered 0, failed network/);
      expect(r.stdout + r.stderr).not.toContain(KEY_A);
      expect(r.stdout + r.stderr).not.toContain(KEY_B);
    } finally {
      await a.close();
    }
  });

  it.each([307, 308])('does not follow a %i redirect, so the state reaches only the endpoint named', async (status) => {
    const a = await startStub(A_REPLY);
    const elsewhere = await startStub(A_REPLY);
    const b = await startStub(() => ({ status, body: {}, redirectTo: elsewhere.url }));
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(elsewhere.seen).toHaveLength(0);
      expect(r.stderr).toContain(`endpoint B: requests 1, answered 0, failed http-${status} 1`);
      expect(r.stdout).toBe([HEADER, '\t\tmodel-routing\t', ''].join('\n'));
    } finally {
      await a.close();
      await b.close();
      await elsewhere.close();
    }
  });

  it('a reply whose answers have no string type is a failed request', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(() => ({ body: { answers: { route: { noul: 0.9 } } } }));
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.split('\n')[1]).toBe('\t\tmodel-routing\t');
      expect(r.stderr).toContain('endpoint B: requests 1, answered 0, failed invalid 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('a reply that comes after --timeout-ms is a timeout and counts as slow', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(() => ({ ...noulReply(0.8, 0.8, 'stub-b-1'), delayMs: 600 }));
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url, ['--timeout-ms', '100']));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain('endpoint B: requests 1, answered 0, failed timeout 1, over 2000 ms or timed out 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('the state is sent to the endpoints but never printed', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const r = await replay(runArgs(logFile([row({ n: 1, text: 'SECRET-TEXT-5531' })]), a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(a.seen[0].body.state).toEqual({ n: 1, text: 'SECRET-TEXT-5531' });
      expect(r.stdout + r.stderr).not.toContain('SECRET-TEXT-5531');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('keeps at most --concurrency requests in flight across both endpoints', async () => {
    inFlight = 0;
    maxInFlight = 0;
    const slow = (): Reply => ({ ...noulReply(0.9, 0.9, 'stub-x-1'), delayMs: 150 });
    const a = await startStub(slow);
    const b = await startStub(slow);
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 }), row({ n: 2 }), row({ n: 3 })]), a.url, b.url, ['--concurrency', '2']));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim().split('\n')).toHaveLength(4);
      expect(maxInFlight).toBeLessThanOrEqual(2);
      expect(maxInFlight).toBeGreaterThanOrEqual(2);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('the output is accepted by wilson_threshold.mjs with exit 0', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const out = join(dir, 'replay-wilson.tsv');
      const log = logFile([row({ n: 1 }), row({ n: 2 }), row({ n: 3 })]);
      const r = await replay(runArgs(log, a.url, b.url, ['--out', out]));
      expect(r.status, r.stderr).toBe(0);
      const check = spawnSync(process.execPath, [WILSON, '--input', out, '--target', '0.5'], { encoding: 'utf8' });
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout).toContain('group point=model-routing');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('prints the model of B only when it fits the output', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(() => noulReply(0.8, 0.8, 'ab cd\tX'));
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\t', ''].join('\n'));
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('replays a row whose model is null or missing: the model is not needed to compare', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 }, { model: null }), row({ n: 2 }, { model: undefined })]);
      const r = await replay(runArgs(log, a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-b-1', '0\t0.600000\tmodel-routing\tstub-b-1', ''].join('\n'));
      expect(r.stderr).toContain('replayed 2');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('warns on stderr when the log has more than one point and --point is not given', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 }), row({ n: 2 }, { point: 'compaction' })]);
      const r = await replay(runArgs(log, a.url, b.url));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain('the log has 2 points');
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-b-1', '0\t0.600000\tcompaction\tstub-b-1', ''].join('\n'));
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('compares choice answers by name through the CLI: agreement and disagreement', async () => {
    // A names two answers and the first question is 'tone': the reply must be read by that name, not as the first answer.
    const a = await startStub(() => ({
      body: { answers: { other: { type: 'choice', choice: 'zzz' }, tone: { type: 'choice', choice: 'formal', confidence: 0.9 } }, model: 'stub-a-1' },
    }));
    const b = await startStub((state) => {
      const n = (state as { n: number }).n;
      const choice = n === 1 ? 'formal' : 'casual';
      return { body: { answers: { tone: { type: 'choice', choice, confidence: n === 1 ? 0.7 : 0.6 } }, model: 'stub-b-1' } };
    });
    try {
      const questions = scratch('choice-questions.json', JSON.stringify({
        tone: { type: 'choice', instructions: 'Which tone?', criteria: { formal: 'formal tone', casual: 'casual tone' } },
      }));
      const r = await replay(['--log', logFile([row({ n: 1 }, { answers: { tone: { type: 'choice', choice: 'formal', confidence: 0.9 } } }), row({ n: 2 }, { answers: { tone: { type: 'choice', choice: 'casual', confidence: 0.6 } } })]), '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.700000\tmodel-routing\tstub-b-1', '0\t0.600000\tmodel-routing\tstub-b-1', ''].join('\n'));
      expect(a.seen[0].body.questions).toEqual({
        tone: { type: 'choice', instructions: 'Which tone?', criteria: { formal: 'formal tone', casual: 'casual tone' } },
      });
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('leaves a choice that is not a string undetermined: no agreement, also when both endpoints give the same value', async () => {
    // Row 1: the endpoints agree. Row 2: both give the number 2, which is no choice, so equal values are not agreement.
    // Rows 3 and 4: one endpoint gives a number or null, the other a choice. An undetermined row has an empty result.
    const choiceReply = (choice: unknown, model: string): Reply => ({
      body: { answers: { tone: { type: 'choice', choice, confidence: 0.6 } }, model },
    });
    const A: unknown[] = ['', 'formal', 2, 2, 'casual'];
    const B: unknown[] = ['', 'formal', 2, 'formal', null];
    const a = await startStub((state) => choiceReply(A[(state as { n: number }).n], 'stub-a-1'));
    const b = await startStub((state) => choiceReply(B[(state as { n: number }).n], 'stub-b-1'));
    try {
      const questions = scratch('tone-questions.json', JSON.stringify({
        tone: { type: 'choice', instructions: 'Which tone?', criteria: { formal: 'formal tone', casual: 'casual tone' } },
      }));
      const log = logFile([1, 2, 3, 4].map((n) => row({ n }, { answers: { tone: { type: 'choice', choice: 'formal', confidence: 0.9 } } })));
      const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.split('\n')[0]).toBe(HEADER);
      expect(results(r.stdout)).toEqual(['1', '', '', '']);
      expect(ns(b)).toEqual([1, 2, 3, 4]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('compares score answers through the CLI; a score outside the scale of its question is undetermined, never agreement', async () => {
    // iteration_progress has four criteria, so its scale is 0 to 3: 0 and 3 are in it, -1 and 4 are not.
    // Row 1 agrees, row 2 agrees at the top of the scale, row 3 disagrees. Rows 4 and 5 are outside on both endpoints,
    // row 6 outside on B only, row 7 outside on A only.
    const A: number[] = [0, 2, 3, 0, 4, -1, 1, 9];
    const B: number[] = [0, 2, 3, 1, 4, -1, 9, 2];
    const scoreReply = (score: number, model: string): Reply => ({
      body: { answers: { iteration_progress: { type: 'score', score, confidence: 0.6 } }, model },
    });
    const a = await startStub((state) => scoreReply(A[(state as { n: number }).n], 'stub-a-1'));
    const b = await startStub((state) => scoreReply(B[(state as { n: number }).n], 'stub-b-1'));
    try {
      const questions = scratch('score-scale-questions.json', JSON.stringify(SCORE_SET));
      const log = logFile([1, 2, 3, 4, 5, 6, 7].map((n) => row({ n }, { answers: { iteration_progress: { type: 'score', score: 2, confidence: 0.9 } } })));
      const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.split('\n')[0]).toBe(HEADER);
      expect(results(r.stdout)).toEqual(['1', '1', '0', '', '', '', '']);
      expect(ns(b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('reads a reply without the first answer on the scale of the question it answers', async () => {
    // The first question has three criteria (scores 0 to 2), the second five (scores 0 to 4): the effort score 3 is in range.
    const TWO_SCORES = {
      tier: { type: 'score', instructions: 'Which tier?', criteria: { low: 'low', mid: 'mid', high: 'high' } },
      effort: { type: 'score', instructions: 'How much effort?', criteria: { a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' } },
    };
    const effortOnly = (): Reply => ({ body: { answers: { effort: { type: 'score', score: 3, confidence: 0.8 } }, model: 'stub-a-1' } });
    const a = await startStub(effortOnly);
    const b = await startStub(effortOnly);
    try {
      const questions = scratch('two-scores.json', JSON.stringify(TWO_SCORES));
      const log = logFile([row({ n: 1 }, { answers: { tier: { type: 'score', score: 1, confidence: 0.9 } } })]);
      const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-a-1', ''].join('\n'));
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('does not agree two answers to different questions, when one of them is the first answer of the reply', async () => {
    const TWO_SCORES = {
      tier: { type: 'score', instructions: 'Which tier?', criteria: { low: 'low', mid: 'mid', high: 'high' } },
      effort: { type: 'score', instructions: 'How much effort?', criteria: { a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' } },
    };
    const tierOnly = (): Reply => ({ body: { answers: { tier: { type: 'score', score: 1, confidence: 0.9 } }, model: 'stub-a-1' } });
    const effortOnly = (): Reply => ({ body: { answers: { effort: { type: 'score', score: 1, confidence: 0.7 } }, model: 'stub-b-1' } });
    const a = await startStub(tierOnly);
    const b = await startStub(effortOnly);
    try {
      const questions = scratch('two-scores-disagree.json', JSON.stringify(TWO_SCORES));
      const log = logFile([row({ n: 1 }, { answers: { tier: { type: 'score', score: 1, confidence: 0.9 } } })]);
      const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '\t0.700000\tmodel-routing\tstub-b-1', ''].join('\n'));
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('replays only the rows of --point, and needs no key when no row is sent', async () => {
    const log = logFile([row({ n: 1 })]);
    const r = await replay(runArgs(log, 'https://reference.example/', 'https://candidate.example/', ['--point', 'compaction']), {});
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${HEADER}\n`);
    expect(r.stderr).toContain('other point 1');
  });

  it('with --point, sends and writes only the rows of that point', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 }), row({ n: 2 }, { point: 'compaction' })]);
      const r = await replay(runArgs(log, a.url, b.url, ['--point', 'model-routing']));
      expect(r.status, r.stderr).toBe(0);
      expect(ns(a)).toEqual([1]);
      expect(r.stdout.trim().split('\n')).toHaveLength(2);
      expect(r.stderr).toContain('other point 1');
      expect(r.stderr).not.toContain('the log has');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('replays each state of a mixed log once, with the question set of the file, and counts the rows of the other set', async () => {
    const a = await startStub((_state, questions) => setReply(questions, { noul: 0.9, score: 3, confidence: 0.9, model: 'stub-a-1' }));
    const b = await startStub((state, questions) => {
      const n = (state as { n: number }).n;
      if (n === 3) return { status: 503, body: { error: 'busy' } };
      return setReply(questions, { noul: n === 1 ? 0.8 : 0.2, score: 1, confidence: n === 1 ? 0.8 : 0.6, model: 'stub-b-1' });
    });
    try {
      const questions = scratch('noul-set.json', JSON.stringify(NOUL_SET));
      // Each state has a Noul row and a Score row; the empty answers name no question set at all.
      const log = logFile([...loopRows(1), ...loopRows(2), ...loopRows(3), row({ n: 4 }, { point: 'loop-continuation', answers: {} })]);
      const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tloop-continuation\tstub-b-1', '0\t0.600000\tloop-continuation\tstub-b-1', '\t\tloop-continuation\t', ''].join('\n'));
      expect(ns(a)).toEqual([1, 2, 3]);
      expect(ns(b)).toEqual([1, 2, 3]);
      expect(a.seen[0].body.questions).toEqual(NOUL_SET);
      expect(r.stderr).toContain('jev_replay: log rows 7, not JSON 0, bad point 0, other point 0, no answer 0, other question set 4, no state 0; replayed 3');
      expect(r.stderr).toContain('endpoint A: requests 3, answered 3, failed none');
      expect(r.stderr).toContain('endpoint B: requests 3, answered 2, failed http-503 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('with the score file of the same mixed log, replays each state once and counts the Noul rows as the other set', async () => {
    const a = await startStub((_state, questions) => setReply(questions, { noul: 0.9, score: 3, confidence: 0.9, model: 'stub-a-1' }));
    const b = await startStub((state, questions) => {
      const n = (state as { n: number }).n;
      if (n === 3) return { status: 503, body: { error: 'busy' } };
      return setReply(questions, { noul: 0.2, score: n === 1 ? 3 : 1, confidence: n === 1 ? 0.7 : 0.6, model: 'stub-b-1' });
    });
    try {
      const questions = scratch('score-set.json', JSON.stringify(SCORE_SET));
      const r = await replay(['--log', logFile([...loopRows(1), ...loopRows(2), ...loopRows(3)]), '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.700000\tloop-continuation\tstub-b-1', '0\t0.600000\tloop-continuation\tstub-b-1', '\t\tloop-continuation\t', ''].join('\n'));
      expect(ns(a)).toEqual([1, 2, 3]);
      expect(ns(b)).toEqual([1, 2, 3]);
      expect(a.seen[0].body.questions).toEqual({ iteration_progress: { type: 'score', instructions: 'How much progress?', criteria: ['No progress', 'Minor progress', 'Moderate progress', 'Substantial progress'] } });
      expect(r.stderr).toContain('jev_replay: log rows 6, not JSON 0, bad point 0, other point 0, no answer 0, other question set 3, no state 0; replayed 3');
      expect(r.stderr).toContain('endpoint B: requests 3, answered 2, failed http-503 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('sends nothing and warns when no row of a mixed log answers the first question of the file', async () => {
    const questions = scratch('noul-only.json', JSON.stringify(NOUL_SET));
    const r = await replay(['--log', logFile([loopRows(1)[1]]), '--questions', questions, '--endpoint-a', 'https://reference.example/', '--endpoint-b', 'https://candidate.example/'], {});
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${HEADER}\n`);
    expect(r.stderr).toContain('no log row is replayed; rows of another question set were skipped');
    expect(r.stderr).toContain('other question set 1');
  });

  it('stops before any request when a key variable is not set', async () => {
    const a = await startStub(A_REPLY);
    try {
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, 'https://candidate.example/'), { a: KEY_A });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('JEV_REPLAY_KEY_B is not set');
      expect(r.stdout).toBe('');
      expect(a.seen).toHaveLength(0);
    } finally {
      await a.close();
    }
  });

  it('refuses a plain-http endpoint that is not loopback, before any request', async () => {
    const r = await replay(runArgs(logFile([row({ n: 1 })]), 'http://example.com/', 'https://candidate.example/'));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--endpoint-a: use https');
    expect(r.stdout).toBe('');
  });

  it('refuses a URL with user information and does not print it', async () => {
    const r = await replay(runArgs(logFile([row({ n: 1 })]), 'https://user:hunter2@reference.example/', 'https://candidate.example/'));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--endpoint-a: user information');
    expect(r.stderr).not.toContain('hunter2');
  });

  it('refuses an --out that is the log file itself, before any request, and leaves the log unchanged', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 })]);
      const before = readFileSync(log, 'utf8');
      const r = await replay(runArgs(log, a.url, b.url, ['--out', log]));
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('--out must not be the --log or the --questions file');
      expect(a.seen).toHaveLength(0);
      expect(b.seen).toHaveLength(0);
      expect(readFileSync(log, 'utf8')).toBe(before);
    } finally {
      await a.close();
      await b.close();
    }
  });

  const LINKS: Array<[string, (existing: string, link: string) => void]> = [
    ['symbolic link', symlinkSync],
    ['hard link', linkSync],
  ];
  for (const [kind, makeLink] of LINKS) {
    for (const which of ['log', 'questions'] as const) {
      it.skipIf(kind === 'symbolic link' && process.platform === 'win32')(`refuses an --out that is a ${kind} to the ${which} file, before any request, and leaves that file unchanged`, async () => {
        const a = await startStub(A_REPLY);
        const b = await startStub(B_REPLY);
        try {
          const log = logFile([row({ n: 1 })]);
          const questions = scratch('alias-questions.json', JSON.stringify(QUESTIONS));
          const input = which === 'log' ? log : questions;
          const before = readFileSync(input, 'utf8');
          const out = uniquePath('alias-out.tsv');
          makeLink(input, out);
          const r = await replay(['--log', log, '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url, '--out', out]);
          expect(r.status, r.stderr).toBe(2);
          expect(r.stderr).toContain('--out must not be the --log or the --questions file');
          expect(a.seen).toHaveLength(0);
          expect(b.seen).toHaveLength(0);
          expect(readFileSync(input, 'utf8')).toBe(before);
        } finally {
          await a.close();
          await b.close();
        }
      });
    }
  }

  for (const [kind, makeLink] of LINKS) {
    it.skipIf(kind === 'symbolic link' && process.platform === 'win32')(`refuses an --out that becomes a ${kind} to the log during the run, at the check before the write, and leaves the log unchanged`, async () => {
      const log = logFile([row({ n: 1 })]);
      const before = readFileSync(log, 'utf8');
      const out = uniquePath('late-alias-out.tsv');
      let linked = false;
      // The first request to B makes the link. out does not exist at the first check, so only the check before the write can see it.
      const a = await startStub(A_REPLY);
      const b = await startStub((state) => {
        if (!linked) {
          linked = true;
          makeLink(log, out);
        }
        return B_REPLY(state);
      });
      try {
        const r = await replay(runArgs(log, a.url, b.url, ['--out', out]));
        expect(r.status, r.stderr).toBe(2);
        expect(r.stderr).toContain('--out must not be the --log or the --questions file');
        expect(ns(a)).toEqual([1]);
        expect(ns(b)).toEqual([1]);
        expect(readFileSync(log, 'utf8')).toBe(before);
      } finally {
        await a.close();
        await b.close();
      }
    });
  }

  it('refuses an --out that names the log through a link to its directory, before any request', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 })]);
      const before = readFileSync(log, 'utf8');
      const linkDir = uniquePath('dir-link');
      symlinkSync(dir, linkDir, 'junction');
      const out = join(linkDir, basename(log));
      const r = await replay(runArgs(log, a.url, b.url, ['--out', out]));
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain('--out must not be the --log or the --questions file');
      expect(a.seen).toHaveLength(0);
      expect(b.seen).toHaveLength(0);
      expect(readFileSync(log, 'utf8')).toBe(before);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it.skipIf(process.platform !== 'win32')('refuses an --out that names the log in other letter case, on Windows', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const log = logFile([row({ n: 1 })]);
      const before = readFileSync(log, 'utf8');
      const r = await replay(runArgs(log, a.url, b.url, ['--out', log.toUpperCase()]));
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain('--out must not be the --log or the --questions file');
      expect(a.seen).toHaveLength(0);
      expect(b.seen).toHaveLength(0);
      expect(readFileSync(log, 'utf8')).toBe(before);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it.skipIf(process.platform === 'win32')('writes --out through a symbolic link to a file of its own', async () => {
    const a = await startStub(A_REPLY);
    const b = await startStub(B_REPLY);
    try {
      const target = scratch('own-output.tsv', 'old\n');
      const link = uniquePath('link-to-output.tsv');
      symlinkSync(target, link);
      const r = await replay(runArgs(logFile([row({ n: 1 })]), a.url, b.url, ['--out', link]));
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(target, 'utf8')).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-b-1', ''].join('\n'));
      expect(ns(a)).toEqual([1]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('sends a question named __proto__ and decides by its answer', async () => {
    const questions = scratch('proto-questions.json', '{"__proto__": {"type": "noul", "criteria": {"yes": "the routing is right"}}, "constructor": {"type": "noul", "criteria": {"yes": "the tone is right"}}}');
    const protoReply = (noul: number, confidence: number, model: string): Reply => ({
      // The constructor answer comes first and says the opposite: a reply read by position instead of by name gives another decision and confidence.
      body: { answers: JSON.parse(`{"constructor": {"type": "noul", "noul": ${noul >= 0.5 ? 0.1 : 0.9}, "confidence": 0.1}, "__proto__": {"type": "noul", "noul": ${noul}, "confidence": ${confidence}}}`), model },
    });
    // The logged answers name the two questions of the file as the reply does; JSON.parse keeps __proto__ as an own key.
    const protoAnswers = JSON.parse('{"constructor": {"type": "noul", "noul": 0.1, "confidence": 0.1}, "__proto__": {"type": "noul", "noul": 0.9, "confidence": 0.9}}');
    const a = await startStub(() => protoReply(0.9, 0.9, 'stub-a-1'));
    const b = await startStub((state) => ((state as { n: number }).n === 1 ? protoReply(0.8, 0.8, 'stub-b-1') : protoReply(0.2, 0.6, 'stub-b-1')));
    try {
      // The last row answers another question name only: it is not of this set, so it is not sent.
      const r = await replay(['--log', logFile([row({ n: 1 }, { answers: protoAnswers }), row({ n: 2 }, { answers: protoAnswers }), row({ n: 9 }, { answers: JSON.parse('{"toString": {"type": "noul", "noul": 0.9, "confidence": 0.9}}') })]), '--questions', questions, '--endpoint-a', a.url, '--endpoint-b', b.url]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe([HEADER, '1\t0.800000\tmodel-routing\tstub-b-1', '0\t0.600000\tmodel-routing\tstub-b-1', ''].join('\n'));
      expect(Object.keys(a.seen[0].body.questions as object)).toEqual(['__proto__', 'constructor']);
      expect(ns(a)).toEqual([1, 2]);
      expect(r.stderr).toContain('other question set 1');
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('refuses a questions file that is not a set of questions, and sends nothing', async () => {
    const a = await startStub(A_REPLY);
    const bad = scratch('bad-questions.json', JSON.stringify({ route: { type: 'maybe', criteria: {} } }));
    try {
      const r = await replay(['--log', logFile([row({ n: 1 })]), '--questions', bad, '--endpoint-a', a.url, '--endpoint-b', a.url]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('each question needs a type');
      expect(a.seen).toHaveLength(0);
    } finally {
      await a.close();
    }
  });
});

describe('jev_replay.mjs helpers', () => {
  it('decides a noul answer by the probability of yes, and compares choices and scores', () => {
    expect(decisionOf({ type: 'noul', noul: 0.5 })).toBe('yes');
    expect(decisionOf({ type: 'noul', noul: 0.49 })).toBe('no');
    // The threshold is passed in: 0.33 reads 0.4 as yes; the default 0.5 reads it as no.
    expect(decisionOf({ type: 'noul', noul: 0.4 }, undefined, LOOP_CONTINUATION_NOUL_YES_THRESHOLD)).toBe('yes');
    expect(decisionOf({ type: 'noul', noul: 0.4 })).toBe('no');
    expect(decisionOf({ type: 'noul', noul: true })).toBe('yes');
    expect(decisionOf({ type: 'noul' })).toBeNull();
    expect(decisionOf({ type: 'choice', choice: 'opus' })).toBe('choice:opus');
    expect(decisionOf({ type: 'score', score: 3 }, 3)).toBe('score:3');
    expect(decisionOf(null)).toBeNull();
  });

  it('gives no decision to a choice that is not a string and to a score outside the scale [0, scoreMax]', () => {
    expect(decisionOf({ type: 'choice', choice: 2 })).toBeNull();
    expect(decisionOf({ type: 'choice', choice: null })).toBeNull();
    expect(decisionOf({ type: 'score', score: 0 }, 3)).toBe('score:0');
    expect(decisionOf({ type: 'score', score: 3 }, 3)).toBe('score:3');
    expect(decisionOf({ type: 'score', score: 4 }, 3)).toBeNull();
    expect(decisionOf({ type: 'score', score: -1 }, 3)).toBeNull();
    expect(decisionOf({ type: 'score', score: Number.NaN }, 3)).toBeNull();
    expect(decisionOf({ type: 'score', score: '2' }, 3)).toBeNull();
  });

  it('keeps the keys __proto__ and constructor as own keys of the wire object', () => {
    const questions = JSON.parse('{"__proto__": {"type": "score", "criteria": {"low": "bad", "high": "good"}}, "constructor": {"type": "choice", "criteria": {"a": "x"}}}');
    const wire = wireQuestions(questions);
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
    expect(Object.keys(wire)).toEqual(['__proto__', 'constructor']);
    expect(Object.getOwnPropertyDescriptor(wire, '__proto__')?.value).toEqual({ type: 'score', criteria: ['bad', 'good'] });
    expect(Object.getOwnPropertyDescriptor(wire, 'constructor')?.value).toEqual({ type: 'choice', criteria: { a: 'x' } });
    expect(Object.keys(JSON.parse(JSON.stringify(wire)))).toEqual(['__proto__', 'constructor']);
  });

  it('sends the criteria of a score question as the ordered list of their descriptions', () => {
    const wire = wireQuestions({
      s: { type: 'score', criteria: { low: 'bad', high: 'good' } },
      c: { type: 'choice', criteria: { a: 'x' } },
    });
    expect(wire.s).toEqual({ type: 'score', criteria: ['bad', 'good'] });
    expect(wire.c).toEqual({ type: 'choice', criteria: { a: 'x' } });
  });

  it('gives identityOf the real path of a file, of a file reached through a directory link, and of a missing name under that link', () => {
    const file = scratch('identity-file.tsv', 'x\n');
    const linkDir = uniquePath('identity-dir-link');
    symlinkSync(dir, linkDir, 'junction');
    expect(identityOf(file).real).toBe(realpathSync.native(file));
    expect(identityOf(file).stat).not.toBeNull();
    expect(identityOf(join(linkDir, basename(file))).real).toBe(realpathSync.native(file));
    const missing = join(linkDir, 'not-yet.tsv');
    expect(identityOf(missing).real).toBe(join(realpathSync.native(dir), 'not-yet.tsv'));
    expect(identityOf(missing).stat).toBeNull();
  });

  it('refuses --out as the log or the questions file on a file system that reports inode 0, through the same path and a directory link', () => {
    // The stat is the real one with the inode replaced by 0, as on a file system without inode numbers. The paths and links are real.
    const zeroIno = (path: string, options: { bigint: true }) => ({ dev: statSync(path, options).dev, ino: 0n });
    const log = logFile([row({ n: 1 })]);
    const args = { log, questions: questionsFile };
    const linkDir = uniquePath('ino0-dir-link');
    symlinkSync(dir, linkDir, 'junction');
    expect(outAliasProblem({ ...args, out: log }, zeroIno)).not.toBeNull();
    expect(outAliasProblem({ ...args, out: questionsFile }, zeroIno)).not.toBeNull();
    expect(outAliasProblem({ ...args, out: join(linkDir, basename(log)) }, zeroIno)).not.toBeNull();
    expect(outAliasProblem({ ...args, out: join(linkDir, basename(questionsFile)) }, zeroIno)).not.toBeNull();
    expect(outAliasProblem({ ...args, out: scratch('ino0-other.tsv', 'x\n') }, zeroIno)).toBeNull();
    expect(outAliasProblem({ ...args, out: join(linkDir, 'ino0-missing.tsv') }, zeroIno)).toBeNull();
  });

  it('takes two paths as one file by real path, or by device and inode only when the file system reports inodes', () => {
    const at = (real: string, dev: number, ino: number) => ({ real, stat: { dev: BigInt(dev), ino: BigInt(ino) } });
    // The same real path is one file even when the file system reports inode 0 (the case of a path given twice, or through a link).
    expect(isSameFile(at('/d/log', 1, 0), at('/d/log', 1, 0))).toBe(true);
    expect(isSameFile(at('/d/log', 1, 7), at('/d/log', 1, 7))).toBe(true);
    // Another real path with the same device and a non-zero inode is a hard link.
    expect(isSameFile(at('/d/link', 1, 7), at('/d/log', 1, 7))).toBe(true);
    // Another real path and inode 0: no identity is known, so the two are not one file.
    expect(isSameFile(at('/d/link', 1, 0), at('/d/log', 1, 0))).toBe(false);
    expect(isSameFile(at('/d/out', 1, 8), at('/d/log', 1, 7))).toBe(false);
    expect(isSameFile(at('/d/out', 2, 7), at('/d/log', 1, 7))).toBe(false);
    // An --out that does not exist yet has no stat: only its real path can match.
    expect(isSameFile({ real: '/d/out', stat: null }, at('/d/log', 1, 7))).toBe(false);
  });

  it('accepts https endpoints and loopback http endpoints only', () => {
    expect(endpointProblem('https://example.com/v1')).toBeNull();
    expect(endpointProblem('http://127.0.0.1:8080/')).toBeNull();
    expect(endpointProblem('http://localhost/')).not.toBeNull();
    expect(endpointProblem('http://[::1]:9/')).toBeNull();
    expect(endpointProblem('http://example.com/')).not.toBeNull();
    expect(endpointProblem('ftp://127.0.0.1/')).not.toBeNull();
    expect(endpointProblem('not a url')).not.toBeNull();
  });

  it('sends the key to a remote endpoint only: no Authorization header to 127.0.0.1 or [::1], whatever the key', () => {
    const json = { 'Content-Type': 'application/json' };
    expect(requestHeaders('http://127.0.0.1:9/v1', KEY_A)).toEqual(json);
    expect(requestHeaders('https://127.0.0.1/v1', KEY_A)).toEqual(json);
    expect(requestHeaders('http://[::1]:9/v1', KEY_A)).toEqual(json);
    expect(requestHeaders('https://reference.example/v1', KEY_A)).toEqual({ ...json, Authorization: `Bearer ${KEY_A}` });
    expect(requestHeaders('https://localhost:9/v1', KEY_A)).toEqual({ ...json, Authorization: `Bearer ${KEY_A}` });
    expect(requestHeaders('https://reference.example/v1', undefined)).toEqual(json);
  });

  it('parses the options, and gives null for an unknown option or one without a value', () => {
    expect(parseArgs(['--log', 'a.jsonl', '--timeout-ms', '500'])).toMatchObject({
      log: 'a.jsonl',
      timeoutMs: 500,
      concurrency: 1,
      modelA: 'jev-latest',
    });
    expect(parseArgs(['--bogus', 'x'])).toBeNull();
    expect(parseArgs(['--log'])).toBeNull();
  });
});
