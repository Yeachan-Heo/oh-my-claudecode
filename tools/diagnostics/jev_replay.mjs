#!/usr/bin/env node
// Replays the rows of a Jev shadow log against two endpoints and writes the comparison as TSV.
//
// Standalone diagnostic run by hand. It reads only the two files it is given (the log and the questions file) and the keys
// from the environment: no registry, no configuration, no other file. It does not change OMC behaviour and is not shipped in
// the npm package (tools/ is not in the "files" list of package.json).
// The --out file is only inspected (its real path, and its device and inode where the file system reports them) before any request
// and again just before the write: it must not be an input file or a link to one.
//
//   [JEV_REPLAY_KEY_A=<key>] [JEV_REPLAY_KEY_B=<key>] node tools/diagnostics/jev_replay.mjs
//     --log <shadow.jsonl> --questions <questions.json> --endpoint-a <url> --endpoint-b <url>
//     [--model-a <name>] [--model-b <name>] [--point <name>] [--concurrency 1-16] [--timeout-ms 1-60000] [--out <file.tsv>]
//
// Rows used: a log row that is a JSON object with a point (letters, digits, - and _), a logged answer (`answers` is an object:
// a degraded row has none), an answer to the first question of --questions, and a `state`. The first question is the first name in
// the order of Object.keys: an array index (a whole number without leading zeros, 0 to 4294967294, such as "1") comes first, in
// ascending order; the other names follow in file order. Each such row is sent, with the same questions, to both endpoints.
// The log holds no question-set id, only the answer names: a row of another question set (for example the Score call of
// loop-continuation, next to the Noul call of the same state) does not answer that first question, so it is counted as other
// question set and not replayed.
// The state is the one the log holds. The hook masks it before the log line is written, but that mask is not verified to cover
// every secret; a secret written in prose is masked only with OMC_JEV_MASK_PROSE=1. Endpoint A is the reference, endpoint B is
// the one under test. The state goes to exactly the two endpoints named: there is no default endpoint, and a redirect is not
// followed (the 3xx reply counts as a failed request, http-<status>). An endpoint is https, or http on 127.0.0.1 or [::1],
// and its URL carries no user information.
// Keys: JEV_REPLAY_KEY_A (endpoint A) and JEV_REPLAY_KEY_B (endpoint B), sent as bearer tokens to a remote endpoint. A literal loopback
// endpoint (127.0.0.1 or [::1]) takes no key: none is sent to it, even when its variable is set, and none is required for it. A key is
// read only from the environment; it is never printed, never written to the output and never put in an error message.
// The questions file is a JSON object of name -> { type: choice|score|noul, instructions?, criteria: {...} }, as the hooks write it.
//
// Output: TSV, UTF-8, a header and one line per replayed row, in log order. It is the input of wilson_threshold.mjs:
//   result      1 when B gives the same decision as A for the first question, 0 when it gives another one; empty when one of
//               the endpoints failed or an answer has no decision. A decision of a noul answer is yes or no (a probability at or
//               above 0.5 is yes; 0.33 for loop-continuation); otherwise it is the choice (a string) or the score (0 to the last criterion of the question).
//   confidence  the confidence B gives for the first question, 0-1 with six decimals; empty when it gives none
//   point       the point of the row
//   jev_model   the model B names in its answer (letters, digits and . _ : / -, at most 128 characters); empty when none fits
// The output holds only these numbers and identifiers: no state, no answer text, no error text.
// Standard error: counts (log rows read and skipped per reason, requests per endpoint, failures per kind, and requests that
// took more than 2000 ms or timed out), and on failure a message that names the option or the input file and the reason. It
// never carries the state, an answer, a reply body or a key.
// Exit codes: 0 run done (a failed request is counted, not an error); 2 argument or input error, including the key variable of a
// remote endpoint that is not set while rows have to be sent; 1 internal error.
//
// Example: endpoint B is a local server, endpoint A the reference. B takes no key; A needs JEV_REPLAY_KEY_A.
//   JEV_REPLAY_KEY_A=... node tools/diagnostics/jev_replay.mjs --log shadow.jsonl --questions questions.json
//     --endpoint-a https://reference.example/v1 --endpoint-b http://127.0.0.1:8080/v1 --out replay.tsv
//   node tools/diagnostics/wilson_threshold.mjs --input replay.tsv --target 0.9

import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLoopbackJevEndpoint } from '../../scripts/lib/jev-endpoint.mjs';
import { LOOP_CONTINUATION_NOUL_YES_THRESHOLD, NOUL_YES_THRESHOLD } from '../../scripts/lib/jev-points.mjs';

