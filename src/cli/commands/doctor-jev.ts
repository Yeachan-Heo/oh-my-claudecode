/**
 * `omc doctor jev` - diagnose the Jev configuration: the API key, the endpoint and the model.
 *
 * The only Jev command that sends a request: one probe to the configured endpoint. The probe
 * is sent only when a key is set or the endpoint is a literal loopback address (which needs no
 * key), Jev is not switched off and at least one point is enabled, because a key alone sends
 * nothing. The key is sent only to a remote endpoint. The probe carries a fixed question and no
 * user data. Its output
 * never shows the key, a part of it, or the body of a response. The name of the model that a 2xx
 * answer names is shown as the log shows it (servedModelForLog), or withheld when it holds the key
 * or is not a plain name; it is compared with the calibration version of the enabled points
 * (scripts/lib/jev-points.mjs). Every check passes withholdKeyFragments before it is returned, so its id, status and message
 * are checked whatever the field. The JSON output prints the literal null when a property name holds part of the key (shownJson).
 * Every line of the text, the heading and the error line pass shownLine, so no line shows a
 * part of the key. Each check line is checked whole as it is printed, its mark included. A notice that the state
 * directories both exist passes keyCheckedWarning before it is printed.
 */

import { colors } from '../utils/formatting.js';
import { endpointProfileText, isJevEnabled, parseJevConfig, type JevConfig } from '../../hooks/jev/config.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { serializeQuestions } from '../../hooks/jev/client.js';
import type { JevQuestions } from '../../hooks/jev/types.js';
import { servedModelForLog } from '../../../scripts/lib/jev-private-paths.mjs';
import { holdsPartOfKey } from '../../../scripts/lib/jev-key-check.mjs';
import { jevEnvironment, type JevSettingsFile } from '../../hooks/jev/live-state.js';
import { apiKeyIsSet, displayEndpoint, EMPTY_KEY_TEXT, endpointNotUsed, ignoredPointNames, jevPointStates, jevProjectDir, keyCheckedWarning, NOT_RECORDED, shownJson, shownLine, shownUnlessKey, withholdKeyFragments, type JevPointStatus, type JevRegistry } from './jev-status.js';

const PROBE_QUESTIONS: JevQuestions = {
  probe: {
    type: 'noul',
    instructions: 'Connectivity check from the OMC configuration doctor. Nothing is judged.',
    criteria: {
      true: 'The check reached the endpoint.',
      false: 'The check did not reach the endpoint.',
    },
  },
};

// Hosts that may be reached over plain http. Wider than the literal loopback addresses of the key rule
// (isLoopbackJevEndpoint): localhost may use plain http here, yet it is sent the key like any other host.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The body of a 2xx response is read up to this many bytes; a longer body names no served model. */
const MAX_BODY_BYTES = 64 * 1024;
/** A served model name longer than this is withheld, not cut: the skill puts the output into the agent's context. */
const MAX_MODEL_CHARS = 100;
/** The characters a Jev model name uses. A name with others is withheld. */
const MODEL_NAME = /^[A-Za-z0-9._:/@+-]+$/;

export type JevCheckId = 'key' | 'points' | 'endpoint' | 'probe' | 'model';

export interface JevCheck {
  id: JevCheckId;
  /**
   * info: a fact that needs no action (an unrecorded calibration version); warn: a problem; skip: the probe was not sent.
   * When the API key equals one of these words, this holds the withheld placeholder instead (withholdKeyFragments).
   */
  status: 'ok' | 'info' | 'warn' | 'skip';
  message: string;
}

/** What the body of a 2xx answer says: the model it names, no model, or no reading of the body, and why. */
type ServedBody =
  | { kind: 'named'; model: string }
  | { kind: 'unnamed' }
  | { kind: 'unreadable'; reason: 'is empty' | 'is not JSON' | 'is longer than 64 KiB' | 'could not be read' };

/** A served model name as it may be shown: cleaned, or withheld with the reason. */
type ShownModel = { kind: 'shown'; model: string } | { kind: 'withheld'; reason: string };

