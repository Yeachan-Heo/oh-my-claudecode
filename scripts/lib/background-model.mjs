/* global process */
/**
 * One model call for the background work: the autonomous memory pipeline and, later, the observer and the tuners.
 *
 * OMC_BACKGROUND_BACKEND=endpoint sends the call to the primary profile of the endpoint registry, through the chat client
 * of scripts/lib/openai-compat-client.mjs. Without it (or with `claude`) the call goes to the claude child of
 * scripts/provider/lib/claude-child.cjs, as before. The text of the messages is masked before it leaves this process.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EndpointProfileError, isLocalEndpoint, keysFor, loadEndpointRegistry, poolOf } from './endpoint-profiles.mjs';
import { MemoryEgressRefused } from './memory-egress.mjs';
import { ProviderCallError, complete } from './openai-compat-client.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import { providerLib } from './provider-lib.mjs';

const { mask } = providerLib('redact.cjs');
const { runClaudeChild } = providerLib('claude-child.cjs');

const BACKENDS = ['claude', 'endpoint'];

/** The backend of the background calls: `claude` (default) or `endpoint`. Any other value is fatal. */
export function backgroundBackendOf(env = process.env) {
  const value = String(env.OMC_BACKGROUND_BACKEND ?? '').trim() || 'claude';
  if (!BACKENDS.includes(value)) throw new ProviderCallError('fatal', 'OMC_BACKGROUND_BACKEND must be claude or endpoint');
  return value;
}

