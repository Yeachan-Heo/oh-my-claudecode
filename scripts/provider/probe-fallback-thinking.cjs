#!/usr/bin/env node
'use strict';
// Owner probe of the fallback route with thinking blocks (docs/PROVIDER-WORKERS.md, "fallbackProfile"). The gateway never sends a
// history with a thinking block to the fallback profile (lib/fallback-route.cjs, hasThinkingBlock). This probe asks the two
// providers whether they take such a history. It calls the named profile and its fallbackProfile directly, not through the gateway.
//
// Usage: node scripts/provider/probe-fallback-thinking.cjs --profile NAME [--yes] [--limit N] [--help]
//   Without --yes it prints the planned calls, the hosts and the thinking field of each call, reads no key and sends nothing.
//   With --yes it sends the calls in order, prints the usage of each one, and then one verdict per direction:
//     accepted      the replay (history with the thinking block) is answered 2xx and so is the control
//     refused       the replay is answered 400 or 422 with error type invalid_request_error, and the control is answered 2xx
//     inconclusive  anything else: no answer, a dropped connection, 401, 403, 404, 408, 429, 5xx or 529, an unreadable 2xx,
//                   a 400 or 422 of another error type, a call not sent (--limit), or a failed control; the line gives the reason
//   A direction has three calls: one asks its source profile for an answer with a signed thinking block; one replays that history
//   to the other profile with the model of the same tier; one replays it without the thinking blocks (the control).
//   Six calls at most. --limit N (1 to 6, default 6) caps the calls sent. Translated profiles (wireApi other than anthropic) are refused.
//   The key is the first account's key of each profile (readKey reads the first account; this probe cannot pick another one).
//   Keys and headers are never printed; an error prints the HTTP status and the error type only.
// Exit 0 when the probe ran and printed its verdicts (or --help), 2 on a bad argument or a profile that cannot be probed.

const { loadProfile, isKeyless, translatesModels } = require('./lib/profile.cjs');
const { readKey } = require('./lib/settings.cjs');
const { mapModel } = require('./lib/fallback-route.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const TIER = 'sonnet';
// The budget is the smallest the API takes; max_tokens must be above it, so every call stays small.
const BUDGET_THINKING = Object.freeze({ type: 'enabled', budget_tokens: 1024 });
const ADAPTIVE_THINKING = Object.freeze({ type: 'adaptive' });
// Claude Opus 4.5 and Haiku 4.5 answer adaptive thinking with 400 and take only the budget form. Every other model takes adaptive thinking
// (docs: Thinking configuration, "Thinking types by model").
const BUDGET_ONLY_MODEL = /claude-(?:opus|haiku)-4-5(?:-|$)/;
const MAX_TOKENS = 1280;
const MAX_CALLS = 6;
const CALL_TIMEOUT_MS = 120000;
const ANTHROPIC_VERSION = '2023-06-01';
// A multistep question: a one-fact question can get no thinking block at all under adaptive thinking.
const QUESTION = 'A $120 jacket is 25% off, and I have a $15 coupon. Sales tax is 8%. Which should the store apply first for the lowest total, and what do I pay?';
const FOLLOW_UP = 'Reply with the word OK.';
const DIRECTIONS = Object.freeze([
  Object.freeze({ from: 'main', to: 'fallback' }),
  Object.freeze({ from: 'fallback', to: 'main' }),
]);
// Only a replay the provider refused as malformed is a refusal of the history; every other failure says nothing about it.
const REFUSAL_STATUS = Object.freeze([400, 422]);
const REFUSAL_TYPE = 'invalid_request_error';
// The variables that belong to the gateway's own profile; dropped for the fallback profile as provider-proxy.mjs fallbackEnvOf does.
const GATEWAY_ONLY_ENV = ['OMC_PROVIDER_STATE_DIR', 'OMC_PROVIDER_API_KEY_FILE', 'OMC_PROVIDER_BASE_URL', 'OMC_PROVIDER_ROUTER'];
const THINKING_TYPES = ['thinking', 'redacted_thinking'];
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const SAFE_ERROR_TYPE = /^[a-z_]{1,64}$/;
const USAGE = 'usage: probe-fallback-thinking.cjs --profile NAME [--yes] [--limit N] [--help]';
const HELP = [
  USAGE,
  '',
  'Sends to the main profile NAME and to its accountPool.fallbackProfile, to see whether each takes a history with a thinking block',
  'from the other one.',
  'Without --yes: prints the planned calls, the two hosts and the thinking field of each call; reads no key; sends nothing.',
  'With --yes: sends at most six calls (--limit N, 1 to 6, default 6), prints the usage of each, then accepted, refused or inconclusive per direction.',
  'The verdict covers a history without a tool loop (no tool_use or tool_result block); it does not show that a session switched in the middle of a tool loop takes thinking blocks.',
  'Key: the first account of each profile is used (readKey reads the first account; there is no --account option).',
].join('\n');

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseArgs(argv) {
  const args = { profile: null, yes: false, limit: MAX_CALLS, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--yes') {
      args.yes = true;
    } else if (arg === '--profile' && argv[i + 1] !== undefined) {
      args.profile = argv[i + 1];
      i += 1;
    } else if (arg === '--limit' && argv[i + 1] !== undefined) {
      const limit = Number(argv[i + 1]);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CALLS) return { error: `--limit expects a whole number from 1 to ${MAX_CALLS}` };
      args.limit = limit;
      i += 1;
    } else {
      return { error: `unknown or incomplete argument: ${arg}\n${USAGE}` };
    }
  }
  if (args.help) return args;
  return args.profile ? args : { error: USAGE };
}