export const DEFAULT_MODEL = 'jev-latest';
export const DEFAULT_CONCURRENCY = 1;
export const DEFAULT_TIMEOUT_MS = 2000;
export const SLOW_MS = 2000;
export { NOUL_YES_THRESHOLD };
export const KEY_ENV = { a: 'JEV_REPLAY_KEY_A', b: 'JEV_REPLAY_KEY_B' };

const MAX_CONCURRENCY = 16;
const MAX_TIMEOUT_MS = 60000;
const QUESTION_TYPES = new Set(['choice', 'score', 'noul']);
const POINT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CODE_PATTERN = /^[A-Z0-9_]{1,40}$/;
const HEADER = 'result\tconfidence\tpoint\tjev_model';
const VALUE_OPTIONS = {
  '--log': 'log',
  '--questions': 'questions',
  '--endpoint-a': 'endpointA',
  '--endpoint-b': 'endpointB',
  '--model-a': 'modelA',
  '--model-b': 'modelB',
  '--point': 'point',
  '--out': 'out',
  '--concurrency': 'concurrency',
  '--timeout-ms': 'timeoutMs',
};

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
const isModelName = (value) => nonEmpty(value) && value.length <= 128;

/**
 * The decision of an answer, comparable across endpoints: yes or no for a noul answer, else the choice or the score; null when
 * none. A noul answer with no boolean or finite number has no decision here; the hook reads it as no, the replay leaves it out.
 * The yes threshold is the point's: loop-continuation 0.33, every other point 0.5 (the default when no point is given).
 * A choice that is not a string, and a score outside [0, scoreMax] (the scale of its question: its criteria count minus one), have
 * no decision either, so the row is left undetermined and two equal unreadable answers are not agreement.
 */
export function decisionOf(answer, scoreMax, point) {
  if (!isPlainObject(answer)) return null;
  if (typeof answer.noul === 'boolean') return answer.noul ? 'yes' : 'no';
  if (typeof answer.noul === 'number' && Number.isFinite(answer.noul)) {
    return answer.noul >= noulYesThresholdOf(point) ? 'yes' : 'no';
  }
  if (typeof answer.choice === 'string') return `choice:${answer.choice}`;
  if (typeof answer.score === 'number' && Number.isFinite(answer.score) && answer.score >= 0 && answer.score <= scoreMax) {
    return `score:${answer.score}`;
  }
  return null;
}

/** The yes threshold of a Noul answer for a point: loop-continuation has its own, every other point the shared one. */
function noulYesThresholdOf(point) {
  return point === 'loop-continuation' ? LOOP_CONTINUATION_NOUL_YES_THRESHOLD : NOUL_YES_THRESHOLD;
}

/** The questions as the hooks send them: the criteria of a score question go out as the ordered list of their descriptions. */
export function wireQuestions(questions) {
  // fromEntries defines each key as an own property: a question named __proto__ stays a key (an assignment would set the prototype).
  return Object.fromEntries(Object.entries(questions).map(([name, question]) => [
    name,
    question.type === 'score' ? { ...question, criteria: Object.values(question.criteria) } : question,
  ]));
}

/** The questions file: a non-empty object of questions, each with a known type and a criteria object. Returns the problem, or null. */
function questionsProblem(questions) {
  if (!isPlainObject(questions) || Object.keys(questions).length === 0) return 'must be a non-empty JSON object of questions';
  for (const question of Object.values(questions)) {
    if (!isPlainObject(question) || !QUESTION_TYPES.has(question.type) || !isPlainObject(question.criteria)) {
      return 'each question needs a type (choice, score or noul) and a criteria object';
    }
  }
  return null;
}

/** An endpoint: https, or http on a loopback address; no user information in the URL. Returns the problem, or null. */
export function endpointProblem(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return 'not a URL';
  }
  if (url.username !== '' || url.password !== '') return 'user information is not allowed in the URL; the key comes from the environment';
  if (url.protocol === 'https:' || isLoopbackJevEndpoint(text)) return null;
  return 'use https (http is allowed only for 127.0.0.1 or [::1])';
}

/** The arguments as an object, or null when an argument is unknown or an option has no value. */
export function parseArgs(argv) {
  const args = {
    log: null,
    questions: null,
    endpointA: null,
    endpointB: null,
    modelA: DEFAULT_MODEL,
    modelB: DEFAULT_MODEL,
    point: null,
    out: null,
    concurrency: DEFAULT_CONCURRENCY,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i];
    if (!Object.hasOwn(VALUE_OPTIONS, option) || i + 1 >= argv.length) return null;
    i += 1;
    const key = VALUE_OPTIONS[option];
    args[key] = key === 'concurrency' || key === 'timeoutMs' ? Number(argv[i]) : argv[i];
  }
  return args;
}

