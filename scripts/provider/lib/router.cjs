'use strict';
// Request routing in the gateway. A request whose model is one of profile.router.virtualModels goes to the router module
// (profile.router.module): route(request, ctx) answers the model id the provider gets, optionally an effort and a state. The
// state comes back in `request.state` on the next request of the same Claude Code session. The gateway checks the answer,
// stores the session state before the request is sent, and writes one journal row per decision (no request content).
// Requests for other models, other paths and other methods pass unchanged. Nothing here reads a key or touches the network.

const { createHash } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { sessionName } = require('./accounts.cjs');
const { parseBody, replaceModel } = require('./fallback-route.cjs');

const TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// A request whose body is the same as the previous routed request of its session within this window is a retry.
const RETRY_WINDOW_MS = 60_000;
// A session state older than this is not read.
const STATE_TTL_MS = 7 * 24 * 3600_000;

class RouteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RouteError';
    this.code = code; // 'timeout' | 'exception' | 'invalid' | 'state'
  }
}

// The module file must export route(); the error names the file's problem only.
function loadModule(file) {
  const mod = require(file);
  if (mod === null || typeof mod !== 'object' || typeof mod.route !== 'function') {
    throw new Error('the router module exports no route function');
  }
  return mod;
}

const routeDir = (stateDir) => join(stateDir, 'route');
const stateFile = (stateDir, session) => join(routeDir(stateDir), `${session}.json`);

function ensureRouteDir(stateDir) {
  mkdirSync(routeDir(stateDir), { recursive: true, mode: 0o700 });
}

// The state of a session as { model, digest, at, state }, or null when there is none or it is older than STATE_TTL_MS.
function readState(stateDir, session, now) {
  let record;
  try {
    record = JSON.parse(readFileSync(stateFile(stateDir, session), 'utf8'));
  } catch {
    return null;
  }
  if (record === null || typeof record !== 'object' || typeof record.at !== 'number' || now - record.at > STATE_TTL_MS) return null;
  return record;
}

// Replaces the state file whole (0600), so a reader never sees half of it.
function writeState(stateDir, session, record) {
  ensureRouteDir(stateDir);
  const file = stateFile(stateDir, session);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// One journal row per decision. The journal is an audit record: a failure to write it is not a reason to fail the request.
function writeJournal(stateDir, row, logger) {
  try {
    ensureRouteDir(stateDir);
    appendFileSync(join(routeDir(stateDir), 'journal.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    logger.line(`route journal row not written: ${error.code ?? 'error'}`);
  }
}

const hasTools = (doc) => Array.isArray(doc.tools) && doc.tools.length > 0;

const lastMessage = (doc) => (Array.isArray(doc.messages) && doc.messages.length > 0 ? doc.messages[doc.messages.length - 1] : null);

const endsWithToolResult = (doc) => {
  const last = lastMessage(doc);
  return last !== null && last.role === 'user' && Array.isArray(last.content) && last.content.some((block) => block?.type === 'tool_result');
};

const hasImages = (doc) => Array.isArray(doc.messages)
  && doc.messages.some((message) => Array.isArray(message?.content) && message.content.some((block) => block?.type === 'image'));

// direct: no tools (a side request); retry: the body repeats the previous routed request of the session; continuation: the
// last message answers a tool call; user: anything else.
function reasonOf(doc, digest, prior, now) {
  if (!hasTools(doc)) return 'direct';
  if (prior !== null && prior.digest === digest && now - prior.at <= RETRY_WINDOW_MS) return 'retry';
  return endsWithToolResult(doc) ? 'continuation' : 'user';
}

// The module's answer, bounded by timeoutMs. A throw, a rejection or the timer ends the call with a RouteError.
function callModule(mod, request, ctx, timeoutMs) {
  let timer = null;
  const limit = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new RouteError('timeout', 'the router did not answer in time')), timeoutMs);
  });
  const answer = Promise.resolve().then(() => mod.route(request, ctx)).catch(() => {
    throw new RouteError('exception', 'the router failed');
  });
  return Promise.race([answer, limit]).finally(() => clearTimeout(timer));
}

// The answer names a model id of the profile's tiers and, when given, a known effort.
function checkAnswer(answer, ids) {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) throw new RouteError('invalid', 'the router answer is not an object');
  if (!ids.includes(answer.model)) throw new RouteError('invalid', 'the router answer names no model of the profile');
  if (answer.effort !== undefined && !EFFORTS.includes(answer.effort)) throw new RouteError('invalid', 'the router answer names an unknown effort');
}

// The router of one gateway. models is profile.models (the three tiers); virtualModels are the ids that enter the route.
// route(body, { method, pathOnly, session, agentId }) resolves null when the request passes unchanged, otherwise
// { body, model, reason, effort }; it rejects with a RouteError, and the caller answers 502 with no provider request.
function createRouter({ stateDir, mod, virtualModels, timeoutMs, models, logger, now = () => Date.now() }) {
  const virtual = new Set(virtualModels);
  const tierModels = {};
  for (const tier of TIERS) tierModels[tier] = models[tier].id;
  const ids = TIERS.map((tier) => tierModels[tier]);
  const ctx = { models: tierModels };

  async function route(body, { method, pathOnly, session, agentId }) {
    if (method !== 'POST' || pathOnly !== '/v1/messages') return null;
    const doc = parseBody(body);
    if (doc === null || !virtual.has(doc.model)) return null;
    const at = now();
    const digest = createHash('sha256').update(body).digest('hex');
    const stateSession = sessionName(session);
    const prior = stateSession === null ? null : readState(stateDir, stateSession, at);
    const reason = reasonOf(doc, digest, prior, at);
    const effort = typeof doc.output_config?.effort === 'string' ? doc.output_config.effort : null;
    const request = {
      model: doc.model,
      effort,
      reason,
      previous: prior === null ? null : prior.model,
      state: prior === null ? null : prior.state,
      sessionId: stateSession,
      agentId: typeof agentId === 'string' ? agentId : null,
      messages: Array.isArray(doc.messages) ? doc.messages : [],
      hasImages: hasImages(doc),
    };
    let answer;
    try {
      answer = await callModule(mod, request, ctx, timeoutMs);
      checkAnswer(answer, ids);
    } catch (error) {
      const failure = error instanceof RouteError ? error : new RouteError('invalid', 'the router answer is not usable');
      writeJournal(stateDir, { ts: new Date(at).toISOString(), session: stateSession, reason, outcome: 'error', code: failure.code }, logger);
      throw failure;
    }
    let next = replaceModel(body, answer.model);
    if (next === null) throw new RouteError('invalid', 'the request body has no single model string');
    if (answer.effort !== undefined) {
      const sent = JSON.parse(next.toString('utf8'));
      sent.output_config = { ...(sent.output_config ?? {}), effort: answer.effort };
      next = Buffer.from(JSON.stringify(sent), 'utf8');
    }
    // A direct request is routed but leaves the session state as it is.
    if (reason !== 'direct' && stateSession !== null) {
      try {
        writeState(stateDir, stateSession, { model: answer.model, digest, at, state: answer.state ?? null });
      } catch {
        throw new RouteError('state', 'the route state could not be written');
      }
    }
    const sentEffort = answer.effort ?? effort;
    writeJournal(stateDir, { ts: new Date(at).toISOString(), session: stateSession, reason, model: answer.model, effort: sentEffort, outcome: 'routed' }, logger);
    return { body: next, model: answer.model, reason, effort: sentEffort };
  }

  return { route };
}

module.exports = { createRouter, loadModule, RouteError, EFFORTS, RETRY_WINDOW_MS, STATE_TTL_MS };