function fallbackEnvOf(env) {
  const copy = { ...env };
  for (const name of GATEWAY_ONLY_ENV) delete copy[name];
  return copy;
}

// The named profile and its accountPool.fallbackProfile. Throws with the reason when the pair cannot be probed.
function loadPair(env, name) {
  const main = loadProfile(env, { name }).profile;
  const fallbackName = main.accountPool.fallbackProfile;
  if (fallbackName === null) throw new Error(`profile "${name}" has no accountPool.fallbackProfile: there is no pair to probe`);
  const fallbackEnv = fallbackEnvOf(env);
  const fallback = loadProfile(fallbackEnv, { name: fallbackName, file: main.file }).profile;
  for (const profile of [main, fallback]) {
    if (translatesModels(profile)) throw new Error(`profile "${profile.name}" translates its models (wireApi other than anthropic); the probe covers anthropic profiles only`);
  }
  return { main, fallback, fallbackEnv };
}

// The key of a profile, read in memory through the key helper. A keyless profile sends no key.
function keyOf(profile, env) {
  if (isKeyless(profile)) return null;
  const read = readKey(profile, env);
  if (read.error) throw new Error(read.error);
  return read.key;
}

const host = (profile) => new URL(profile.baseUrl).host;

const isSignedThinking = (block) => isPlain(block)
  && ((block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '')
    || (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data !== ''));
const isThinkingBlock = (block) => isPlain(block) && THINKING_TYPES.includes(block.type);

// The thinking field of a call: the profile's own extraBody.thinking when it has one, else the form that the model takes.
function thinkingOf(profile, model) {
  if (isPlain(profile.extraBody) && profile.extraBody.thinking !== undefined) return profile.extraBody.thinking;
  return BUDGET_ONLY_MODEL.test(model) ? BUDGET_THINKING : ADAPTIVE_THINKING;
}

// The same history with every thinking block removed: the control differs from the replay by those blocks only.
function withoutThinking(messages) {
  return messages.map((message) => (Array.isArray(message.content)
    ? { ...message, content: message.content.filter((block) => !isThinkingBlock(block)) }
    : message));
}

// The error type of a failed answer when it is a plain word; the message is never read out.
function errorTypeOf(text) {
  try {
    const type = JSON.parse(text)?.error?.type;
    return typeof type === 'string' && SAFE_ERROR_TYPE.test(type) ? type : 'unknown_error';
  } catch {
    return 'unknown_error';
  }
}

function usageLine(usage) {
  const counts = isPlain(usage) ? USAGE_FIELDS.filter((field) => Number.isSafeInteger(usage[field])).map((field) => `${field}=${usage[field]}`) : [];
  return counts.length > 0 ? counts.join(' ') : 'no usage counts in the answer';
}

// Prints a failed call and returns its result. `extra` carries the status and the error type of a provider error answer.
function failed(out, label, error, extra = {}) {
  out(`${label}: ${error}`);
  return { ok: false, status: null, type: null, error, ...extra };
}