type ProbeOutcome =
  | { kind: 'response'; httpStatus: number; served: ServedBody | null }
  | { kind: 'timeout' }
  | { kind: 'network'; code: string };

/** The problem with the endpoint that stops the probe, or undefined when the endpoint may receive the key. */
function endpointProblem(endpoint: string, shown: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'not a valid URL';
  }
  if (url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname)) return undefined;
  return `${shown}: must use https, since plain http would send the key unencrypted (plain http is allowed for loopback hosts only)`;
}

function keyCheck(config: JevConfig, env: NodeJS.ProcessEnv): JevCheck {
  const loopback = isLoopbackJevEndpoint(config.endpoint);
  if (config.endpointProfileReason) {
    return { id: 'key', status: 'warn', message: `${endpointNotUsed(config)}: ${endpointProfileText(config.endpointProfileReason)}; no Jev request can be sent` };
  }
  if (config.apiKey === null) {
    if (loopback) return { id: 'key', status: 'ok', message: 'no key needed: the endpoint is a loopback address' };
    if (env.TYPESAFE_API_KEY === '') return { id: 'key', status: 'warn', message: `${EMPTY_KEY_TEXT}, so no Jev request can be sent` };
    return { id: 'key', status: 'warn', message: 'TYPESAFE_API_KEY is not set (in the process environment or the env block of settings.json): no Jev request can be sent' };
  }
  if (loopback) {
    return { id: 'key', status: 'ok', message: 'TYPESAFE_API_KEY is set but not sent: the endpoint is a loopback address' };
  }
  if (config.apiKey.trim() === '') {
    return { id: 'key', status: 'warn', message: 'TYPESAFE_API_KEY is set but blank' };
  }
  if (config.endpointProfile) {
    return { id: 'key', status: 'ok', message: `the key of endpoint profile ${config.endpointProfile} is set (value not shown)` };
  }
  return { id: 'key', status: 'ok', message: 'TYPESAFE_API_KEY is set (value not shown)' };
}

function pointsCheck(config: JevConfig, enabled: number, active: number, ignored: string[]): JevCheck {
  if (config.masterOff) {
    return { id: 'points', status: 'warn', message: 'OMC_JEV=off: every point is off' };
  }
  const ignoredNote = ignored.length > 0 ? `; ignored, unknown points: ${ignored.join(', ')}` : '';
  if (enabled === 0) {
    if ((config.points.size > 0 || config.allPoints) && !isJevEnabled(config)) {
      return { id: 'points', status: 'warn', message: `no point is enabled: the key or the endpoint cannot be used (see the key check)${ignoredNote}` };
    }
    return { id: 'points', status: 'warn', message: `no point is enabled: set OMC_JEV or OMC_JEV_PROFILE (a key alone sends nothing)${ignoredNote}` };
  }
  return { id: 'points', status: 'ok', message: `${enabled} enabled (${active} active, ${enabled - active} shadow)${ignoredNote}` };
}

/** The error code of a failed request, or a fixed word: never the message, which may name the address. */
function networkErrorCode(error: unknown): string {
  const code = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'network error';
}

/** What the body of a 2xx response says about the model. The body is read up to MAX_BODY_BYTES and never printed. */
async function servedBodyOf(response: Response): Promise<ServedBody> {
  const reader = response.body?.getReader();
  if (!reader) return { kind: 'unreadable', reason: 'is empty' };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    let result = await reader.read();
    while (!result.done) {
      total += result.value.byteLength;
      if (total > MAX_BODY_BYTES) return { kind: 'unreadable', reason: 'is longer than 64 KiB' };
      chunks.push(result.value);
      result = await reader.read();
    }
  } catch {
    return { kind: 'unreadable', reason: 'could not be read' };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (total === 0) return { kind: 'unreadable', reason: 'is empty' };
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return { kind: 'unreadable', reason: 'is not JSON' };
  }
  const model = body !== null && typeof body === 'object' ? (body as { model?: unknown }).model : undefined;
  return typeof model === 'string' && model.trim() !== '' ? { kind: 'named', model } : { kind: 'unnamed' };
}

/**
 * The served model name as it may be shown: cleaned as the log cleans it (servedModelForLog), or withheld when it is
 * longer than MAX_MODEL_CHARS, holds part of the key, or is not a plain name once cleaned.
 */