// The last line of the stdout of `claude --output-format json` as an object, or null when it is not one.
function answerObjectOf(result) {
  try {
    const parsed = JSON.parse(String(result.stdout || '').trim().split('\n').pop() ?? '');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** The text and the cost of the answer of `claude --output-format json`, or null when the call failed or the answer is empty or an error. */
export function answerOf(result) {
  if (!result || result.error || result.timedOut || result.code !== 0) return null;
  const parsed = answerObjectOf(result);
  if (!parsed || parsed.is_error || typeof parsed.result !== 'string' || !parsed.result.trim()) return null;
  return { text: parsed.result.trim(), costUsd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : 0 };
}

// What became of a claude call without an answer: 'unstarted' (the binary did not start), 'failed' (the time limit ended it, it
// exited with an error or its answer is an error, is_error) or 'empty' (the call worked, the answer is empty).
function claudeCallOf(call) {
  if (call.error) return 'unstarted';
  return call.timedOut || call.code !== 0 || answerObjectOf(call)?.is_error === true ? 'failed' : 'empty';
}

/**
 * The pool of the endpoint backend: [primary, fallback]. Throws a ProviderCallError: `fatal` when the registry is missing or
 * broken, `refused` when a profile of the pool sends to a remote address without remoteOk (a summary of a session leaves the
 * machine then, so the call does not start). While security.disableExternalLLM is set, a remote fallback is left out of the pool, so
 * nothing leaves the machine; a remote primary is refused, as no local primary stands in for it.
 * `egress` is the MemoryEgress of the memory this call serves (see memory-egress.mjs); it is required, and the switch is read from it
 * at each call.
 */
export function endpointPoolOf(env = process.env, onWarning, egress) {
  if (typeof egress?.disabled !== 'function') throw new ProviderCallError('fatal', 'egress is required for the endpoint backend');
  let registry;
  try {
    registry = loadEndpointRegistry(env, { onWarning });
  } catch (error) {
    throw new ProviderCallError('fatal', error instanceof EndpointProfileError ? error.message : 'endpoint profiles file is broken');
  }
  if (!registry?.primary) throw new ProviderCallError('fatal', 'no endpoint profile: set OMC_ENDPOINT_PROFILES_FILE with a primary profile');
  const disabled = egress.disabled();
  const usable = [];
  for (const profile of poolOf(registry, onWarning)) {
    if (isLocalEndpoint(profile.baseUrl)) {
      usable.push(profile);
      continue;
    }
    if (disabled) {
      if (profile.role === 'primary') {
        throw new ProviderCallError('refused', `endpoint profile "${profile.name}" sends to a remote address; security.disableExternalLLM is set`);
      }
      continue;
    }
    if (!profile.remoteOk) {
      throw new ProviderCallError('refused', `endpoint profile "${profile.name}" sends to a remote address; set remoteOk to allow it`);
    }
    usable.push(profile);
  }
  return usable;
}

/** Why the background calls cannot run with this environment (the endpoint backend only), or undefined when they can. */
export function backgroundRefusal(env = process.env, egress) {
  try {
    if (backgroundBackendOf(env) !== 'endpoint') return undefined;
    // The key check complete() makes per profile, run here so an ambiguous key pool is refused before any session is read.
    for (const profile of endpointPoolOf(env, () => {}, egress)) keysFor(profile, env, profile.role);
    return undefined;
  } catch (error) {
    return error.message;
  }
}

/** Sessions per request of the endpoint backend (the primary profile's batchSize); the claude backend answers one call at a time. */
export function backgroundBatchSize(env = process.env, egress) {
  if (backgroundBackendOf(env) !== 'endpoint') return 1;
  return endpointPoolOf(env, undefined, egress)[0].batchSize;
}

async function defaultHoldFile() {
  return join(await resolveOmcStateRoot(process.cwd()), 'state', 'endpoint-hold.json');
}

// The first use of a remote profile is recorded in the state directory, once per profile name and address. The pipeline runs as a
// detached child of the session start with no terminal, so a line on stderr would be lost. The record names the profile, the
// address and the purpose. Returns true when this call wrote the record.
export function recordFirstUse(stateDir, profile, purpose) {
  if (isLocalEndpoint(profile.baseUrl)) return false;
  const file = join(stateDir, 'endpoint-first-use.json');
  let seen;
  try {
    seen = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    seen = {};
  }
  if (seen[profile.name]?.baseUrl === profile.baseUrl) return false;
  seen[profile.name] = { baseUrl: profile.baseUrl, purpose, at: new Date().toISOString() };
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(seen, null, 2)}\n`);
  return true;
}

// The sender of the endpoint requests. Without the switch every request goes through the egress object. Under the switch the pool holds
// local profiles only (see endpointPoolOf), and a local address is sent by the global fetch with redirect 'error', as egress.fetch would
// refuse localhost, which no machine leaves. Any other address under the switch is refused here as well.
function sendOf(egress) {
  return (url, init) => {
    if (!egress.disabled()) return egress.fetch(url, init, 'allow');
    if (!isLocalEndpoint(url)) throw new MemoryEgressRefused('Memory egress refused: security.disableExternalLLM applies to this remote address.');
    return globalThis.fetch(url, { ...init, redirect: 'error' });
  };
}

/**
 * One background call. `messages` is [{role, content}]. For the claude backend the system messages form the role and the
 * other messages the prompt. Resolves { text, costUsd, backend, profile? }; throws ProviderCallError (kind retriable,
 * exhausted, fatal or refused). An error of the claude backend also carries `claudeCall` (unstarted, failed or empty).
 * `egress` is required for the endpoint backend (see endpointPoolOf).
 */
export async function completeInBackground({ purpose, messages, model, maxTurns = 1, env = process.env, holdFile, timeoutMs, onWarning, egress }) {
  const outgoing = messages.map(({ role, content }) => ({ role, content: mask(String(content ?? '')) }));
  if (backgroundBackendOf(env) === 'claude') {
    const role = outgoing.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
    const prompt = outgoing.filter((message) => message.role !== 'system').map((message) => message.content).join('\n');
    const call = await runClaudeChild({ env, role, model, prompt, maxTurns });
    const answer = answerOf(call);
    if (!answer) throw Object.assign(new ProviderCallError('fatal', `${purpose}: the claude call gave no answer`), { claudeCall: claudeCallOf(call) });
    return { text: answer.text, costUsd: answer.costUsd, backend: 'claude' };
  }
  const pool = endpointPoolOf(env, onWarning, egress);
  const holdPath = holdFile ?? (await defaultHoldFile());
  // Every profile of the pool is recorded before the first call: a fallback may take the text after a hold or a 401.
  for (const profile of pool) recordFirstUse(dirname(holdPath), profile, purpose);
  const reply = await complete({ pool, messages: outgoing, env, holdFile: holdPath, timeoutMs, fetchImpl: sendOf(egress) });
  return { text: reply.text, costUsd: 0, backend: 'endpoint', profile: reply.profile };
}
