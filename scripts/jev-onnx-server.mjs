/* global Buffer, URL */
/**
 * Local Jev decision server. It answers the Jev System One request (POST {state, questions, model} -> {answers}) on a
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
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);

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
  });
}

/**
 * The answers to one Jev request. Each question is classified on its own, against its own labels; a question that
 * cannot be scored fails the whole request with JevOnnxInputError. The request's model names one of the served models
 * when it is one; any other value (the Jev alias, for example) gets the first served model. An answer whose state was
 * cut carries `truncated: true` (see answerFor).
 */
export async function answerJevRequest(body, { classify, models, maxChars }) {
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
 * it is 405. A body over MAX_BODY_BYTES is 413, a request the classifier cannot serve is 422, and a classifier failure
 * is 500 with no detail.
 */
export function createJevOnnxServer({ classify, models, maxChars = DEFAULT_MAX_CHARS }) {
  if (typeof classify !== 'function') throw new JevOnnxConfigError('a classify function is required');
  if (!Array.isArray(models) || models.length === 0) throw new JevOnnxConfigError('at least one served model is required');
  return createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (pathname !== JEV_PATH) return send(res, 404, { error: 'not found' });
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return send(res, 405, { error: 'method not allowed' });
      }
      const { tooLarge, text } = await readBody(req);
      if (tooLarge) return send(res, 413, { error: `request body exceeds ${MAX_BODY_BYTES} bytes` });
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return send(res, 400, { error: 'the body is not JSON' });
      }
      try {
        return send(res, 200, await answerJevRequest(body, { classify, models, maxChars }));
      } catch (error) {
        if (error instanceof JevOnnxInputError) return send(res, 422, { error: error.message });
        return send(res, 500, { error: 'classification failed' });
      }
    } catch {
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