/** The argument check (no file is read here): an error message, or null. */
export function validateArgs(args) {
  if (args === null) return 'unknown argument, or an option without a value';
  if (args.log === null) return 'missing --log';
  if (args.questions === null) return 'missing --questions';
  if (args.endpointA === null) return 'missing --endpoint-a';
  if (args.endpointB === null) return 'missing --endpoint-b';
  const problemA = endpointProblem(args.endpointA);
  if (problemA !== null) return `--endpoint-a: ${problemA}`;
  const problemB = endpointProblem(args.endpointB);
  if (problemB !== null) return `--endpoint-b: ${problemB}`;
  if (!isModelName(args.modelA)) return '--model-a: a name of 1 to 128 characters';
  if (!isModelName(args.modelB)) return '--model-b: a name of 1 to 128 characters';
  if (args.point !== null && !POINT_PATTERN.test(args.point)) return '--point: letters, digits, - and _ only (at most 64 characters)';
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > MAX_CONCURRENCY) {
    return `--concurrency: an integer from 1 to ${MAX_CONCURRENCY}`;
  }
  if (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > MAX_TIMEOUT_MS) {
    return `--timeout-ms: an integer from 1 to ${MAX_TIMEOUT_MS}`;
  }
  return null;
}

/**
 * The replayable rows of a log text, in log order, and the counts of the lines that are not used. A row is used when it is a
 * JSON object with an allowed point (the --point filter when given), a logged answer to the first question of `questions` and a
 * state. A row whose answers have no own key for that question belongs to another question set, or to none: it is counted, not guessed.
 */
export function selectRows(text, point, questions) {
  const firstName = Object.keys(questions)[0];
  const counts = { lines: 0, badJson: 0, badPoint: 0, otherPoint: 0, noAnswer: 0, otherSet: 0, noState: 0 };
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    counts.lines += 1;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      counts.badJson += 1;
      continue;
    }
    if (!isPlainObject(row) || typeof row.point !== 'string' || !POINT_PATTERN.test(row.point)) {
      counts.badPoint += 1;
      continue;
    }
    if (point !== null && row.point !== point) {
      counts.otherPoint += 1;
      continue;
    }
    if (!isPlainObject(row.answers)) {
      counts.noAnswer += 1;
      continue;
    }
    if (!Object.hasOwn(row.answers, firstName)) {
      counts.otherSet += 1;
      continue;
    }
    if (row.state === undefined || row.state === null) {
      counts.noState += 1;
      continue;
    }
    rows.push({ point: row.point, state: row.state });
  }
  return { rows, counts };
}

/** The answers map of a reply, checked as the client checks it: a non-empty object of answers that each have a string type; else null. */
function replyAnswers(body) {
  if (!isPlainObject(body) || !isPlainObject(body.answers)) return null;
  const entries = Object.entries(body.answers);
  if (entries.length === 0 || entries.some(([, answer]) => !isPlainObject(answer) || typeof answer.type !== 'string')) return null;
  return body.answers;
}

/** The answer to the first question and the name of the question it answers, read as the resolver reads it: by name, else the first answer in the reply. */
function firstAnswer(answers, name) {
  const question = Object.hasOwn(answers, name) ? name : Object.keys(answers)[0];
  return { question, answer: answers[question] };
}

/** The model a reply names, when it is an identifier that fits the output; else empty. */
function modelText(model) {
  return typeof model === 'string' && MODEL_PATTERN.test(model) ? model : '';
}

/** The error kind of a failed fetch: the network error code when it is a plain upper-case code, else plain "network". */
function networkKind(error) {
  const code = error?.cause?.code ?? error?.code;
  return typeof code === 'string' && CODE_PATTERN.test(code) ? `network-${code}` : 'network';
}

/**
 * The headers of a request to an endpoint. The bearer key goes to a remote endpoint only: a literal loopback address takes no key, so
 * none is sent there, even when its variable is set. The same rule as the hooks (isLoopbackJevEndpoint).
 */
export function requestHeaders(endpoint, key) {
  return {
    'Content-Type': 'application/json',
    ...(key && !isLoopbackJevEndpoint(endpoint) ? { Authorization: `Bearer ${key}` } : {}),
  };
}

/**
 * One request to one endpoint. Resolves with { ms, answer, model, failure }: failure is undefined when the reply is valid,
 * else a kind: http-<status>, timeout, invalid, network or network-<code>. Never throws and never prints.
 */
