/* global Buffer, URL */
/**
 * A local server that answers Jev questions. It answers the Jev System One request (POST {state, questions, model} -> {answers}) on a
 * loopback address, with a classifier that runs on this machine. Set OMC_JEV_ENDPOINT to
 * http://127.0.0.1:<port>/v1/systemone and the judgment points send their requests here: a loopback endpoint takes no
 * key, and a request that fails degrades to the heuristic twin as with any other endpoint.
 *
 * The classifier is injected: classify({instructions, state}, labels, modelId) resolves to {probabilities, truncated}, one
 * probability per label aligned with labels, and whether the classifier cut the state (see lib/jev-onnx/classify.mjs for
 * the ONNX one). The server holds no model and makes no network call of its own.
 */

import { createServer } from 'node:http';
import { answerFor, classifiedInput, JevOnnxInputError, questionLabels } from './lib/jev-onnx/answers.mjs';

export const JEV_PATH = '/v1/systemone';
export const MAX_BODY_BYTES = 256 * 1024;
// The compaction hook sends up to BATCH (40) questions per request; the test pins the two together.
export const MAX_QUESTIONS = 40;
export const DEFAULT_PORT = 8768;
export const DEFAULT_MAX_CHARS = 8000;
// Requests in flight at once (waiting for the classifier included); one more gets 503. The compaction hook sends up to six
// requests of one batch at a time, so the cap leaves room for a second client.
export const MAX_PENDING = 8;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
// The Host header of a request to a loopback address: a DNS name, even one that points at this machine, is refused.
const LOOPBACK_HOST_HEADER = /^(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

/** A server setting that cannot be served: a host that is not loopback, a bad port, a missing classifier. */
export class JevOnnxConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'JevOnnxConfigError';
  }
}

/** Throws JevOnnxConfigError unless the host is a loopback address; the server never listens on another one. */
export function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new JevOnnxConfigError(`host must be a loopback address (127.0.0.1 or ::1), got ${JSON.stringify(host)}`);
  }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** The request body as text, or tooLarge when it passes MAX_BODY_BYTES (the rest is read and dropped). */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve({ tooLarge, text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', reject);
    // A client that goes away before its body ends never emits 'end': the request then settles and frees its slot.
    req.on('close', () => reject(new Error('the request closed before its body ended')));
  });
}

/** Whether a Content-Type header names application/json (parameters such as a charset are allowed). */
function isJsonContentType(value) {
  return String(value ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * The answers to one Jev request. Each question is classified on its own, against its own labels; a question that
 * cannot be scored fails the whole request with JevOnnxInputError. The request's model names one of the served models
 * when it is one; any other value (the Jev alias, for example) gets the first served model. An answer whose state was
 * cut carries `truncated: true` (see answerFor). A `signal` that aborts (the client went away) stops the request before
 * its next question, so an abandoned batch costs at most one classifier run more.
 */
export async function answerJevRequest(body, { classify, models, maxChars, signal }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new JevOnnxInputError('the body must be a JSON object');
  }
  if (!('state' in body)) throw new JevOnnxInputError('the body has no state');
  const { questions, model } = body;
  if (questions === null || typeof questions !== 'object' || Array.isArray(questions)) {
    throw new JevOnnxInputError('questions must be an object of named questions');
  }
  const names = Object.keys(questions);
  if (names.length === 0 || names.length > MAX_QUESTIONS) {
    throw new JevOnnxInputError(`a request needs 1-${MAX_QUESTIONS} questions, got ${names.length}`);
  }
  if (model !== undefined && typeof model !== 'string') throw new JevOnnxInputError('model must be a string');
  const chosen = typeof model === 'string' && models.includes(model) ? model : models[0];
  const answers = Object.create(null);
  for (const name of names) {
    signal?.throwIfAborted();
    const question = questions[name];
    const { labels } = questionLabels(question);
    const input = classifiedInput(question.instructions, body.state, maxChars);
    const scored = await classify(input, labels, chosen);
    answers[name] = answerFor(question, scored.probabilities, input.truncated || scored.truncated);
  }
  return { answers, model: chosen };
}

/**
 * The HTTP server, not yet listening. Only POST /v1/systemone is served; any other path is 404 and any other method on
 * it is 405. A Host that is not a loopback address is 403 (a page on another site cannot read the answers through a
 * rebound name), a Content-Type that is not application/json is 415, and MAX_PENDING requests in flight are 503. A body
 * over MAX_BODY_BYTES is 413, a request the classifier cannot serve is 422, and a classifier failure is 500 with no detail.
 */
export function createJevOnnxServer({ classify, models, maxChars = DEFAULT_MAX_CHARS }) {
  if (typeof classify !== 'function') throw new JevOnnxConfigError('a classify function is required');
  if (!Array.isArray(models) || models.length === 0) throw new JevOnnxConfigError('at least one served model is required');
  let pending = 0;
  return createServer(async (req, res) => {
    // The client's connection closing aborts the request: no answer goes out to it, and its batch stops before the next question.
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    try {
      if (!LOOPBACK_HOST_HEADER.test(req.headers.host ?? '')) return send(res, 403, { error: 'the host is not a loopback address' });
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (pathname !== JEV_PATH) return send(res, 404, { error: 'not found' });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return send(res, 405, { error: 'method not allowed' });
      }
      if (!isJsonContentType(req.headers['content-type'])) {
        return send(res, 415, { error: 'the content type must be application/json' });
      }
      if (pending >= MAX_PENDING) return send(res, 503, { error: 'the server is busy' });
      pending++;
      try {
        const { tooLarge, text } = await readBody(req);
        if (tooLarge) return send(res, 413, { error: `request body exceeds ${MAX_BODY_BYTES} bytes` });
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return send(res, 400, { error: 'the body is not JSON' });
        }
        let answers;
        try {
          answers = await answerJevRequest(body, { classify, models, maxChars, signal: gone.signal });
        } catch (error) {
          if (gone.signal.aborted) return;
          if (error instanceof JevOnnxInputError) return send(res, 422, { error: error.message });
          return send(res, 500, { error: 'classification failed' });
        }
        return send(res, 200, answers);
      } finally {
        pending--;
      }
    } catch {
      if (gone.signal.aborted) return;
      if (!res.headersSent) send(res, 500, { error: 'request failed' });
      else res.destroy();
    }
  });
}

/**
 * Listen on a loopback address and resolve with the server (its port is server.address().port). Port 0 takes a free
 * port. Rejects with JevOnnxConfigError for a host that is not loopback or a port out of range, before anything listens.
 */
export async function startJevOnnxServer({ host = '127.0.0.1', port = DEFAULT_PORT, classify, models, maxChars } = {}) {
  assertLoopbackHost(host);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new JevOnnxConfigError(`port must be an integer 0-65535, got ${port}`);
  }
  const server = createJevOnnxServer({ classify, models, maxChars });
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve(server);
    });
  });
}
