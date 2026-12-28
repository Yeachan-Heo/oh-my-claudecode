#!/usr/bin/env node
/**
 * Local Jev server: answers the Jev wire request (POST {state, questions, model}) from a local
 * OpenAI-compatible engine, so OMC_JEV_ENDPOINT can point at 127.0.0.1 and no key is sent.
 *
 * It listens on 127.0.0.1 only and accepts only the loopback Host header, so a web page cannot
 * reach it through DNS rebinding. It accepts only application/json POSTs, which a page on another
 * origin cannot send without a CORS preflight that the server does not answer. Each question is one chat completion of one output token with
 * top logprobs: choice reads the letter of the criterion, score reads the digit of the scale
 * (answer = expected digit), noul reads the probability of "yes". An engine without logprobs gives
 * the answer from the reply text at confidence 0.5, and a log line says so. A question the engine
 * does not answer within 1500 ms gets HTTP 504 (the client's default timeout is 2000 ms).
 *
 * Environment: OMC_JEV_LOCAL_BACKEND (base URL of the engine, required), OMC_JEV_LOCAL_MODEL
 * (default gemma3:1b). Run: node scripts/jev-local-server.mjs --port <N>
 * With security.disableExternalLLM set the engine must be a loopback address; the server does not start otherwise.
 */

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { externalLlmDisabled } from "./lib/external-llm.mjs";
import { isLocalEndpoint } from "./lib/endpoint-profiles.mjs";

export const JEV_LOCAL_PATH = "/v1/systemone";
export const JEV_LOCAL_DEFAULT_MODEL = "gemma3:1b";
export const JEV_LOCAL_QUESTION_TIMEOUT_MS = 1500;