async function ask({ url, key, model, state, questions, firstName, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  const started = Date.now();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const failed = (failure) => ({ ms: Date.now() - started, question: null, answer: null, model: '', failure });
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: requestHeaders(url, key),
      body: JSON.stringify({ state, questions, model }),
      // 'manual' hands back the 3xx reply itself, which is not ok: the redirect is counted as http-<status> and never followed.
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return failed(`http-${response.status}`);
    }
    const body = await response.json();
    const answers = replyAnswers(body);
    if (answers === null) return failed('invalid');
    return { ms: Date.now() - started, ...firstAnswer(answers, firstName), model: modelText(body.model), failure: undefined };
  } catch (error) {
    if (timedOut) return failed('timeout');
    return failed(error instanceof SyntaxError ? 'invalid' : networkKind(error));
  } finally {
    clearTimeout(timer);
  }
}

/** Runs fn over the items with at most `limit` calls in flight; the results keep the order of the items. fn must not throw. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}

/**
 * The output cells of one row from the replies of A and B: result, confidence of B, and the model B names. scoreMaxes maps a question
 * name to the scale of its score question. Two answers to different questions (a reply that omits the first answer is read as its
 * first answer) are not compared: the row is left undetermined.
 */
export function outcomeOf(replyA, replyB, scoreMaxes, point) {
  const decisionA = decisionOf(replyA.answer, scoreMaxes.get(replyA.question), point);
  const decisionB = decisionOf(replyB.answer, scoreMaxes.get(replyB.question), point);
  let result = '';
  if (decisionA !== null && decisionB !== null && replyA.question === replyB.question) result = decisionA === decisionB ? '1' : '0';
  return { result, confidence: confidenceText(replyB.answer?.confidence), model: replyB.model };
}

function confidenceText(value) {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value.toFixed(6) : '';
}

/** The text of an input file, or the error: it names the file and the reason, never the content. */
function readInput(path) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)) };
  } catch (error) {
    const reason = error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'not valid UTF-8' : (error?.code ?? 'cannot be read');
    return { error: `unreadable input file ${path}: ${reason}` };
  }
}

/**
 * The identity of a path: { real, stat }. real is the real path (links followed); a name that does not exist yet is taken under the
 * real path of its parent directory. stat is the bigint stat read by `readStat` (statSync by default), or null when the file does not
 * exist. The whole result is null when neither the path nor its parent directory exists.
 */
export function identityOf(path, readStat = statSync) {
  let real;
  try {
    real = realpathSync.native(path);
  } catch {
    try {
      real = join(realpathSync.native(dirname(path)), basename(path));
    } catch {
      return null;
    }
  }
  let stat = null;
  try {
    stat = readStat(path, { bigint: true });
  } catch {
    stat = null;
  }
  return { real, stat };
}

/**
 * Whether two identities (from identityOf) are one file: the same real path, or the same device and inode. Inode 0 is a file system
 * that reports no inode number: on such a file system only equal real paths count, and a hard link is not detected.
 */
export function isSameFile(a, b) {
  if (a.real === b.real) return true;
  if (a.stat === null || b.stat === null) return false;
  return a.stat.dev === b.stat.dev && a.stat.ino !== 0n && a.stat.ino === b.stat.ino;
}

/**
 * The problem when --out is the --log or the --questions file, or a symbolic or hard link to one; null otherwise, and when --out is
 * not given. Run before any request and again just before the write. readStat is passed to identityOf (tests pass a stat that
 * reports inode 0).
 */
export function outAliasProblem(args, readStat = statSync) {
  if (args.out === null) return null;
  const out = identityOf(args.out, readStat);
  if (out === null) return null;
  for (const input of [args.log, args.questions]) {
    const id = identityOf(input, readStat);
    if (id !== null && isSameFile(id, out)) {
      return '--out must not be the --log or the --questions file, nor a symbolic or hard link to one';
    }
  }
  return null;
}

function countsText(counts) {
  return [
    `rows ${counts.lines}`,
    `not JSON ${counts.badJson}`,
    `bad point ${counts.badPoint}`,
    `other point ${counts.otherPoint}`,
    `no answer ${counts.noAnswer}`,
    `other question set ${counts.otherSet}`,
    `no state ${counts.noState}`,
  ].join(', ');
}

function endpointSummary(label, replies) {
  const failures = {};
  let answered = 0;
  let slow = 0;
  for (const reply of replies) {
    if (reply.failure === undefined) answered += 1;
    else failures[reply.failure] = (failures[reply.failure] ?? 0) + 1;
    if (reply.ms > SLOW_MS || reply.failure === 'timeout') slow += 1;
  }
  const failed = Object.entries(failures).map(([kind, count]) => `${kind} ${count}`).join(', ') || 'none';
  return `jev_replay: endpoint ${label}: requests ${replies.length}, answered ${answered}, failed ${failed}, over ${SLOW_MS} ms or timed out ${slow}`;
}

