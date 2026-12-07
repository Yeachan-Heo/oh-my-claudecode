/**
 * `omc doctor jev` — diagnose the Jev configuration: the API key, the endpoint and the model.
 *
 * The only Jev command that sends a request: one probe to the configured endpoint. The probe
 * is sent only when a key is set, Jev is not switched off and at least one point is enabled,
 * because a key alone sends nothing. It carries a fixed question and no user data. Its output
 * never shows the key, a part of it, or the body of a response. The model that a 2xx answer names
 * is compared with the calibration version of the enabled points (scripts/lib/jev-points.mjs).
 */

import { colors } from '../utils/formatting.js';
import { parseJevConfig, type JevConfig } from '../../hooks/jev/config.js';
import { serializeQuestions } from '../../hooks/jev/client.js';
import type { JevQuestions } from '../../hooks/jev/types.js';
import { displayEndpoint, jevPointStates, NOT_RECORDED, type JevPointStatus, type JevRegistry } from './jev-status.js';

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

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The body of a 2xx response is read up to this many bytes; a model named further in is not seen. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MODEL_CHARS = 100;

export type JevCheckId = 'key' | 'points' | 'endpoint' | 'probe' | 'model';

export interface JevCheck {
  id: JevCheckId;
  status: 'ok' | 'warn' | 'skip';
  message: string;
}

type ProbeOutcome =
  | { kind: 'response'; httpStatus: number; servedModel: string | null }
  | { kind: 'timeout' }
  | { kind: 'network'; code: string };

/** The problem with the endpoint that stops the probe, or undefined when the endpoint may receive the key. */
function endpointProblem(endpoint: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'not a valid URL';
  }
  if (url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname)) return undefined;
  return `${displayEndpoint(endpoint)}: must use https, since plain http would send the key unencrypted (plain http is allowed for loopback hosts only)`;
}

function keyCheck(config: JevConfig): JevCheck {
  if (config.apiKey === null) {
    return { id: 'key', status: 'warn', message: 'TYPESAFE_API_KEY is not set: no Jev request can be sent' };
  }
  if (config.apiKey.trim() === '') {
    return { id: 'key', status: 'warn', message: 'TYPESAFE_API_KEY is set but blank' };
  }
  return { id: 'key', status: 'ok', message: 'TYPESAFE_API_KEY is set (value not shown)' };
}

function pointsCheck(config: JevConfig, enabled: number, active: number): JevCheck {
  if (config.masterOff) {
    return { id: 'points', status: 'warn', message: 'OMC_JEV=off: every point is off' };
  }
  if (enabled === 0) {
    return { id: 'points', status: 'warn', message: 'no point is enabled: set OMC_JEV (a key alone sends nothing)' };
  }
  return { id: 'points', status: 'ok', message: `${enabled} enabled (${active} active, ${enabled - active} shadow)` };
}

/** The error code of a failed request, or a fixed word: never the message, which may name the address. */
function networkErrorCode(error: unknown): string {
  const code = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'network error';
}

/** The model the endpoint names in the body of a 2xx response, or null when the body names none or is not JSON. */
async function servedModelOf(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_BODY_BYTES) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
      total += result.value.byteLength;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('utf8'));
  } catch {
    return null;
  }
  const model = body !== null && typeof body === 'object' ? (body as { model?: unknown }).model : undefined;
  return typeof model === 'string' && model.trim() !== '' ? model.trim().slice(0, MAX_MODEL_CHARS) : null;
}

async function probeEndpoint(
  endpoint: string,
  apiKey: string,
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
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ state: {}, questions: serializeQuestions(PROBE_QUESTIONS), model }),
      // A redirect is not followed: the key must not travel to another address.
      redirect: 'manual',
      signal: controller.signal,
    });
    // The model is read from a 2xx body only; any other body is dropped unread. Neither is ever printed.
    const servedModel = response.ok ? await servedModelOf(response) : null;
    if (!response.ok) await response.body?.cancel().catch(() => undefined);
    return { kind: 'response', httpStatus: response.status, servedModel };
  } catch (error) {
    return controller.signal.aborted ? { kind: 'timeout' } : { kind: 'network', code: networkErrorCode(error) };
  } finally {
    clearTimeout(timer);
  }
}

function probeCheck(outcome: ProbeOutcome, timeoutMs: number): JevCheck {
  if (outcome.kind === 'timeout') {
    return { id: 'probe', status: 'warn', message: `no response within ${timeoutMs} ms (OMC_JEV_TIMEOUT_MS)` };
  }
  if (outcome.kind === 'network') {
    return { id: 'probe', status: 'warn', message: `no response: ${outcome.code}` };
  }
  const { httpStatus } = outcome;
  if (httpStatus >= 200 && httpStatus < 300) {
    return { id: 'probe', status: 'ok', message: `HTTP ${httpStatus}: endpoint reachable, key accepted` };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { id: 'probe', status: 'warn', message: `HTTP ${httpStatus}: the key was rejected` };
  }
  if (httpStatus >= 300 && httpStatus < 400) {
    return { id: 'probe', status: 'warn', message: `HTTP ${httpStatus}: redirect not followed, so the key was not sent to the new address` };
  }
  return { id: 'probe', status: 'warn', message: `HTTP ${httpStatus}: the endpoint answered with an error` };
}