const LOOPBACK_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CRITERIA = 10;
const TOP_LOGPROBS = 20;
const LETTERS = "ABCDEFGHIJ";
const QUESTION_TYPES = new Set(["choice", "score", "noul"]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hostIsLoopback(host) {
  if (typeof host !== "string") return false;
  try {
    return new URL(`http://${host}`).hostname === LOOPBACK_HOST;
  } catch {
    return false;
  }
}

function criteriaDescriptions(criteria) {
  return Array.isArray(criteria) ? criteria : Object.values(criteria);
}

/** The text of one criterion: a string, or the {what} entry. Undefined when it is neither. */
function criterionText(criterion) {
  if (typeof criterion === "string") return criterion;
  if (criterion !== null && typeof criterion === "object" && typeof criterion.what === "string") return criterion.what;
  return undefined;
}

/**
 * The text of a question's instructions: a string, or the {question, compare, focus} object. Null when it is neither.
 */
function instructionsText(instructions) {
  if (!instructions) return "";
  if (typeof instructions === "string") return instructions;
  if (typeof instructions !== "object" || typeof instructions.question !== "string") return null;
  const { question, compare = [], focus } = instructions;
  if (!Array.isArray(compare) || !compare.every((item) => typeof item === "string")) return null;
  if (focus !== undefined && typeof focus !== "string") return null;
  const lines = [question];
  if (compare.length > 0) lines.push(`Compare: ${compare.join(", ")}.`);
  if (focus) lines.push(focus);
  return lines.join("\n");
}

function validateQuestions(questions) {
  if (questions === null || typeof questions !== "object" || Array.isArray(questions)) {
    throw new HttpError(400, "questions must be an object");
  }
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new HttpError(400, "questions is empty");
  for (const [name, question] of entries) {
    if (question === null || typeof question !== "object" || !QUESTION_TYPES.has(question.type)) {
      throw new HttpError(400, `question "${name}" has an unknown type`);
    }
    if (question.instructions && instructionsText(question.instructions) === null) {
      throw new HttpError(400, `question "${name}" has instructions that are not text`);
    }
    if (question.type === "noul") continue;
    const criteria = question.criteria;
    if (criteria === null || typeof criteria !== "object") {
      throw new HttpError(400, `question "${name}" has no criteria`);
    }
    const count = criteriaDescriptions(criteria).length;
    if (count < 1 || count > MAX_CRITERIA) {
      throw new HttpError(400, `question "${name}" needs 1 to ${MAX_CRITERIA} criteria`);
    }
    if (criteriaDescriptions(criteria).some((description) => criterionText(description) === undefined)) {
      throw new HttpError(400, `question "${name}" has a criterion that is not text`);
    }
  }
  return entries;
}

function questionRule(question) {
  if (question.type === "choice") {
    return "Answer with the single letter of the criterion that fits the state. Reply with the letter only.";
  }
  if (question.type === "score") {
    return "Answer with a single digit: the position on the scale, from 0 (lowest) to the highest position. Reply with the digit only.";
  }
  return "Answer yes or no. Reply with the single word only.";
}

function questionPrompt(question, state) {
  const lines = [];
  const instructions = instructionsText(question.instructions);
  if (instructions) lines.push(instructions, "");
  lines.push("State:", JSON.stringify(state ?? null));
  if (question.type === "choice") {
    lines.push("", "Criteria:");
    criteriaDescriptions(question.criteria).forEach((description, index) => {
      lines.push(`${LETTERS[index]}: ${criterionText(description)}`);
    });
  } else if (question.type === "score") {
    lines.push("", "Scale:");
    criteriaDescriptions(question.criteria).forEach((description, index) => {
      lines.push(`${index}: ${criterionText(description)}`);
    });
  }
  return lines.join("\n");
}

/** The first output token's candidates as { token, p }, or undefined when the engine sent no logprobs. */
function firstTokenCandidates(reply) {
  const first = reply?.choices?.[0]?.logprobs?.content?.[0];
  if (!first || typeof first.logprob !== "number") return undefined;
  const entries = Array.isArray(first.top_logprobs) && first.top_logprobs.length > 0 ? first.top_logprobs : [first];
  return entries
    .filter((entry) => typeof entry?.logprob === "number")
    .map((entry) => ({ token: String(entry.token ?? "").trim(), p: Math.exp(entry.logprob) }));
}

function replyText(reply) {
  return String(reply?.choices?.[0]?.message?.content ?? "").trim();
}

function massOf(candidates, matches) {
  let total = 0;
  let seen = false;
  for (const candidate of candidates) {
    if (!matches(candidate.token)) continue;
    total += candidate.p;
    seen = true;
  }
  // Spellings of one token ("yes", "Yes", " yes") each carry mass, and the engine's rounding can push the sum past 1.
  return seen ? Math.min(1, total) : undefined;
}

function answerChoice(question, reply, names, log, name) {
  const candidates = firstTokenCandidates(reply);
  if (candidates) {
    const probabilities = {};
    names.forEach((criterion, index) => {
      const letter = LETTERS[index];
      probabilities[criterion] = massOf(candidates, (token) => token.toUpperCase() === letter) ?? 0;
    });
    if (Object.values(probabilities).every((p) => p === 0)) {
      throw new HttpError(502, `engine answer has no criterion letter for "${name}"`);
    }
    const choice = names.reduce((best, criterion) => (probabilities[criterion] > probabilities[best] ? criterion : best));
    return { type: "choice", choice, probabilities, confidence: probabilities[choice] };
  }
  log(JSON.stringify({ event: "no-logprobs", question: name }));
  const text = replyText(reply);
  const index = text ? LETTERS.indexOf(text.toUpperCase().charAt(0)) : -1;
  if (index < 0 || index >= names.length) {
    throw new HttpError(502, `engine answer has no criterion letter for "${name}"`);
  }
  return { type: "choice", choice: names[index], confidence: 0.5 };
}

function answerScore(question, reply, log, name) {
  const count = criteriaDescriptions(question.criteria).length;
  const candidates = firstTokenCandidates(reply);
  if (candidates) {
    const probabilities = {};
    let total = 0;
    let weighted = 0;
    for (let digit = 0; digit < count; digit += 1) {
      const p = massOf(candidates, (token) => token === String(digit)) ?? 0;
      probabilities[digit] = p;
      total += p;
      weighted += digit * p;
    }
    if (total === 0) throw new HttpError(502, `engine answer has no scale digit for "${name}"`);
    return { type: "score", score: weighted / total, probabilities, confidence: Math.min(1, total) };
  }
  log(JSON.stringify({ event: "no-logprobs", question: name }));
  const text = replyText(reply);
  const digit = text ? Number(text.charAt(0)) : NaN;
  if (!Number.isInteger(digit) || digit < 0 || digit >= count) {
    throw new HttpError(502, `engine answer has no scale digit for "${name}"`);
  }
  return { type: "score", score: digit, confidence: 0.5 };
}

function answerNoul(reply, log, name) {
  const candidates = firstTokenCandidates(reply);
  if (candidates) {
    const pYes = massOf(candidates, (token) => token.toLowerCase() === "yes");
    const pNo = massOf(candidates, (token) => token.toLowerCase() === "no");
    if (pYes === undefined && pNo === undefined) {
      throw new HttpError(502, `engine answer has no yes or no for "${name}"`);
    }
    return { type: "noul", noul: pYes ?? 0, confidence: Math.min(1, (pYes ?? 0) + (pNo ?? 0)) };
  }
  log(JSON.stringify({ event: "no-logprobs", question: name }));
  const word = replyText(reply).toLowerCase().replace(/[^a-z]/g, "");
  if (word !== "yes" && word !== "no") throw new HttpError(502, `engine answer has no yes or no for "${name}"`);
  return { type: "noul", noul: word === "yes" ? 1 : 0, confidence: 0.5 };
}

async function askEngine({ base, model, fetchFn, timeoutMs, messages }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: 1,
        temperature: 0,
        logprobs: true,
        top_logprobs: TOP_LOGPROBS,
      }),
      signal: controller.signal,
      // A redirect would send the question to another host: refuse it.
      redirect: "error",
    });
    if (!response.ok) throw new HttpError(502, `engine answered HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new HttpError(504, `engine did not answer within ${timeoutMs}ms`);
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `engine request failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function answerQuestion({ name, question, state, base, model, fetchFn, timeoutMs, log }) {
  const reply = await askEngine({
    base,
    model,
    fetchFn,
    timeoutMs,
    messages: [
      { role: "system", content: questionRule(question) },
      { role: "user", content: questionPrompt(question, state) },
    ],
  });
  if (question.type === "choice") {
    return answerChoice(question, reply, Object.keys(question.criteria), log, name);
  }
  if (question.type === "score") return answerScore(question, reply, log, name);
  return answerNoul(reply, log, name);
}

function isJsonContentType(value) {
  return typeof value === "string" && value.split(";")[0].trim().toLowerCase() === "application/json";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, "request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/**
 * The HTTP server for one engine. Not listening yet: the caller calls listen(port, "127.0.0.1").
 * `fetchFn` and `log` are injection points for tests; the defaults are the global fetch and stderr.
 */
export function createJevLocalServer({
  backend,
  model = JEV_LOCAL_DEFAULT_MODEL,
  timeoutMs = JEV_LOCAL_QUESTION_TIMEOUT_MS,
  fetchFn = fetch,
  log = (line) => process.stderr.write(`[jev-local] ${line}\n`),
} = {}) {
  if (typeof backend !== "string" || !/^https?:\/\//.test(backend)) {
    throw new Error("backend must be the http(s) base URL of an OpenAI-compatible engine");
  }
  const base = backend.replace(/\/+$/, "");

  async function handle(req, res) {
    if (!hostIsLoopback(req.headers.host)) return sendJson(res, 403, { error: "host not allowed" });
    const { pathname } = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    if (pathname !== JEV_LOCAL_PATH) return sendJson(res, 404, { error: "not found" });
    if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" }, { Allow: "POST" });
    if (!isJsonContentType(req.headers["content-type"])) {
      return sendJson(res, 415, { error: "content-type must be application/json" });
    }
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: "body is not JSON" });
    }
    if (payload === null || typeof payload !== "object") return sendJson(res, 400, { error: "body must be an object" });
    const entries = validateQuestions(payload.questions);
    const answered = await Promise.all(entries.map(([name, question]) => answerQuestion({
      name,
      question,
      state: payload.state,
      base,
      model,
      fetchFn,
      timeoutMs,
      log,
    })));
    const answers = {};
    entries.forEach(([name], index) => {
      answers[name] = answered[index];
    });
    return sendJson(res, 200, { answers, model });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.end();
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });
}