function usage() {
  console.error('usage: [JEV_REPLAY_KEY_A=<key>] [JEV_REPLAY_KEY_B=<key>] node tools/diagnostics/jev_replay.mjs --log <shadow.jsonl>'
    + ' --questions <file.json> --endpoint-a <url> --endpoint-b <url> [--model-a <name>] [--model-b <name>] [--point <name>]'
    + ' [--concurrency 1-16] [--timeout-ms 1-60000] [--out <file.tsv>]');
  console.error('  an endpoint is https, or http on 127.0.0.1 or [::1]; its URL carries no user information; keys come only from the environment and are never sent to 127.0.0.1 or [::1]');
}

function fail(message) {
  console.error(`jev_replay: ${message}`);
  process.exitCode = 2;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const argsProblem = validateArgs(args);
  if (argsProblem !== null) {
    fail(argsProblem);
    usage();
    return;
  }

  const questionsFile = readInput(args.questions);
  if (questionsFile.error !== undefined) return fail(questionsFile.error);
  let questions;
  try {
    questions = JSON.parse(questionsFile.text);
  } catch {
    return fail(`${args.questions} is not valid JSON`);
  }
  const questionsIssue = questionsProblem(questions);
  if (questionsIssue !== null) return fail(`${args.questions}: ${questionsIssue}`);

  const logFile = readInput(args.log);
  if (logFile.error !== undefined) return fail(logFile.error);
  const aliasProblem = outAliasProblem(args);
  if (aliasProblem !== null) return fail(aliasProblem);
  const { rows, counts } = selectRows(logFile.text, args.point, questions);

  const sides = {
    a: { url: args.endpointA, model: args.modelA, key: process.env[KEY_ENV.a] },
    b: { url: args.endpointB, model: args.modelB, key: process.env[KEY_ENV.b] },
  };
  if (rows.length > 0) {
    for (const side of ['a', 'b']) {
      if (!isLoopbackJevEndpoint(sides[side].url) && !nonEmpty(sides[side].key)) return fail(`${KEY_ENV[side]} is not set`);
    }
  }

  const points = new Set(rows.map((row) => row.point));
  if (args.point === null && points.size > 1) {
    console.error(`jev_replay: the log has ${points.size} points; the rows of every point that answer the first question of --questions are replayed; use --point to replay one point`);
  }
  if (rows.length === 0 && counts.otherSet > 0) {
    console.error('jev_replay: no log row is replayed; rows of another question set were skipped; check that --questions is the question set of the rows');
  }

  const firstName = Object.keys(questions)[0];
  // The scale of a score question runs from 0 to its last criterion, so it is the number of its criteria minus one.
  const scoreMaxes = new Map(Object.entries(questions).map(([name, question]) => [name, Object.keys(question.criteria).length - 1]));
  const wire = wireQuestions(questions);
  const jobs = rows.flatMap((row) => [
    { row, side: 'a' },
    { row, side: 'b' },
  ]);
  const replies = await mapLimit(jobs, args.concurrency, (job) => ask({
    ...sides[job.side],
    state: job.row.state,
    questions: wire,
    firstName,
    timeoutMs: args.timeoutMs,
  }));
  const repliesA = replies.filter((_, index) => index % 2 === 0);
  const repliesB = replies.filter((_, index) => index % 2 === 1);

  const lines = [HEADER];
  rows.forEach((row, index) => {
    const cells = outcomeOf(repliesA[index], repliesB[index], scoreMaxes, row.point);
    lines.push([cells.result, cells.confidence, row.point, cells.model].join('\t'));
  });
  const text = `${lines.join('\n')}\n`;
  if (args.out !== null) {
    const aliasAgain = outAliasProblem(args);
    if (aliasAgain !== null) return fail(aliasAgain);
    try {
      writeFileSync(args.out, text, 'utf8');
    } catch (error) {
      return fail(`cannot write ${args.out}: ${error?.code ?? 'error'}`);
    }
  } else {
    process.stdout.write(text);
  }

  console.error(`jev_replay: log ${countsText(counts)}; replayed ${rows.length}`);
  if (rows.length > 0) {
    console.error(endpointSummary('A', repliesA));
    console.error(endpointSummary('B', repliesB));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`jev_replay: internal error (${error?.name ?? 'error'})`);
    process.exitCode = 1;
  });
}
