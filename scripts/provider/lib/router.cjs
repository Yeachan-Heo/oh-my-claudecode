'use strict';
// Request routing in the gateway. A request whose model is one of profile.router.virtualModels goes to the router module
// (profile.router.module): route(request, ctx) answers the model id the provider gets, optionally an effort and a state. The
// state comes back in `request.state` on the next request of the same Claude Code session. The gateway checks the answer,
// stores the session state before the request is sent, and writes one journal row per decision (no request content).
// Requests for other models, other paths and other methods pass unchanged. Nothing here reads a key or touches the network.

const { createHash } = require('node:crypto');
const { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { Transform } = require('node:stream');
const { sessionName } = require('./accounts.cjs');
const { parseBody, replaceModel } = require('./fallback-route.cjs');

const TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// A request whose body is the same as the previous routed request of its session within this window is a retry.
const RETRY_WINDOW_MS = 60_000;
// A session state older than this is not read.
const STATE_TTL_MS = 7 * 24 * 3600_000;
// The first event of an answer that is streamed is held until it ends; a longer first event is passed on unchanged.
const FIRST_EVENT_LIMIT = 64 * 1024;
// The journal is moved to journal.jsonl.1 (one previous file) when it reaches this size, as the gateway log is.
const JOURNAL_MAX_BYTES = 8 * 1024 * 1024;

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
// The vision settings (provider-proxy.mjs vision) are kept in the same directory: they are the user's, not a session state.
const VISION_SETTINGS_FILE = 'vision-settings.json';
const stateFile = (stateDir, key) => join(routeDir(stateDir), `${key}.json`);

function ensureRouteDir(stateDir) {
  mkdirSync(routeDir(stateDir), { recursive: true, mode: 0o700 });
}

// The state of a session and agent (key, see stateKeyOf) as { model, digest, at, state }, or null when there is none or it is older
// than STATE_TTL_MS.
function readState(stateDir, key, now) {
  let record;
  try {
    record = JSON.parse(readFileSync(stateFile(stateDir, key), 'utf8'));
  } catch {
    return null;
  }
  if (record === null || typeof record !== 'object' || typeof record.at !== 'number' || now - record.at > STATE_TTL_MS) return null;
  return record;
}

// Replaces the state file whole (0600), so a reader never sees half of it.
function writeState(stateDir, key, record) {
  ensureRouteDir(stateDir);
  const file = stateFile(stateDir, key);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// One journal row per decision. The journal is an audit record: a failure to write it is not a reason to fail the request.
function writeJournal(stateDir, row, logger) {
  try {
    ensureRouteDir(stateDir);
    const file = join(routeDir(stateDir), 'journal.jsonl');
    rotateIfFull(file);
    appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    logger.line(`route journal row not written: ${error.code ?? 'error'}`);
  }
}

// At the size cap the journal is renamed to <file>.1, replacing the previous one, before the next row is appended.
function rotateIfFull(file) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    return; // no journal yet
  }
  if (size >= JOURNAL_MAX_BYTES) renameSync(file, `${file}.1`);
}

// The key of the route state: the session, and after a '+' the agent of a subagent. The session name rules allow no '+', so a key is
// unique. Null without a valid session, or when the agent id is not valid: that request keeps no state.
function stateKeyOf(session, agentId) {
  const name = sessionName(session);
  if (name === null) return null;
  if (agentId === undefined || agentId === null) return name;
  const agent = sessionName(agentId);
  return agent === null ? null : `${name}+${agent}`;
}

