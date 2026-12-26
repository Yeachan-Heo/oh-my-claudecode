/**
 * A failed Jev response is dropped on every path, also with the shared breaker
 * off: an endpoint that never ends a failed body must not keep the resolver
 * process alive (an active hook waits for that process to end).
 *
 * .mjs so vitest picks it up without tsc typechecking the untyped scripts.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { resolveRequest } from '../../scripts/jev-resolve.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'jev-error-body-drop-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
});

const QUESTIONS = { slop_advisory: { type: 'noul', criteria: { yes: 'advisory', no: 'plain' } } };
const ENDPOINT = 'http://127.0.0.1:9/v1/systemone';

function jevEnv(caseName) {
  return {
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV: 'simplifier-trigger',
    OMC_JEV_LOG_DIR: join(tmp, caseName),
    OMC_JEV_ENDPOINT: ENDPOINT,
  };
}

function request() {
  return { point: 'simplifier-trigger', state: { toolName: 'Bash' }, questions: QUESTIONS, heuristic: false };
}

/** A failed response with an unended body; `cancelled` counts the calls that drop it. */
function failedResponse(status, cancelled) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    body: { cancel: () => { cancelled.count += 1; return Promise.resolve(); } },
    json: async () => { throw new Error('the body of a failed response must not be read'); },
  };
}

describe('resolveRequest drops the body of every failed response, breaker off', () => {
  for (const status of [401, 429, 500, 502]) {
    it(`HTTP ${status} with no shared breaker: the body is dropped before the request degrades`, async () => {
      const cancelled = { count: 0 };
      const env = jevEnv(`status-${status}`);
      const fetchFn = async () => failedResponse(status, cancelled);
      const result = await resolveRequest(request(), env, fetchFn);
      expect(result.mode).toBe('degraded');
      expect(cancelled.count).toBe(1);
    });
  }

  it('HTTP 402 with no shared breaker: the body is still dropped', async () => {
    const cancelled = { count: 0 };
    const env = jevEnv('status-402');
    const fetchFn = async () => failedResponse(402, cancelled);
    const result = await resolveRequest(request(), env, fetchFn);
    expect(result.mode).toBe('degraded');
    expect(cancelled.count).toBe(1);
  });
});
