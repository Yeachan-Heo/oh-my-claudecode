import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { diagnoseJev, type JevCheck } from '../commands/doctor-jev.js';
import { collectJevStatus, renderJevStatus } from '../commands/jev-status.js';

const KEY = 'tsk-refusal-SECRET-KEY-2b7e';
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);
const OWN_ENDPOINT = 'https://jev.firma.example/v1/systemone';
// The reason of a refused remote address, as endpointProfileText gives it (src/hooks/jev/config.ts): a literal loopback address is never refused.
const SWITCH_REFUSAL = 'external LLM use is disabled (security.disableExternalLLM or OMC_SECURITY=strict) and the endpoint is not a literal loopback address';
const DEFAULT_REFUSAL = `the default endpoint is not used, so Jev is off: ${SWITCH_REFUSAL}`;
const OWN_REFUSAL = `the endpoint set by OMC_JEV_ENDPOINT is not used, so Jev is off: ${SWITCH_REFUSAL}`;
const PROFILE_REFUSAL = `endpoint profile not used, so Jev is off: ${SWITCH_REFUSAL}`;

let dir: string;

/** The environment of the Jev commands. The switch is read from process.env, so the tests stub it there. */
function envFor(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    OMC_JEV: 'content-rule-judge:active',
    OMC_JEV_LOG_DIR: join(dir, 'log'),
    OMC_JEV_BREAKER_DIR: join(dir, 'breaker'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    ...values,
  };
}

/** A registry file with one remote profile, which the switch refuses. */
function writeRegistry(): string {
  const file = join(dir, 'endpoints.jsonc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({
    profiles: { fast: { kind: 'jev', baseUrl: 'https://remote.example.test/v1', model: 'm-fast', keySlots: [2] } },
  }));
  return file;
}

function checkOf(checks: JevCheck[], id: JevCheck['id']): JevCheck {
  const check = checks.find((item) => item.id === id);
  if (!check) throw new Error(`no ${id} check`);
  return check;
}

function countingFetch(): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (input: unknown) => {
    calls.push(String(input));
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-refusal-'));
  vi.stubEnv('OMC_SECURITY', 'strict');
  vi.stubEnv('TYPESAFE_API_KEY', KEY);
  clearSecurityConfigCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearSecurityConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('the refusal of the endpoint with the switch on', () => {
  it('status: a refused default endpoint with no profile set is not called a profile', () => {
    const status = collectJevStatus(envFor(), NOW);
    expect(status.state).toBe('off');
    expect(status.reason).toBe(DEFAULT_REFUSAL);
    expect(renderJevStatus(status)).not.toContain('endpoint profile');
  });

  it('status: a refused own OMC_JEV_ENDPOINT with no profile is not called the default', () => {
    const status = collectJevStatus(envFor({ OMC_JEV_ENDPOINT: OWN_ENDPOINT }), NOW);
    expect(status.state).toBe('off');
    expect(status.reason).toBe(OWN_REFUSAL);
    expect(status.reason).not.toContain('default');
    expect(renderJevStatus(status)).not.toContain('default endpoint');
  });

  it('status: a refused named profile is said to be not used', () => {
    const status = collectJevStatus(envFor({ OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: writeRegistry(), OMC_ENDPOINT_KEY_2: 'k2' }), NOW);
    expect(status.state).toBe('off');
    expect(status.reason).toBe(PROFILE_REFUSAL);
    expect(renderJevStatus(status)).toContain('endpoint profile not used');
  });

  it('doctor: the key check of a refused default endpoint names no profile and sends no request', async () => {
    const { fetchFn, calls } = countingFetch();
    const checks = await diagnoseJev(envFor(), fetchFn);
    const key = checkOf(checks, 'key');
    expect(key.status).toBe('warn');
    expect(key.message).toMatch(/^the default endpoint is not used: external LLM use is disabled/);
    expect(key.message).not.toContain('profile');
    expect(calls).toEqual([]);
  });

  it('doctor: the key check of a refused own OMC_JEV_ENDPOINT names that variable, not the default', async () => {
    const { fetchFn, calls } = countingFetch();
    const checks = await diagnoseJev(envFor({ OMC_JEV_ENDPOINT: OWN_ENDPOINT }), fetchFn);
    const key = checkOf(checks, 'key');
    expect(key.message).toMatch(/^the endpoint set by OMC_JEV_ENDPOINT is not used: /);
    expect(key.message).not.toContain('default');
    expect(key.message).not.toContain('profile');
    expect(calls).toEqual([]);
  });

  it('doctor: the key check of a refused named profile says the profile is not used', async () => {
    const { fetchFn, calls } = countingFetch();
    const checks = await diagnoseJev(envFor({ OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: writeRegistry(), OMC_ENDPOINT_KEY_2: 'k2' }), fetchFn);
    expect(checkOf(checks, 'key').message).toMatch(/^endpoint profile not used: external LLM use is disabled/);
    expect(calls).toEqual([]);
  });

  it('without the switch the default endpoint is not refused', () => {
    vi.stubEnv('OMC_SECURITY', '');
    clearSecurityConfigCache();
    // With no key the default endpoint is off for the missing key, not for the switch: the key is set here.
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY }), NOW);
    expect(status.state).not.toBe('off');
    expect(status.reason).toBeNull();
  });
});