// One Messages call to a side. Returns { ok: true, content } for a readable 2xx answer, otherwise the failed result of `failed`.
async function send(out, label, side, model, messages, budget) {
  if (budget.left <= 0) return { ok: false, status: null, type: null, error: 'not sent: --limit reached' };
  budget.left -= 1;
  const { profile, key } = side;
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    ...(profile.extraHeaders ?? {}),
    ...(key ? { authorization: `Bearer ${key}` } : {}),
  };
  const payload = { ...(profile.extraBody ?? {}), model, max_tokens: MAX_TOKENS, thinking: thinkingOf(profile, model), messages, stream: false };
  let response;
  let text;
  try {
    response = await fetch(`${profile.baseUrl.replace(/\/+$/, '')}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    text = await response.text();
  } catch {
    return failed(out, label, 'no answer (transport error or timeout)');
  }
  if (!response.ok) {
    const type = errorTypeOf(text);
    return failed(out, label, `http ${response.status} ${type}`, { status: response.status, type });
  }
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!isPlain(json) || !Array.isArray(json.content)) {
    return failed(out, label, `http ${response.status}, the answer is not a Messages answer`);
  }
  out(`${label}: http ${response.status}, ${usageLine(json.usage)}`);
  return { ok: true, content: json.content };
}

// The plan line of a direction: the model and the thinking field of each call. Reads no key and sends nothing.
function planLine(dir, pair) {
  const profiles = { main: pair.main, fallback: pair.fallback };
  const label = `${dir.from} -> ${dir.to}`;
  const source = profiles[dir.from];
  const target = profiles[dir.to];
  const sourceModel = source.models[TIER].id;
  const targetModel = mapModel(source, target, sourceModel);
  if (targetModel === null) return `${label}: no calls (the ${TIER} model has no single id in ${target.name})`;
  return `${label}: answer ${sourceModel} with thinking ${JSON.stringify(thinkingOf(source, sourceModel))}; replay and control ${targetModel} with thinking ${JSON.stringify(thinkingOf(target, targetModel))}`;
}

// Runs one direction and returns its verdict line.
async function probeDirection(out, dir, sides, budget) {
  const label = `${dir.from} -> ${dir.to}`;
  const source = sides[dir.from];
  const target = sides[dir.to];
  const sourceModel = source.profile.models[TIER].id;
  const targetModel = mapModel(source.profile, target.profile, sourceModel);
  if (targetModel === null) return `${label}: inconclusive (the ${TIER} model has no single id in ${target.profile.name})`;

  const question = { role: 'user', content: QUESTION };
  const first = await send(out, `${label}, thinking answer`, source, sourceModel, [question], budget);
  if (!first.ok) return `${label}: inconclusive (no answer with a thinking block: ${first.error})`;
  if (!first.content.some(isThinkingBlock)) return `${label}: inconclusive (the first answer has no thinking block: nothing to replay)`;
  if (!first.content.some(isSignedThinking)) return `${label}: inconclusive (the first answer's thinking block has no signature)`;

  const history = [question, { role: 'assistant', content: first.content }, { role: 'user', content: FOLLOW_UP }];
  const replay = await send(out, `${label}, replay`, target, targetModel, history, budget);
  const control = await send(out, `${label}, control`, target, targetModel, withoutThinking(history), budget);
  if (!control.ok) return `${label}: inconclusive (control: ${control.error}; replay: ${replay.ok ? 'answered' : replay.error})`;
  if (replay.ok) return `${label}: accepted (control answered)`;
  if (REFUSAL_STATUS.includes(replay.status) && replay.type === REFUSAL_TYPE) {
    return `${label}: refused (replay http ${replay.status} ${replay.type}; control answered)`;
  }
  return `${label}: inconclusive (replay: ${replay.error}; control answered)`;
}

async function main(argv, env = process.env, out = (line) => console.log(line), err = (line) => console.error(line)) {
  const args = parseArgs(argv);
  if (args.error) {
    err(args.error);
    return 2;
  }
  if (args.help) {
    out(HELP);
    return 0;
  }
  let pair;
  try {
    pair = loadPair(env, args.profile);
  } catch (error) {
    err(`probe-fallback-thinking: ${error.message}`);
    return 2;
  }
  const planned = Math.min(args.limit, MAX_CALLS);
  out(`main profile ${pair.main.name} at ${host(pair.main)}; fallback profile ${pair.fallback.name} at ${host(pair.fallback)}`);
  out(`${planned} calls at most: per direction a thinking answer, a replay of its history to the other profile, and a control without the thinking blocks`);
  for (const dir of DIRECTIONS) out(planLine(dir, pair));
  if (!args.yes) {
    out('nothing sent; run again with --yes to send them');
    return 0;
  }
  let sides;
  try {
    sides = {
      main: { profile: pair.main, key: keyOf(pair.main, env) },
      fallback: { profile: pair.fallback, key: keyOf(pair.fallback, pair.fallbackEnv) },
    };
  } catch (error) {
    err(`probe-fallback-thinking: ${error.message}; nothing sent`);
    return 2;
  }
  const budget = { left: planned };
  for (const dir of DIRECTIONS) out(await probeDirection(out, dir, sides, budget));
  return 0;
}

module.exports = { main };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
