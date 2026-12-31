/**
 * The hook's breaker settings under an endpoint profile (OMC_JEV_ENDPOINT_PROFILE): the hook must read the breaker state the
 * resolver writes, which is kept under the profile's address and key (scripts/lib/jev-shadow.mjs, scripts/jev-resolve.mjs).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

type BreakerModule = typeof import('../../scripts/lib/jev-breaker.mjs');
type ProfileModule = typeof import('../../scripts/lib/jev-profile.mjs');
// @ts-expect-error jev-resolve.mjs is a plain .mjs module without a declaration file
type ResolveModule = typeof import('../../scripts/jev-resolve.mjs');
// @ts-expect-error jev-shadow.mjs is a plain .mjs module without a declaration file
type ShadowModule = typeof import('../../scripts/lib/jev-shadow.mjs');

const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const REGISTRY = JSON.stringify({
  profiles: {
    fast: { kind: 'jev', baseUrl: 'http://localhost:9/fast/v1', model: 'm-fast', keySlots: [2] },
  },
});

const boxes: string[] = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});
function box(): string {
  const root = mkdtempSync(join(tmpdir(), 'jev-shadow-endpoint-profile-'));
  boxes.push(root);
  return root;
}

// The variables the test sets on process.env (the hook reads it); restored after each test.
const TOUCHED = [
  'OMC_JEV_BREAKER',
  'OMC_JEV_BREAKER_DIR',
  'OMC_JEV_ENDPOINT',
  'OMC_JEV_ENDPOINT_PROFILE',
  'OMC_JEV_FALLBACK_PROFILE',
  'OMC_JEV_LOG_DIR',
  'OMC_ENDPOINT_PROFILES_FILE',
  'OMC_ENDPOINT_KEY_1',
  'OMC_ENDPOINT_KEY_2',
  'TYPESAFE_API_KEY',
];
let restore: (() => void) | undefined;
function setEnv(vars: Record<string, string>): void {
  if (!restore) {
    const saved = new Map(TOUCHED.map((key) => [key, process.env[key]]));
    restore = () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  }
  for (const key of TOUCHED) delete process.env[key];
  Object.assign(process.env, vars);
}
afterEach(() => {
  restore?.();
  restore = undefined;
});

let breaker: BreakerModule;
let profiles: ProfileModule;
let resolver: ResolveModule;
let shadow: ShadowModule;

beforeAll(async () => {
  // The hook loads the breaker module only when OMC_JEV_BREAKER=1 is set at its import.
  const saved = process.env.OMC_JEV_BREAKER;
  process.env.OMC_JEV_BREAKER = '1';
  try {
    // @ts-expect-error jev-shadow.mjs is a plain .mjs module without a declaration file
    shadow = await import('../../scripts/lib/jev-shadow.mjs');
  } finally {
    if (saved === undefined) delete process.env.OMC_JEV_BREAKER;
    else process.env.OMC_JEV_BREAKER = saved;
  }
  breaker = await import('../../scripts/lib/jev-breaker.mjs');
  profiles = await import('../../scripts/lib/jev-profile.mjs');
  // @ts-expect-error jev-resolve.mjs is a plain .mjs module without a declaration file
  resolver = await import('../../scripts/jev-resolve.mjs');
});

describe('Jev hook breaker settings under an endpoint profile', () => {
  it('reads the breaker state the resolver writes for the profile, and the default address without a profile', async () => {
    const dir = box();
    const registry = join(dir, 'endpoints.jsonc');
    writeFileSync(registry, REGISTRY);
    const env: Record<string, string> = {
      OMC_JEV_BREAKER: '1',
      OMC_JEV_BREAKER_DIR: join(dir, 'breaker'),
      OMC_JEV_LOG_DIR: dir,
      OMC_ENDPOINT_PROFILES_FILE: registry,
      OMC_ENDPOINT_KEY_1: 'k1',
      OMC_ENDPOINT_KEY_2: 'k2',
      OMC_JEV_ENDPOINT_PROFILE: 'fast',
    };
    setEnv(env);

    // The resolver's side: the environment of the chosen profile, and the breaker settings made from it.
    const chosenEnv = profiles.jevEnvWithProfile(
      process.env,
      profiles.selectJevProfile(process.env, profiles.jevRegistryText(process.env), false),
    );
    const resolverSettings = (await resolver.loadJevBreaker(chosenEnv))?.settings;
    expect(resolverSettings).toBeDefined();

    // An open breaker written where the resolver keeps it: the hook must see it.
    mkdirSync(resolverSettings!.dir, { recursive: true });
    writeFileSync(
      join(resolverSettings!.dir, 'breaker.json'),
      JSON.stringify({ until: Date.now() + 60_000, reason: 'http-503', since: Date.now() }),
    );
    const hookSettings = shadow.hookBreakerSettings();
    expect(hookSettings?.dir).toBe(resolverSettings!.dir);
    expect(breaker.readBreaker(hookSettings!)).toMatchObject({ reason: 'http-503' });

    // Without a profile the hook keeps the environment's own address and key.
    setEnv({ OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(dir, 'breaker'), TYPESAFE_API_KEY: 'tk' });
    expect(shadow.hookBreakerSettings()?.dir).toBe(breaker.breakerSettings(process.env, DEFAULT_ENDPOINT, 'tk')?.dir);
  });
});