// Deletes the session state files older than STATE_TTL_MS. It runs when a gateway starts: a stale file is never read again,
// so the directory would otherwise grow for good.
function pruneStates(stateDir, at) {
  const dir = routeDir(stateDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return; // no route directory yet
  }
  for (const name of names) {
    if (name === VISION_SETTINGS_FILE) continue;
    if (!/\.json(\.\d+\.tmp)?$/.test(name)) continue; // a session state, or one left half-written by a gateway that stopped
    const file = join(dir, name);
    try {
      if (at - statSync(file).mtimeMs > STATE_TTL_MS) rmSync(file, { force: true });
    } catch {
      // removed or unreadable meanwhile: nothing to prune
    }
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

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The model of a routed answer is the virtual id the client asked for: the message_start event of a stream (the first
// event) names it. Any other event, or a message_start without a model, is returned unchanged.
function rewriteFirstEvent(event, model) {
  return event.replace(/^data: ?(.*)$/m, (line, json) => {
    let doc;
    try {
      doc = JSON.parse(json);
    } catch {
      return line;
    }
    if (!isPlain(doc) || doc.type !== 'message_start' || !isPlain(doc.message) || typeof doc.message.model !== 'string') return line;
    doc.message.model = model;
    return `data: ${JSON.stringify(doc)}`;
  });
}

// The top-level model of a JSON answer set to the virtual id; null when the text is not a JSON object with a model.
function rewriteJsonModel(text, model) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlain(doc) || typeof doc.model !== 'string') return null;
  doc.model = model;
  return JSON.stringify(doc);
}

// The end of the first event of the bytes: the index after its blank line, or -1. A UTF-8 sequence holds no ASCII byte, so the search on
// the latin1 view of the bytes finds the same line ends as on the text, and a cut between chunks never breaks a character.
function eventEnd(bytes) {
  const match = /\r?\n\r?\n/.exec(bytes.toString('latin1'));
  return match === null ? -1 : match.index + match[0].length;
}

// A comment, a ping, or a data line whose JSON is a ping. Such events come before message_start and are passed on unchanged.
function isLeadEvent(event) {
  return event.split(/\r?\n/).every((line) => {
    if (line === '' || line.startsWith(':') || /^event: ?ping$/.test(line)) return true;
    const data = /^data: ?(.*)$/.exec(line);
    if (data === null) return false;
    let doc;
    try {
      doc = JSON.parse(data[1]);
    } catch {
      return false;
    }
    return isPlain(doc) && doc.type === 'ping';
  });
}

// Passes an event stream through and rewrites its first event that is not a lead event (see rewriteFirstEvent). The bytes are held
// until that event ends, at most FIRST_EVENT_LIMIT of them; a longer first event, and everything after it, is passed on unchanged.
class FirstEventRewriter extends Transform {
  constructor(model) {
    super();
    this.model = model;
    this.pending = Buffer.alloc(0);
    this.open = true;
  }

  // The output for the held bytes. Lead events go out as they are; the first other event is rewritten and closes the rewriter. `final`
  // is the end of the stream: a partial event is then the first event.
  drain(final) {
    const out = [];
    while (this.open && this.pending.length > 0) {
      const found = eventEnd(this.pending);
      if (found === -1 && !final && this.pending.length <= FIRST_EVENT_LIMIT) break;
      const end = found === -1 ? this.pending.length : found;
      if (end > FIRST_EVENT_LIMIT) {
        this.open = false;
        break;
      }
      const raw = this.pending.subarray(0, end);
      this.pending = this.pending.subarray(end);
      const text = raw.toString('utf8');
      if (found !== -1 && isLeadEvent(text)) {
        out.push(raw);
        continue;
      }
      const rewritten = rewriteFirstEvent(text, this.model);
      out.push(rewritten === text ? raw : Buffer.from(rewritten, 'utf8'));
      this.open = false;
    }
    if (!this.open && this.pending.length > 0) {
      out.push(this.pending);
      this.pending = Buffer.alloc(0);
    }
    return Buffer.concat(out);
  }

  _transform(chunk, _encoding, done) {
    if (!this.open) {
      done(null, chunk);
      return;
    }
    this.pending = Buffer.concat([this.pending, chunk]);
    const out = this.drain(false);
    done(null, out.length > 0 ? out : undefined);
  }

  // A stream that ends before the first event has its blank line is still an event: it is rewritten here too.
  _flush(done) {
    const out = this.drain(true);
    if (out.length > 0) this.push(out);
    done();
  }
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
  pruneStates(stateDir, now());
  const virtual = new Set(virtualModels);
  // A tier without its own model (haiku is optional) takes the sonnet model, as the rest of the gateway does.
  const tierModels = {};
  for (const tier of TIERS) tierModels[tier] = (models[tier] ?? models.sonnet).id;
  const ids = TIERS.map((tier) => tierModels[tier]);
  const ctx = { models: tierModels };

  // A count_tokens request for a virtual id goes on with the model of the profile's default tier. The module is not asked and no state
  // is written.
  function countTokens(body) {
    const doc = parseBody(body);
    if (doc === null || !virtual.has(doc.model)) return null;
    const model = tierModels[models.default] ?? tierModels.sonnet;
    const next = replaceModel(body, model);
    if (next === null) throw new RouteError('invalid', 'the request body has no single model string');
    return { body: next, model, reason: 'direct', effort: null, from: doc.model };
  }

  async function route(body, { method, pathOnly, session, agentId }) {
    if (method !== 'POST') return null;
    if (pathOnly === '/v1/messages/count_tokens') return countTokens(body);
    if (pathOnly !== '/v1/messages') return null;
    const doc = parseBody(body);
    if (doc === null || !virtual.has(doc.model)) return null;
    const at = now();
    const digest = createHash('sha256').update(body).digest('hex');
    const stateSession = sessionName(session);
    const stateKey = stateKeyOf(session, agentId);
    const prior = stateKey === null ? null : readState(stateDir, stateKey, at);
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
    if (reason !== 'direct' && stateKey !== null) {
      try {
        writeState(stateDir, stateKey, { model: answer.model, digest, at, state: answer.state ?? null });
      } catch {
        throw new RouteError('state', 'the route state could not be written');
      }
    }
    const sentEffort = answer.effort ?? effort;
    writeJournal(stateDir, { ts: new Date(at).toISOString(), session: stateSession, reason, model: answer.model, effort: sentEffort, outcome: 'routed' }, logger);
    return { body: next, model: answer.model, reason, effort: sentEffort, from: doc.model };
  }

  return { route };
}

module.exports = {
  createRouter, loadModule, rewriteFirstEvent, rewriteJsonModel, FirstEventRewriter, RouteError, EFFORTS, RETRY_WINDOW_MS, STATE_TTL_MS,
};