function portFromArgs(argv) {
  const at = argv.indexOf("--port");
  const raw = at === -1 ? undefined : argv[at + 1];
  const port = Number(raw);
  if (!/^\d+$/.test(String(raw)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("usage: node scripts/jev-local-server.mjs --port <1-65535>");
  }
  return port;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
// Kept in a function, not top-level await: scripts pulled into the CLI bundle must stay free of it.
function runAsMain() {
  try {
    const port = portFromArgs(process.argv);
    const backend = process.env.OMC_JEV_LOCAL_BACKEND;
    if (!backend) throw new Error("OMC_JEV_LOCAL_BACKEND is not set: give the base URL of an OpenAI-compatible engine");
    if (!isLocalEndpoint(backend) && externalLlmDisabled(process.cwd(), process.env)) {
      throw new Error("OMC_JEV_LOCAL_BACKEND is a remote address and security.disableExternalLLM is set: the engine must be on this machine (127.0.0.1, localhost or [::1])");
    }
    const model = process.env.OMC_JEV_LOCAL_MODEL || JEV_LOCAL_DEFAULT_MODEL;
    const server = createJevLocalServer({ backend, model });
    server.listen(port, LOOPBACK_HOST, () => {
      console.log(`listening http://${LOOPBACK_HOST}:${port}${JEV_LOCAL_PATH}`);
    });
  } catch (error) {
    console.error(`[jev-local] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (isMain) runAsMain();