function shownModelOf(raw: string, env: NodeJS.ProcessEnv, apiKey: string | null): ShownModel {
  if (raw.length > MAX_MODEL_CHARS) return { kind: 'withheld', reason: `it is longer than ${MAX_MODEL_CHARS} characters` };
  if (holdsPartOfKey(raw, apiKey)) return { kind: 'withheld', reason: 'it holds part of the key' };
  const clean = servedModelForLog(raw, env) ?? '';
  if (!MODEL_NAME.test(clean)) return { kind: 'withheld', reason: 'it has characters other than letters, digits and . _ : / @ + -' };
  return { kind: 'shown', model: clean };
}

async function probeEndpoint(
  endpoint: string,
  apiKey: string | null,
  model: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // A literal loopback address takes no key, so none is sent there.
        ...(apiKey !== null && !isLoopbackJevEndpoint(endpoint) ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ state: {}, questions: serializeQuestions(PROBE_QUESTIONS), model }),
      // A redirect is not followed: the key must not travel to another address.
      redirect: 'manual',
      signal: controller.signal,
    });
    // The body is read for the model name of a 2xx answer only; any other body is dropped unread. The body is never printed.
    const served = response.ok ? await servedBodyOf(response) : null;
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
    return { kind: 'response', httpStatus: response.status, served };
  } catch (error) {
    return controller.signal.aborted ? { kind: 'timeout' } : { kind: 'network', code: networkErrorCode(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** The probe's result. keySent says whether the request carried the key, so that the messages do not claim it did. */
function probeCheck(outcome: ProbeOutcome, timeoutMs: number, keySent: boolean): JevCheck {
  if (outcome.kind === 'timeout') {
    return { id: 'probe', status: 'warn', message: `no response within ${timeoutMs} ms (OMC_JEV_TIMEOUT_MS)` };
  }
  if (outcome.kind === 'network') {
    return { id: 'probe', status: 'warn', message: `no response: ${outcome.code}` };
  }
  const { httpStatus } = outcome;
  if (httpStatus >= 200 && httpStatus < 300) {
    return {
      id: 'probe',
      status: 'ok',
      message: keySent ? `HTTP ${httpStatus}: endpoint reachable, key accepted` : `HTTP ${httpStatus}: endpoint reachable (no key is sent to a loopback address)`,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      id: 'probe',
      status: 'warn',
      message: keySent ? `HTTP ${httpStatus}: the key was rejected` : `HTTP ${httpStatus}: the loopback endpoint refused the request (no key is sent to it)`,
    };
  }
  if (httpStatus >= 300 && httpStatus < 400) {
    return {
      id: 'probe',
      status: 'warn',
      message: keySent
        ? `HTTP ${httpStatus}: redirect not followed, so the probe failed and the key was not sent to the new address`
        : `HTTP ${httpStatus}: redirect not followed, so the probe failed`,
    };
  }
  return { id: 'probe', status: 'warn', message: `HTTP ${httpStatus}: the endpoint answered with an error` };
}

/**
 * The served model against the calibration version of each enabled point. A point whose version is not recorded
 * is information (one message for all of them). A recorded version that differs is a warning, one message per
 * version. A retired point is not compared: the registry no longer judges its thresholds, and the status shows it
 * as "retired, enabled".
 */
function calibrationProblems(served: string, enabled: JevPointStatus[]): { warn: string[]; info: string[] } {
  const unrecorded: string[] = [];
  const differing = new Map<string, string[]>();
  for (const point of enabled) {
    if (point.registryStatus === 'retired') continue;
    if (point.calibrationModel === NOT_RECORDED) {
      unrecorded.push(point.name);
    } else if (point.calibrationModel !== served) {
      differing.set(point.calibrationModel, [...(differing.get(point.calibrationModel) ?? []), point.name]);
    }
  }
  return {
    warn: [...differing].map(([calibration, names]) => `served ${served} differs from the calibration version ${calibration} of ${names.join(', ')}`),
    info: unrecorded.length > 0 ? [`calibration version unknown (not recorded in the registry) for ${unrecorded.join(', ')}; served ${served}`] : [],
  };
}

function modelCheck(model: string, outcome: ProbeOutcome, enabled: JevPointStatus[], env: NodeJS.ProcessEnv, apiKey: string | null): JevCheck {
  if (outcome.kind === 'response' && outcome.httpStatus >= 200 && outcome.httpStatus < 300 && outcome.served) {
    const served = outcome.served;
    if (served.kind === 'unnamed') {
      return { id: 'model', status: 'ok', message: `${model} accepted by the endpoint (it named no served model, so the calibration is not compared)` };
    }
    if (served.kind === 'unreadable') {
      return { id: 'model', status: 'info', message: `${model} accepted by the endpoint (the body ${served.reason}, so no served model is read and the calibration is not compared)` };
    }
    const shown = shownModelOf(served.model, env, apiKey);
    if (shown.kind === 'withheld') {
      return { id: 'model', status: 'warn', message: `served model name not shown: ${shown.reason}; not compared` };
    }
    const { warn, info } = calibrationProblems(shown.model, enabled);
    if (warn.length > 0) return { id: 'model', status: 'warn', message: warn.join('; ') };
    if (info.length > 0) return { id: 'model', status: 'info', message: info.join('; ') };
    if (enabled.every((point) => point.registryStatus === 'retired')) {
      return { id: 'model', status: 'ok', message: `${shown.model} served; no enabled point is compared (retired points are skipped)` };
    }
    const retiredNote = enabled.some((point) => point.registryStatus === 'retired') ? ' (retired points are not compared)' : '';
    return { id: 'model', status: 'ok', message: `${shown.model} served; it is the calibration version of every enabled point${retiredNote}` };
  }
  const reason = outcome.kind === 'response' ? `HTTP ${outcome.httpStatus}` : outcome.kind === 'timeout' ? 'no response' : outcome.code;
  return { id: 'model', status: 'warn', message: `${model} not confirmed: ${reason}` };
}

/**
 * The checks of the Jev configuration. The probe runs only when every
 * condition holds: a key or a literal loopback endpoint (which takes no key),
 * Jev not switched off, one enabled point, and an endpoint that may receive
 * the key when there is one. Otherwise the probe and model checks are skipped
 * and say why. A settings file that is unreadable (settingsFile.state) leaves
 * the configuration unknown: the diagnosis throws with the file named, and
 * makes no check.
 */
export async function diagnoseJev(
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch,
  registry?: JevRegistry,
  settingsFile: JevSettingsFile | null = null,
): Promise<JevCheck[]> {
  if (settingsFile?.state === 'unreadable') {
    throw new Error(`settings file ${settingsFile.path} cannot be read, or is not a JSON object whose env block, if any, is an object`);
  }
  const warn = keyCheckedWarning(env);
  // Outside a session the project anchor stands in for CLAUDE_PROJECT_DIR, so the switch reads the project file of the root, as jev status does.
  const config = parseJevConfig({ ...env, CLAUDE_PROJECT_DIR: jevProjectDir(env, warn) }, warn);
  return withholdKeyFragments(await checksOf(config, env, fetchFn, registry), config.apiKey);
}

/** The checks as they are composed from the configuration and the probe; diagnoseJev checks their text before it returns them. */
async function checksOf(config: JevConfig, env: NodeJS.ProcessEnv, fetchFn: typeof fetch, registry?: JevRegistry): Promise<JevCheck[]> {
  const points = jevPointStates(config, registry);
  const enabled = points.filter((point) => point.state !== 'off');
  const active = enabled.filter((point) => point.state === 'active');
  const shownEndpoint = shownUnlessKey(displayEndpoint(config.endpoint, config.apiKey), config.apiKey);
  const shownModel = shownUnlessKey(config.model, config.apiKey);
  const problem = endpointProblem(config.endpoint, shownEndpoint);
  const checks: JevCheck[] = [
    keyCheck(config, env),
    pointsCheck(config, enabled.length, active.length, ignoredPointNames(env, config.masterOff)),
    problem === undefined
      ? { id: 'endpoint', status: 'ok', message: shownEndpoint }
      : { id: 'endpoint', status: 'warn', message: problem },
  ];
  const apiKey = config.apiKey;
  const loopback = isLoopbackJevEndpoint(config.endpoint);
  // The switch withholds a key that is set: the probe is not sent for that reason, not for a missing key.
  const skip = apiKey === null && !loopback
    ? config.endpointProfileReason === 'external_llm_disabled' && apiKeyIsSet(env) ? 'external LLM use is disabled' : 'no key'
    : config.masterOff
      ? 'OMC_JEV=off'
      : enabled.length === 0
        ? 'no point is enabled'
        : problem !== undefined
          ? 'endpoint is not safe for the key'
          : undefined;
  if (skip !== undefined) {
    checks.push({ id: 'probe', status: 'skip', message: `not sent: ${skip}` });
    checks.push({ id: 'model', status: 'skip', message: `${shownModel} not checked: no probe was sent` });
    return checks;
  }
  const outcome = await probeEndpoint(config.endpoint, apiKey, config.model, config.timeoutMs, fetchFn);
  checks.push(probeCheck(outcome, config.timeoutMs, apiKey !== null && !loopback));
  checks.push(modelCheck(shownModel, outcome, enabled, env, apiKey));
  return checks;
}

/**
 * The mark of each status: its text, at a fixed width so that the ids line up, and the colour it is painted with. The paint is
 * applied after the line is checked (renderChecks), since the escape codes of a colour are not text the key check reads.
 */
const MARK: Record<JevCheck['status'], { text: string; paint: (text: string) => string }> = {
  ok: { text: 'ok  ', paint: colors.green },
  info: { text: 'info', paint: colors.cyan },
  warn: { text: 'warn', paint: colors.yellow },
  skip: { text: 'skip', paint: (text) => text },
};

/**
 * The checks as text, from the checks that diagnoseJev returns: their status is already withheld, so a status that the key
 * equals is the placeholder, and it is printed as it is. Each check line is checked whole as it is printed, the mark, the id,
 * the colon and the message together, so a key that the mark and the id make up together is held too. The mark is painted only
 * when the check keeps it as it was printed. The heading is checked the same way.
 */
function renderChecks(checks: JevCheck[], apiKey: string | null): string {
  const lines = [colors.bold(shownLine('Jev configuration diagnosis', apiKey))];
  for (const check of checks) {
    const known = Object.hasOwn(MARK, check.status);
    const mark = known ? MARK[check.status].text : check.status;
    const head = `  ${mark} `;
    const shown = shownLine(`${head}${check.id}: ${check.message}`, apiKey);
    lines.push(known && shown.startsWith(head) ? `  ${MARK[check.status].paint(mark)} ${shown.slice(head.length)}` : shown);
  }
  return lines.join('\n');
}

/**
 * `omc doctor jev`. A problem found is a warning, as in `doctor team-routing`: the exit code is 0. The exit code is 1
 * only when the configuration cannot be read: an unreadable settings file (see diagnoseJev), or a configuration that
 * cannot be loaded. Without `env` the variables are read as the hooks read them (jevEnvironment: the process environment,
 * then the env block of settings.json), and the state of that settings file is carried into the diagnosis. A given `env`
 * is used as it is, and no settings file is read.
 */
export async function doctorJevCommand(
  options: { json?: boolean },
  env?: NodeJS.ProcessEnv,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  const source: { env: NodeJS.ProcessEnv; settingsFile: JevSettingsFile | null } =
    env === undefined ? jevEnvironment(process.env) : { env, settingsFile: null };
  const apiKey = source.env.TYPESAFE_API_KEY || null;
  let checks: JevCheck[];
  try {
    checks = await diagnoseJev(source.env, fetchFn, undefined, source.settingsFile);
  } catch (err) {
    const detail = withholdKeyFragments(err instanceof Error ? err.message : String(err), apiKey);
    console.error(shownLine(`[OMC] Failed to load Jev configuration: ${detail}`, apiKey));
    return 1;
  }
  console.log(options.json ? shownJson({ checks }, apiKey) : renderChecks(checks, apiKey));
  return 0;
}