/**
 * The problems of the served model against the calibration version of each enabled point: one message
 * per calibration version, naming the points that were calibrated on it.
 */
function calibrationProblems(served: string, enabled: JevPointStatus[]): string[] {
  const byCalibration = new Map<string, string[]>();
  for (const point of enabled) {
    if (point.calibrationModel === served) continue;
    byCalibration.set(point.calibrationModel, [...(byCalibration.get(point.calibrationModel) ?? []), point.name]);
  }
  return [...byCalibration].map(([calibration, names]) => calibration === NOT_RECORDED
    ? `calibration version unknown (not recorded in the registry) for ${names.join(', ')}; served ${served}`
    : `served ${served} differs from the calibration version ${calibration} of ${names.join(', ')}`);
}

function modelCheck(model: string, outcome: ProbeOutcome, enabled: JevPointStatus[]): JevCheck {
  if (outcome.kind === 'response' && outcome.httpStatus >= 200 && outcome.httpStatus < 300) {
    if (outcome.servedModel === null) {
      return { id: 'model', status: 'ok', message: `${model} accepted by the endpoint (it named no served model, so the calibration is not compared)` };
    }
    const problems = calibrationProblems(outcome.servedModel, enabled);
    return problems.length === 0
      ? { id: 'model', status: 'ok', message: `${outcome.servedModel} served; it is the calibration version of every enabled point` }
      : { id: 'model', status: 'warn', message: problems.join('; ') };
  }
  const reason = outcome.kind === 'response' ? `HTTP ${outcome.httpStatus}` : outcome.kind === 'timeout' ? 'no response' : outcome.code;
  return { id: 'model', status: 'warn', message: `${model} not confirmed: ${reason}` };
}

/**
 * The checks of the Jev configuration. The probe runs only when every
 * condition holds: a key, Jev not switched off, one enabled point, and an
 * endpoint that may receive the key. Otherwise the probe and model checks are
 * skipped and say why.
 */
export async function diagnoseJev(env: NodeJS.ProcessEnv, fetchFn: typeof fetch, registry?: JevRegistry): Promise<JevCheck[]> {
  const config = parseJevConfig(env);
  const points = jevPointStates(config, registry);
  const enabled = points.filter((point) => point.state !== 'off');
  const active = enabled.filter((point) => point.state === 'active');
  const problem = endpointProblem(config.endpoint);
  const checks: JevCheck[] = [
    keyCheck(config),
    pointsCheck(config, enabled.length, active.length),
    problem === undefined
      ? { id: 'endpoint', status: 'ok', message: displayEndpoint(config.endpoint) }
      : { id: 'endpoint', status: 'warn', message: problem },
  ];
  const apiKey = config.apiKey;
  const skip = apiKey === null
    ? 'no key'
    : config.masterOff
      ? 'OMC_JEV=off'
      : enabled.length === 0
        ? 'no point is enabled'
        : problem !== undefined
          ? 'endpoint is not safe for the key'
          : undefined;
  if (apiKey === null || skip !== undefined) {
    checks.push({ id: 'probe', status: 'skip', message: `not sent: ${skip ?? 'no key'}` });
    checks.push({ id: 'model', status: 'skip', message: `${config.model} not checked: no probe was sent` });
    return checks;
  }
  const outcome = await probeEndpoint(config.endpoint, apiKey, config.model, config.timeoutMs, fetchFn);
  checks.push(probeCheck(outcome, config.timeoutMs));
  checks.push(modelCheck(config.model, outcome, enabled));
  return checks;
}

function renderChecks(checks: JevCheck[]): string {
  const lines = [colors.bold('Jev configuration diagnosis')];
  for (const check of checks) {
    const mark = check.status === 'ok' ? colors.green('✓') : check.status === 'warn' ? colors.yellow('⚠') : '-';
    lines.push(`  ${mark} ${check.id}: ${check.message}`);
  }
  return lines.join('\n');
}

/**
 * `omc doctor jev`. A problem found is a warning, as in `doctor team-routing`:
 * the exit code is 0, and 1 only when the configuration cannot be read.
 */
export async function doctorJevCommand(
  options: { json?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<number> {
  let checks: JevCheck[];
  try {
    checks = await diagnoseJev(env, fetchFn);
  } catch (err) {
    console.error(`[OMC] Failed to load Jev configuration: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  console.log(options.json ? JSON.stringify({ checks }, null, 2) : renderChecks(checks));
  return 0;
}
