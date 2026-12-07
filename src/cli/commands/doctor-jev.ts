/**
 * `omc doctor jev` — diagnose the Jev configuration: the API key, the endpoint and the model.
 *
 * The only Jev command that sends a request: one probe to the configured endpoint. The probe
 * is sent only when a key is set, Jev is not switched off and at least one point is enabled,
 * because a key alone sends nothing. It carries a fixed question and no user data. Its output
 * never shows the key, a part of it, or the body of a response.
 */

import { colors } from '../utils/formatting.js';
import { parseJevConfig, type JevConfig } from '../../hooks/jev/config.js';
import { serializeQuestions } from '../../hooks/jev/client.js';
import type { JevQuestions } from '../../hooks/jev/types.js';
import { displayEndpoint, jevPointStates } from './jev-status.js';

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

export type JevCheckId = 'key' | 'points' | 'endpoint' | 'probe' | 'model';

export interface JevCheck {
  id: JevCheckId;
  status: 'ok' | 'warn' | 'skip';
  message: string;
}

type ProbeOutcome =
  | { kind: 'response'; httpStatus: number }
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
    // Only the status is used; the body is dropped unread and never printed.
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'response', httpStatus: response.status };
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

function modelCheck(model: string, outcome: ProbeOutcome): JevCheck {
  if (outcome.kind === 'response' && outcome.httpStatus >= 200 && outcome.httpStatus < 300) {
    return { id: 'model', status: 'ok', message: `${model} accepted by the endpoint` };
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
export async function diagnoseJev(env: NodeJS.ProcessEnv, fetchFn: typeof fetch): Promise<JevCheck[]> {
  const config = parseJevConfig(env);
  const points = jevPointStates(config);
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
  checks.push(modelCheck(config.model, outcome));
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
