import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakerSettings, minuteKey } from '../../../scripts/lib/jev-breaker.mjs';
import { parseJevConfig } from '../../hooks/jev/config.js';
import { resolveJudgment } from '../../hooks/jev/resolver.js';
import { jevEnvironment } from '../../hooks/jev/live-state.js';
import { WORKSPACE_MARKER } from '../../lib/worktree-paths.js';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { holdsPartOfKey, withheldText } from '../../../scripts/lib/jev-key-check.mjs';
import { collectJevStatus, jevStatusCommand, renderJevStatus, shownJson, shownLine, withholdKeyFragments, type JevRegistry } from '../commands/jev-status.js';

const KEY = 'tsk-test-SECRET-KEY-8f3a2c91';
const ENDPOINT = 'https://jev.example.test/v1/systemone';
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);
// The placeholder of every key these tests use: none of those keys holds it.
const WITHHELD = '[withheld]';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const STATUS_URL = pathToFileURL(join(REPO_ROOT, 'src', 'cli', 'commands', 'jev-status.ts')).href;
// A child that waits on a named pipe (the old code) is ended by this timeout, so its test fails instead of hanging the run.
const CHILD_TIMEOUT_MS = 30000;

const JEV_ENV_NAMES = [
  'TYPESAFE_API_KEY',
  'OMC_STATE_DIR',
  'OMC_DISABLE_MULTIREPO',
  'OMC_JEV',
  'OMC_JEV_ENDPOINT',
  'OMC_JEV_MODEL',
  'OMC_JEV_PROFILE',
  'OMC_JEV_BREAKER',
  'OMC_JEV_BREAKER_DIR',
  'OMC_JEV_BREAKER_TIMEOUT_LOW',
  'OMC_JEV_MAX_RPM',
  'OMC_JEV_HOOK_DEADLINE',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_TIMEOUT_MS',
] as const;

let dir: string;

/** Every substring of `secret` that is `size` characters long. */
function fragments(secret: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + size <= secret.length; i += 1) out.push(secret.slice(i, i + size));
  return out;
}

/** The environment of the test: the Jev names are set (or emptied), and the state files live in the test directory. */
function envFor(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker'), ...values };
}

/**
 * Removes the key from the process environment when the test does not give one. A blank key is not a missing one: it keeps the
 * settings key out, so the variable is deleted, not set to ''. vi.stubEnv records the value first and vi.unstubAllEnvs puts it back.
 */
function unsetKey(): void {
  vi.stubEnv('TYPESAFE_API_KEY', '');
  delete process.env.TYPESAFE_API_KEY;
}

function stubJevEnv(values: Record<string, string> = {}): void {
  const env = envFor(values);
  for (const name of JEV_ENV_NAMES) {
    if (name === 'TYPESAFE_API_KEY' && env[name] === undefined) unsetKey();
    else vi.stubEnv(name, env[name] ?? '');
  }
  // No settings file of the machine is read: the test directory has none.
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
}

function writeLog(lines: string[], file = 'shadow.jsonl'): void {
  mkdirSync(join(dir, 'log'), { recursive: true });
  writeFileSync(join(dir, 'log', file), lines.join('\n') + '\n');
}

/** Writes `rows` as the file as they are: each row carries its own newline, so a test sets the byte offsets of the read. */
function writeRawLog(rows: string[], file = 'shadow.jsonl'): void {
  mkdirSync(join(dir, 'log'), { recursive: true });
  writeFileSync(join(dir, 'log', file), rows.join(''));
}

/** A JSON row of exactly `size` bytes with its newline: `fields`, then a `pad` string that makes up the length. */
function sizedRow(fields: Record<string, unknown>, size: number): string {
  const bare = JSON.stringify({ ...fields, pad: '' });
  return `${JSON.stringify({ ...fields, pad: 'x'.repeat(size - 1 - bare.length) })}\n`;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-status-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('the profile in the status', () => {
  it('shows a known profile, its points in shadow, and the profile in the JSON', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV_PROFILE: 'evidenced' }), NOW);
    expect(status.profile).toEqual({ name: 'evidenced', known: true });
    expect(status.points.find((point) => point.name === 'learner-extraction')).toMatchObject({ state: 'shadow' });
    expect(renderJevStatus(status)).toMatch(/^Profile: evidenced$/m);
    expect(JSON.parse(shownJson(status, KEY)).profile).toEqual({ name: 'evidenced', known: true });
  });

  it('marks an unknown profile as ignored, and opts in no point', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV_PROFILE: 'minimal' }), NOW);
    expect(status.profile).toEqual({ name: 'minimal', known: false });
    expect(status.state).toBe('off');
    expect(renderJevStatus(status)).toMatch(/^Profile: minimal \(unknown, ignored\)$/m);
  });

  it.each([
    ['equal to the key', KEY],
    ['holding the key', `minimal-${KEY}`],
  ])('withholds a profile %s, in the text and in the JSON', (_case, profile) => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV_PROFILE: profile }), NOW);
    expect(status.profile).toEqual({ name: WITHHELD, known: false });
    expect(renderJevStatus(status)).toMatch(/^Profile: \[withheld\] \(unknown, ignored\)$/m);
    const text = renderJevStatus(status) + shownJson(status, KEY);
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('says none when the variable is unset', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY }), NOW);
    expect(status.profile).toBeNull();
    expect(renderJevStatus(status)).toMatch(/^Profile: none$/m);
  });

  it('names the chosen endpoint profile as the one without a key, not TYPESAFE_API_KEY, when the profile has no key set', () => {
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, JSON.stringify({ profiles: { fast: { kind: 'jev', baseUrl: ENDPOINT, model: 'm-fast' } } }));

    const status = collectJevStatus(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: file }), NOW);

    expect(status).toMatchObject({ state: 'off', apiKey: 'missing' });
    expect(status.reason).toBe('the endpoint profile has no key set in its key slots');
  });
});

describe('the key under the external LLM switch', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    clearSecurityConfigCache();
  });

  afterEach(() => {
    clearSecurityConfigCache();
  });

  it('counts a key set in the environment as set, and gives the switch as the reason the endpoint is not used', () => {
    const status = collectJevStatus(envFor({ OMC_JEV: 'content-rule-judge:active', TYPESAFE_API_KEY: KEY }), NOW);
    expect(status).toMatchObject({ state: 'off', apiKey: 'set' });
    expect(status.reason).toContain('external LLM use is disabled');
    expect(JSON.stringify(status)).not.toContain(KEY);
  });
});

describe('removed points named in OMC_JEV', () => {
  it('lists every removed point as ignored, and says nothing about another unknown name', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'skill-trigger,task-size:active,slop-warning:shadow,ralph-verdict:active,no-such-point,model-routing' }), NOW);
    expect(status.ignoredPoints).toEqual(['skill-trigger', 'task-size', 'slop-warning', 'ralph-verdict']);
    expect(renderJevStatus(status)).toMatch(/^ignored, unknown points: skill-trigger, task-size, slop-warning, ralph-verdict$/m);
    expect(renderJevStatus(status)).not.toContain('no-such-point');

    const unknownOnly = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'no-such-point,model-routing' }), NOW);
    expect(unknownOnly.ignoredPoints).toEqual([]);
    expect(renderJevStatus(unknownOnly)).not.toContain('ignored, unknown points');
  });
});

describe('collectJevStatus', () => {
  it.each(['active', 'shadow'])('shows the registry status of each point and marks a retired one enabled in %s', (state) => {
    const registry = {
      'content-rule-judge': { status: 'retired', calibrationModel: 'not recorded' },
      'model-routing': { status: 'experimental', calibrationModel: 'not recorded' },
    } as unknown as JevRegistry;
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: `content-rule-judge:${state},model-routing` }), NOW, registry);
    expect(status.points.find((point) => point.name === 'content-rule-judge')).toMatchObject({ state, registryStatus: 'retired', calibrationModel: 'not recorded' });
    const text = renderJevStatus(status);
    expect(text).toMatch(new RegExp(`^  content-rule-judge\\s+${state}\\s+retired, enabled$`, 'm'));
    expect(text).toMatch(/^  model-routing\s+shadow\s+experimental$/m);
    expect(text).toMatch(/^  simplifier-trigger\s+off\s+not in the registry$/m);
  });

  it('keeps retired intent off while content-rule-judge runs in shadow (registry of the code)', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.points.find((point) => point.name === 'intent')).toMatchObject({ state: 'off', registryStatus: 'retired' });
    expect(status.points.find((point) => point.name === 'content-rule-judge')).toMatchObject({ state: 'shadow', registryStatus: 'experimental' });
    expect(renderJevStatus(status)).toMatch(/^  intent\s+off\s+retired$/m);
    expect(renderJevStatus(status)).toMatch(/^  content-rule-judge\s+shadow\s+experimental$/m);
    expect(renderJevStatus(collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing' }), NOW))).toMatch(/^  intent\s+off\s+retired$/m);
  });

  it('shows the log directory it reads, in text and JSON', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.logDir).toBe(join(dir, 'log'));
    expect(renderJevStatus(status)).toContain(`Log directory: ${join(dir, 'log')}`);
  });

  it('shows the last served model cleaned as the log cleans it: no control characters', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026\\u001b[31m-11-01\\r\\nnext"}']);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.model.lastServed?.model).toBe('jev-2026 [31m-11-01 next');
    expect(renderJevStatus(status)).not.toContain('\u001b');
  });

  it('withholds a hand-written row whose model is longer than 100 characters and whose key run a cut would split: the raw name is checked before the cut', () => {
    // The log path never writes such a row (servedModelForLog checks the name before it cuts it, see the test of the log in
    // jev-private-paths.test.mjs and the end-to-end test below). The status checks it anyway, for a row written by hand.
    // 95 characters that hold no part of the key, then 12 characters of it: the cut keeps 5, which hold no run of 8 characters.
    writeLog([`{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"${'m'.repeat(95)}${KEY.slice(0, 12)}"}`]);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:00:00.000Z', model: WITHHELD });
    expect(renderJevStatus(status, KEY)).not.toContain(KEY.slice(0, 5));
    expect(shownJson(status, KEY)).not.toContain(KEY.slice(0, 5));
  });

  it('withholds an endpoint or a requested model that holds part of the key, in the text and in the JSON', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: `https://jev.example.test/${KEY}`, OMC_JEV_MODEL: `jev-${KEY}` }), NOW);
    expect(status.endpoint).toBe(WITHHELD);
    expect(status.model.requested).toBe(WITHHELD);
    const text = renderJevStatus(status) + JSON.stringify(status);
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  // The first two cases hold the key as written: the raw check finds them, the rewrite would not (it encodes a space as %20). The
  // third holds the key only once the rewrite lowercases the host, so the check of the rewritten text (withholdKeyFragments) finds it.
  it.each([
    ['a key with a space that the rewritten URL would encode as %20', 'API key', 'https://jev.example.test/API key'],
    ['a key of 8 characters or more split by spaces', 'tsk test key 12', 'https://jev.example.test/tsk test key 12'],
    ['a key that only the rewritten URL holds, because it lowercases the host', 'tsk-abcdefgh', 'https://JEV.TSK-ABCDEFGH.test/v1'],
  ])('withholds the endpoint when %s, in the text and in the JSON', (_case, key, endpoint) => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: endpoint }), NOW);
    expect(status.endpoint).toBe(WITHHELD);
    expect(renderJevStatus(status, key)).toContain(`Endpoint: ${WITHHELD}`);
    expect(holdsPartOfKey(renderJevStatus(status, key), key)).toBe(false);
    expect(shownJson(status, key)).toContain(`"endpoint": "${WITHHELD}"`);
    expect(shownJson(status, key)).not.toContain('%20');
  });

  it('reports off with the reason when no key is set', () => {
    const status = collectJevStatus(envFor({ OMC_JEV: 'content-rule-judge:active' }), NOW);
    expect(status).toMatchObject({ state: 'off', reason: 'TYPESAFE_API_KEY is not set', apiKey: 'missing' });
  });

  it('an empty key in the process environment is the off reason, and the status does not call it missing', () => {
    const status = collectJevStatus(envFor({ OMC_JEV: 'content-rule-judge:active', TYPESAFE_API_KEY: '' }), NOW);
    expect(status).toMatchObject({
      state: 'off',
      reason: 'TYPESAFE_API_KEY is set but empty: the empty value hides any key of the settings',
      apiKey: 'missing',
    });
  });

  it('a literal loopback endpoint is on with no key; without OMC_JEV its off reason is the points, not the key', () => {
    const loopback = 'http://127.0.0.1:9/v1/systemone';
    const on = collectJevStatus(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: loopback }), NOW);
    expect(on.state).not.toBe('off');
    expect(on.reason).toBeNull();
    expect(on).toMatchObject({ apiKey: 'missing' });
    const idle = collectJevStatus(envFor({ OMC_JEV_ENDPOINT: loopback }), NOW);
    expect(idle).toMatchObject({ state: 'off', reason: 'no point is enabled (set OMC_JEV or OMC_JEV_PROFILE)', apiKey: 'missing' });
  });

  it('reports off with the reason when OMC_JEV=off, even with a key', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'off' }), NOW);
    expect(status).toMatchObject({ state: 'off', reason: 'OMC_JEV=off', apiKey: 'set' });
  });

  it('never shows the key or any fragment of it', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1', OMC_JEV_MAX_RPM: '60' });
    const status = collectJevStatus(env, NOW);
    const text = renderJevStatus(status) + JSON.stringify(status);
    expect(text).toContain('set (value not shown)');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('shows the endpoint without user information, query or fragment', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: 'https://user:pw-SECRET@jev.example.test/v1/systemone?token=abc#x' }), NOW);
    expect(status.endpoint).toBe(ENDPOINT);
    expect(JSON.stringify(status)).not.toContain('pw-SECRET');
    expect(JSON.stringify(status)).not.toContain('token=abc');
  });

  it('gives each point its state from pointState and lists the named-only points too', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active,model-routing' }), NOW);
    const states = Object.fromEntries(status.points.map((point) => [point.name, point.state]));
    expect(states).toMatchObject({ intent: 'off', 'content-rule-judge': 'active', 'model-routing': 'shadow', 'simplifier-trigger': 'off', delegation: 'off' });
    expect(Object.keys(states)).not.toContain('compaction');
    expect(Object.keys(states)).toEqual(expect.arrayContaining(['delegation', 'session-routing']));
    expect(status.state).toBe('active');
    expect(status.reason).toBeNull();
  });

  it('shows the open breaker with the time it closes, and a closed one as closed', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    expect(collectJevStatus(env, NOW).breaker).toEqual({ enabled: true, open: null });
    expect(renderJevStatus(collectJevStatus(env, NOW))).toContain('Breaker: closed');

    const until = NOW + 5 * 60_000;
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, 'breaker.json'), JSON.stringify({ until, reason: 'http-429', since: NOW }));
    const status = collectJevStatus(env, NOW);
    expect(status.breaker).toEqual({ enabled: true, open: { until: new Date(until).toISOString(), reason: 'http-429' } });
    expect(renderJevStatus(status)).toContain(`Breaker: open until ${new Date(until).toISOString()} (http-429)`);
  });

  it('counts the reservations of this UTC minute against OMC_JEV_MAX_RPM and ignores other minutes', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '60' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW)}`), 'a1 60\nb2 60\nc3 60\n');
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW - 60_000)}`), 'x 60\ny 60\nz 60\nw 60\nv 60\n');
    expect(collectJevStatus(env, NOW).requestsThisMinute).toEqual({ count: 3, limit: 60 });
    expect(renderJevStatus(collectJevStatus(env, NOW))).toContain('Requests this UTC minute: 3 of 60');
  });

  it('counts the requests the limit granted, not the lines: a line refused at a lower threshold takes no slot', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '60' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW)}`), 'a1 60\nb2 60\nc3 1\n');
    expect(collectJevStatus(env, NOW).requestsThisMinute).toEqual({ count: 2, limit: 60 });
  });

  it('has no request count and says so when OMC_JEV_MAX_RPM is not set', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.requestsThisMinute).toBeNull();
    expect(renderJevStatus(status)).toContain('no limit (OMC_JEV_MAX_RPM is not set)');
  });

  it('reads the last served model and the last degraded call from the log', () => {
    writeLog([
      '{broken partial line',
      '{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
      '{"ts":"2026-12-07T09:01:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429","retry_s":60}}',
      '{"ts":"2026-12-07T09:02:00.000Z","point":"intent","mode":"circuit-open","reason":"http-429"}',
    ]);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_MODEL: 'jev-2026-12-01' }), NOW);
    expect(status.model).toEqual({
      requested: 'jev-2026-12-01',
      lastServed: { ts: '2026-12-07T09:00:00.000Z', model: 'jev-2026-11-01' },
    });
    expect(status.lastError).toEqual({ ts: '2026-12-07T09:01:00.000Z', point: 'intent', detail: 'http-429' });
    const text = renderJevStatus(status);
    expect(text).toContain('Model: jev-2026-12-01; last served: jev-2026-11-01 at 2026-12-07T09:00:00.000Z');
    expect(text).toContain('Last error: 2026-12-07T09:01:00.000Z intent http-429');
  });

  it('says so when the log has no served model and no error', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.model.lastServed).toBeNull();
    expect(status.lastError).toBeNull();
    const text = renderJevStatus(status);
    expect(text).toContain('no served model in the log');
    expect(text).toContain('Last error: none in the log');
  });
});

describe('the served model the log path writes, read back by the status', () => {
  it('withholds the name in the log row and in the status, with no fragment of the key in either', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' });
    // 95 characters that hold no part of the key, then 12 of it: the cut would keep 5, so the log path checks the raw name first.
    const model = 'm'.repeat(95) + KEY.slice(0, 12);
    const fetchFn = (async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, model }) })) as unknown as typeof fetch;
    await resolveJudgment({
      point: 'content-rule-judge',
      state: { prompt: 'hi' },
      questions: { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } },
      twin: () => 'sonnet',
      fetchFn,
    });
    const row = readFileSync(join(dir, 'log', 'shadow.jsonl'), 'utf8');
    expect(JSON.parse(row).model).toBe(WITHHELD);
    expect(row).not.toContain(KEY.slice(0, 5));
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.model.lastServed?.model).toBe(WITHHELD);
    expect(renderJevStatus(status, KEY)).not.toContain(KEY.slice(0, 5));
    expect(shownJson(status, KEY)).not.toContain(KEY.slice(0, 5));
  });
});

describe('collectJevStatus and the rotated shadow logs', () => {
  const liveEnv = () => envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' });

  it('reads the last served model and the last degraded call from a rotated archive when the live log has neither', () => {
    writeLog(['{"ts":"2026-12-07T09:30:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T08:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T08:05:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-090000-4242.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T08:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T08:05:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it('takes the newer of two archives by the stamp in its name, not by its modification time', () => {
    writeLog(['{"ts":"2026-12-07T09:30:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-06T22:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-10-01"}',
        '{"ts":"2026-12-06T22:10:00.000Z","point":"intent","mode":"degraded","error":{"status":500,"kind":"http-500"}}',
      ],
      'shadow-20261206-230000-1111.jsonl',
    );
    writeLog(
      [
        '{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T06:10:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-080000-2222.jsonl',
    );
    // The older archive is modified last, so a reader that sorted by modification time would take it first.
    utimesSync(join(dir, 'log', 'shadow-20261206-230000-1111.jsonl'), new Date('2026-12-07T09:00:00.000Z'), new Date('2026-12-07T09:00:00.000Z'));
    utimesSync(join(dir, 'log', 'shadow-20261207-080000-2222.jsonl'), new Date('2026-12-06T23:00:00.000Z'), new Date('2026-12-06T23:00:00.000Z'));
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T06:10:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it('takes a row of the live log over the archive for the same kind, and reads the archive only for a kind the live log lacks', () => {
    writeLog(['{"ts":"2026-12-07T09:30:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-12-01"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T08:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T08:05:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-090000-4242.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:30:00.000Z', model: 'jev-2026-12-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T08:05:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it('counts the budget over the live log and its archives together: an archive row past the rest of the budget is not read', () => {
    // The live log is about 190 KB, so about 67 KiB of the 256 KiB budget is left for the archive. The archive's degraded row
    // lies about 11 KB from its end and is read. Its served row lies about 120 KB from its end: a budget counted per file
    // (256 KiB) would reach it, the shared budget does not.
    const pad = 'x'.repeat(1000);
    const line = `{"ts":"2026-12-07T09:10:00.000Z","point":"intent","mode":"shadow","pad":"${pad}"}`;
    const filler = (count: number) => Array.from({ length: count }, () => line);
    writeLog(filler(180));
    writeLog(
      [
        '{"ts":"2026-12-07T08:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        ...filler(100),
        '{"ts":"2026-12-07T08:05:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
        ...filler(10),
      ],
      'shadow-20261207-090000-4242.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.lastError).toEqual({ ts: '2026-12-07T08:05:00.000Z', point: 'intent', detail: 'http-429' });
    expect(status.model.lastServed).toBeNull();
  });

  /** A row of 1 KiB, with the model when one is given. */
  const modelRow = (model: string | undefined, ts = '2026-12-07T09:44:00.000Z') =>
    sizedRow({ ts, point: 'intent', mode: 'shadow', ...(model === undefined ? {} : { model }) }, 1024);
  /** 300 rows of 1 KiB, the model in row `modelAt` only. The 256 KiB budget starts a read of such a file at row 44. */
  const rowsWithModelAt = (modelAt: number) =>
    Array.from({ length: 300 }, (_, index) => (index === modelAt ? modelRow('jev-2026-12-01') : modelRow(undefined)));

  it('keeps the first row of a live-log read that starts right after a newline: the model in that row is the last served one', () => {
    // The byte before the read is the newline that ends row 43, so row 44 is whole. It is the only row with a model.
    writeRawLog(rowsWithModelAt(44));
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:44:00.000Z', model: 'jev-2026-12-01' });
  });

  it('drops the row that a live-log read cuts in its middle: the model in it is not shown', () => {
    // Row 44 is 400 bytes of junk, 200 spaces, then the JSON object with the model. The 500 bytes after row 299 move the start
    // 500 bytes into row 44, into its spaces. From the start the rest of the row is valid JSON with the model, since JSON
    // allows spaces around a value. Only the byte before the start, a space and not a newline, drops the row.
    const junk = `${'x'.repeat(400)}${' '.repeat(200)}`;
    const served = JSON.stringify({ ts: '2026-12-07T09:44:00.000Z', point: 'intent', mode: 'shadow', model: 'jev-2026-12-01' });
    const cutRow = `${junk}${served}${' '.repeat(1023 - junk.length - served.length)}\n`;
    const rows = Array.from({ length: 300 }, (_, index) => (index === 44 ? cutRow : modelRow(undefined)));
    writeRawLog([...rows, `${'x'.repeat(499)}\n`]);
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toBeNull();
  });

  it('keeps the first row of an archive read that starts right after a newline, as the live log does', () => {
    // The live log is one row, so the archive gets the rest of the budget: 261120 bytes, which start at row 45 of 300 KiB.
    writeRawLog([modelRow(undefined)]);
    writeRawLog(rowsWithModelAt(45), 'shadow-20261207-080000-2222.jsonl');
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:44:00.000Z', model: 'jev-2026-12-01' });
  });

  it('reads only the shadow log and its rotated archives: no other log, no temporary file and no name with a prefix', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T06:10:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-080000-2222.jsonl',
    );
    // Newer rows under names that are not rotated shadow logs: none of them may be read.
    writeLog(
      ['{"ts":"2026-12-07T09:50:00.000Z","point":"intent","mode":"degraded","model":"foreign-compaction","error":{"status":500,"kind":"foreign-kind"}}'],
      'compaction-20261207-100000-1.jsonl',
    );
    writeLog(['{"ts":"2026-12-07T09:51:00.000Z","point":"intent","mode":"shadow","model":"foreign-tmp"}'], 'shadow-20261207-100000-1.jsonl.tmp');
    writeLog(['{"ts":"2026-12-07T09:52:00.000Z","point":"intent","mode":"shadow","model":"foreign-prefix"}'], 'old-shadow-20261207-100000-1.jsonl');
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T06:10:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it('does not read an archive that is a directory: the status goes on with the archives it can read', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(['{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}'], 'shadow-20261207-080000-2222.jsonl');
    mkdirSync(join(dir, 'log', 'shadow-20261207-090000-4242.jsonl'));
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toBeNull();
  });

  it('does not follow a link under an archive name: a newer row behind it is not read, only the regular archive', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T06:10:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-080000-2222.jsonl',
    );
    writeFileSync(
      join(dir, 'outside.jsonl'),
      [
        '{"ts":"2026-12-07T09:40:00.000Z","point":"intent","mode":"degraded","error":{"status":500,"kind":"linked-error"}}',
        '{"ts":"2026-12-07T09:45:00.000Z","point":"intent","mode":"shadow","model":"jev-linked"}',
      ].join('\n') + '\n',
    );
    symlinkSync(join(dir, 'outside.jsonl'), join(dir, 'log', 'shadow-20261207-090000-4242.jsonl'));
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T06:10:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it('takes the newer rows of two archives of the same second, although the larger process ID holds the older ones', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T08:00:00.000Z","point":"intent","mode":"shadow","model":"jev-pid-10-old"}',
        '{"ts":"2026-12-07T08:00:30.000Z","point":"intent","mode":"degraded","error":{"status":500,"kind":"pid-10-old"}}',
      ],
      'shadow-20261207-080000-10.jsonl',
    );
    writeLog(
      [
        '{"ts":"2026-12-07T08:01:00.000Z","point":"intent","mode":"shadow","model":"jev-pid-9-new"}',
        '{"ts":"2026-12-07T08:01:30.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"pid-9-new"}}',
      ],
      'shadow-20261207-080000-9.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T08:01:00.000Z', model: 'jev-pid-9-new' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T08:01:30.000Z', point: 'intent', detail: 'pid-9-new' });
  });

  it('takes each field from the archive that holds its latest row, so the two fields of one second can come from different archives', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T08:10:00.000Z","point":"intent","mode":"shadow","model":"jev-pid-10-served"}',
        '{"ts":"2026-12-07T08:00:00.000Z","point":"intent","mode":"degraded","error":{"status":500,"kind":"pid-10-error"}}',
      ],
      'shadow-20261207-080000-10.jsonl',
    );
    writeLog(
      [
        '{"ts":"2026-12-07T08:05:00.000Z","point":"intent","mode":"shadow","model":"jev-pid-9-served"}',
        '{"ts":"2026-12-07T08:20:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"pid-9-error"}}',
      ],
      'shadow-20261207-080000-9.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T08:10:00.000Z', model: 'jev-pid-10-served' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T08:20:00.000Z', point: 'intent', detail: 'pid-9-error' });
  });

  it('gives a row of an archive of the same second that has no time to the row with one, and shows it only when no row with a time is there', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"point":"intent","mode":"shadow","model":"jev-no-time"}',
        '{"point":"intent","mode":"degraded","error":{"status":500,"kind":"no-time-error"}}',
      ],
      'shadow-20261207-080000-10.jsonl',
    );
    writeLog(['{"ts":"2026-12-07T08:01:00.000Z","point":"intent","mode":"shadow","model":"jev-timed"}'], 'shadow-20261207-080000-9.jsonl');
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T08:01:00.000Z', model: 'jev-timed' });
    // Only the archive without a time holds a degraded row, so that row is shown, with an empty time.
    expect(status.lastError).toEqual({ ts: '', point: 'intent', detail: 'no-time-error' });
  });

  it('withholds a served model and an error detail from an archive when they hold part of the key', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow"}']);
    writeLog(
      [
        '{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-8f3a2c91"}',
        '{"ts":"2026-12-07T06:10:00.000Z","point":"intent","mode":"degraded","error":{"status":500,"kind":"kind-8f3a2c91"}}',
      ],
      'shadow-20261207-080000-2222.jsonl',
    );
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: WITHHELD });
    expect(status.lastError).toEqual({ ts: '2026-12-07T06:10:00.000Z', point: 'intent', detail: WITHHELD });
    const text = renderJevStatus(status, KEY);
    expect(text).not.toContain('8f3a2c91');
    expect(JSON.stringify(status)).not.toContain('8f3a2c91');
  });
});

/** A named pipe at `path`, made with mkfifo. The tests that call it skip on win32. */
function makeFifo(path: string): void {
  execFileSync('mkfifo', [path]);
}

/** The environment of a child process: the process environment without the Jev names, then `values`. */
function childEnv(values: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of JEV_ENV_NAMES) delete env[name];
  return { ...env, ...values };
}

/**
 * Runs `script` as an ES module in a child Node process, with the TypeScript loader. The timeout ends a child that waits on a
 * named pipe, so its status is null and the test fails instead of hanging the run.
 */
function runChild(script: string, env: NodeJS.ProcessEnv): { status: number | null; stdout: string; detail: string } {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env,
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, detail: result.error?.message ?? result.stderr };
}

/** The status that collectJevStatus returns at NOW for `env`, read by a child process. */
function statusInChild(env: NodeJS.ProcessEnv): ReturnType<typeof collectJevStatus> {
  const run = runChild(
    `const { collectJevStatus } = await import(${JSON.stringify(STATUS_URL)});\nconsole.log(JSON.stringify(collectJevStatus(process.env, ${NOW})));`,
    env,
  );
  expect(run.status, `the status returns (a read that waits for a named pipe never ends): ${run.detail}`).toBe(0);
  return JSON.parse(run.stdout);
}

describe('the files the status reads: a named pipe is not waited for, and a link to a regular file is read', () => {
  const liveEnv = () => envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' });

  it.skipIf(process.platform === 'win32')('a named pipe named shadow.jsonl is not waited for: the live log has no rows and an archive is still read', () => {
    mkdirSync(join(dir, 'log'), { recursive: true });
    makeFifo(join(dir, 'log', 'shadow.jsonl'));
    writeLog(
      [
        '{"ts":"2026-12-07T06:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026-11-01"}',
        '{"ts":"2026-12-07T06:10:00.000Z","point":"intent","mode":"degraded","error":{"status":429,"kind":"http-429"}}',
      ],
      'shadow-20261207-080000-2222.jsonl',
    );
    const status = statusInChild(childEnv(liveEnv()));
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T06:00:00.000Z', model: 'jev-2026-11-01' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T06:10:00.000Z', point: 'intent', detail: 'http-429' });
  });

  it.skipIf(process.platform === 'win32')('a named pipe named settings.json is not waited for: the settings file is unreadable and the status returns', () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    makeFifo(join(dir, 'claude', 'settings.json'));
    const run = runChild(
      `const { jevStatusCommand } = await import(${JSON.stringify(STATUS_URL)});\nprocess.exitCode = await jevStatusCommand({ json: true });`,
      childEnv(envFor({ CLAUDE_CONFIG_DIR: join(dir, 'claude') })),
    );
    expect(run.status, `the status returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ apiKey: 'missing', settingsFile: { path: join(dir, 'claude', 'settings.json'), state: 'unreadable' } });
  });

  it.skipIf(process.platform === 'win32')('a named pipe as breaker.json or as the minute file of the limit is not waited for: the breaker is closed and no request is counted', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1', OMC_JEV_MAX_RPM: '60' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    makeFifo(join(settings!.dir, 'breaker.json'));
    makeFifo(join(settings!.dir, `rpm-${minuteKey(NOW)}`));
    const status = statusInChild(childEnv(env));
    expect(status.breaker).toEqual({ enabled: true, open: null });
    expect(status.requestsThisMinute).toEqual({ count: 0, limit: 60 });
  });

  it('a link named shadow.jsonl to a regular file is still read: the target decides', () => {
    mkdirSync(join(dir, 'log'), { recursive: true });
    writeFileSync(join(dir, 'elsewhere.jsonl'), '{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev-linked"}\n');
    symlinkSync(join(dir, 'elsewhere.jsonl'), join(dir, 'log', 'shadow.jsonl'));
    const status = collectJevStatus(liveEnv(), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:00:00.000Z', model: 'jev-linked' });
  });
});

describe('jevEnvironment', () => {
  const settingsPath = () => join(dir, 'settings.json');

  it('keeps a non-empty process value and takes the settings value for an unset or empty Jev variable', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing', OMC_JEV_MAX_RPM: 60 } }));
    const source = jevEnvironment({ OMC_JEV: 'content-rule-judge', OMC_JEV_MAX_RPM: '' }, settingsPath());
    expect(source.env.OMC_JEV).toBe('content-rule-judge');
    expect(source.env.TYPESAFE_API_KEY).toBe(KEY);
    expect(source.env.OMC_JEV_MAX_RPM).toBe('60');
    expect(source.settingsFile).toEqual({ path: settingsPath(), state: 'read' });
  });

  it('keeps an empty key empty, also when the settings hold one', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing' } }));
    const source = jevEnvironment({ OMC_JEV: 'content-rule-judge', TYPESAFE_API_KEY: '' }, settingsPath());
    expect(source.env.TYPESAFE_API_KEY).toBe('');
    expect(source.env.OMC_JEV).toBe('content-rule-judge');
  });

  it('copies only the Jev variables of the env block', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { PATH_HINT: 'x', OMC_JEV: 'content-rule-judge', OMC_JEV_MODEL: true } }));
    const source = jevEnvironment({}, settingsPath());
    expect(source.env.PATH_HINT).toBeUndefined();
    expect(source.env.OMC_JEV).toBe('content-rule-judge');
    expect(source.env.OMC_JEV_MODEL).toBeUndefined();
  });

  it('takes OMC_STATE_DIR from the settings env block, and a non-empty process value wins over it', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: '/settings/state' } }));
    expect(jevEnvironment({}, settingsPath()).env.OMC_STATE_DIR).toBe('/settings/state');
    expect(jevEnvironment({ OMC_STATE_DIR: '' }, settingsPath()).env.OMC_STATE_DIR).toBe('/settings/state');
    expect(jevEnvironment({ OMC_STATE_DIR: '/process/state' }, settingsPath()).env.OMC_STATE_DIR).toBe('/process/state');
  });

  it('reads the Jev variables from the settings env block through the status command, when the process has none', async () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge' } }));
    stubJevEnv({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await jevStatusCommand({ json: true })).toBe(0);
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { state: string; apiKey: string; settingsFile: unknown };
    expect(printed).toMatchObject({
      state: 'shadow',
      apiKey: 'set',
      settingsFile: { path: join(dir, 'claude', 'settings.json'), state: 'read' },
    });
  });

  it.each([
    ['is a JSON array', '[]'],
    ['is a JSON string', '"env"'],
    ['is null', 'null'],
    ['has an env block that is an array', JSON.stringify({ env: [KEY] })],
    ['has an env block that is null', JSON.stringify({ env: null })],
  ])('reports a settings file that %s as unreadable, and reads none of its variables', (_case, content) => {
    writeFileSync(settingsPath(), content);
    expect(jevEnvironment({ OMC_JEV: 'content-rule-judge' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'content-rule-judge' },
      settingsFile: { path: settingsPath(), state: 'unreadable' },
    });
  });

  it('reads a settings file without an env block as read', () => {
    writeFileSync(settingsPath(), JSON.stringify({ omcHud: {} }));
    expect(jevEnvironment({ OMC_JEV: 'content-rule-judge' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'content-rule-judge' },
      settingsFile: { path: settingsPath(), state: 'read' },
    });
  });

  it('reports a missing settings file as not found, and a broken one as unreadable, with the process environment alone', () => {
    expect(jevEnvironment({ OMC_JEV: 'content-rule-judge' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'content-rule-judge' },
      settingsFile: { path: settingsPath(), state: 'not found' },
    });
    writeFileSync(settingsPath(), '{broken');
    expect(jevEnvironment({ OMC_JEV: 'content-rule-judge' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'content-rule-judge' },
      settingsFile: { path: settingsPath(), state: 'unreadable' },
    });
  });
});

describe('the log directory when OMC_DISABLE_MULTIREPO is set only in settings.json', () => {
  const settingsPath = () => join(dir, 'settings.json');

  /** A multi-repo workspace named ws-one: a marker in the parent of the project, and the process runs in the project. */
  function workspaceWithProject(): void {
    mkdirSync(join(dir, 'ws', 'project'), { recursive: true });
    writeFileSync(join(dir, 'ws', WORKSPACE_MARKER), JSON.stringify({ id: 'ws-one' }));
    vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'ws', 'project'));
  }

  /**
   * The log directory a hook resolves: Claude Code gives the hook the env block, so its process environment holds these
   * variables. They are cleared again before the caller reads the status, which then sees only the settings file.
   */
  function hookLogDirWith(values: Record<string, string>): string {
    const names = ['OMC_STATE_DIR', 'OMC_DISABLE_MULTIREPO'];
    for (const name of names) vi.stubEnv(name, values[name] ?? '');
    try {
      return parseJevConfig(process.env).logDir;
    } finally {
      for (const name of names) vi.stubEnv(name, '');
    }
  }

  it('the status reads the directory of the hook when the flag comes only from settings.json', () => {
    const central = join(dir, 'central');
    workspaceWithProject();
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: central, OMC_DISABLE_MULTIREPO: '1' } }));
    stubJevEnv({ OMC_JEV_LOG_DIR: '' });
    const hookLogDir = hookLogDirWith({ OMC_STATE_DIR: central, OMC_DISABLE_MULTIREPO: '1' });

    const status = collectJevStatus(jevEnvironment({}, settingsPath()).env, NOW);

    expect(hookLogDir).toBe(join(central, 'non-git', 'state', 'jev'));
    expect(status.logDir).toBe(hookLogDir);
  });

  it('keeps the workspace directory of the hook when the flag is set in neither place', () => {
    const central = join(dir, 'central');
    workspaceWithProject();
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: central } }));
    stubJevEnv({ OMC_JEV_LOG_DIR: '' });
    const hookLogDir = hookLogDirWith({ OMC_STATE_DIR: central });

    const status = collectJevStatus(jevEnvironment({}, settingsPath()).env, NOW);

    expect(hookLogDir.startsWith(join(central, 'ws-one-'))).toBe(true);
    expect(status.logDir).toBe(hookLogDir);
  });
});

describe('the status when the settings file cannot be read', () => {
  it('shows the unreadable settings file in the text and in the JSON, and exits 0 with the key missing', async () => {
    const settingsFilePath = join(dir, 'claude', 'settings.json');
    mkdirSync(settingsFilePath, { recursive: true });
    stubJevEnv({});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await jevStatusCommand({})).toBe(0);
    expect(await jevStatusCommand({ json: true })).toBe(0);

    const [text = '', json = ''] = logSpy.mock.calls.map((call) => String(call[0]));
    expect(text).toContain(`Settings file: ${settingsFilePath} (unreadable)`);
    expect(JSON.parse(json)).toMatchObject({ apiKey: 'missing', settingsFile: { path: settingsFilePath, state: 'unreadable' } });
  });
});

describe('the log directory when OMC_STATE_DIR is set only in settings.json', () => {
  const settingsPath = () => join(dir, 'settings.json');

  /** The log directory a hook resolves: Claude Code gives a hook the env block, so its process environment holds OMC_STATE_DIR. */
  function hookLogDirFor(stateDir: string): string {
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    try {
      return parseJevConfig(process.env).logDir;
    } finally {
      vi.stubEnv('OMC_STATE_DIR', '');
    }
  }

  function writeHookLog(logDir: string): void {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'shadow.jsonl'),
      [
        JSON.stringify({ ts: '2026-12-07T09:00:00.000Z', point: 'intent', model: 'served-model-a' }),
        JSON.stringify({ ts: '2026-12-07T09:30:00.000Z', point: 'intent', mode: 'degraded', error: { kind: 'timeout' } }),
      ].join('\n') + '\n',
    );
  }

  it('status reads the log under the state root that the hooks use, and shows its last model and last error', () => {
    const central = join(dir, 'central');
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: central, TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    stubJevEnv({ OMC_JEV_LOG_DIR: '' });
    const hookLogDir = hookLogDirFor(central);
    writeHookLog(hookLogDir);

    const status = collectJevStatus(jevEnvironment({}, settingsPath()).env, NOW);

    expect(status.logDir).toBe(hookLogDir);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:00:00.000Z', model: 'served-model-a' });
    expect(status.lastError).toEqual({ ts: '2026-12-07T09:30:00.000Z', point: 'intent', detail: 'timeout' });
  });

  it('the status command reads the same log directory from the settings file of CLAUDE_CONFIG_DIR', async () => {
    const central = join(dir, 'central');
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central, TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    stubJevEnv({ OMC_JEV_LOG_DIR: '' });
    const hookLogDir = hookLogDirFor(central);
    writeHookLog(hookLogDir);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await jevStatusCommand({ json: true })).toBe(0);

    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { logDir: string; lastError: unknown };
    expect(printed.logDir).toBe(hookLogDir);
    expect(printed.lastError).toEqual({ ts: '2026-12-07T09:30:00.000Z', point: 'intent', detail: 'timeout' });
  });

  it('keeps the OMC_STATE_DIR of the process environment over the one in settings.json', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: join(dir, 'settings-central'), TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    const processCentral = join(dir, 'process-central');

    const status = collectJevStatus(jevEnvironment({ OMC_STATE_DIR: processCentral }, settingsPath()).env, NOW);

    expect(status.logDir.startsWith(processCentral)).toBe(true);
    expect(status.logDir).not.toContain('settings-central');
  });

  it('withholds a key fragment that the centralized state root from settings.json holds', () => {
    const fragment = KEY.slice(-8);
    writeFileSync(settingsPath(), JSON.stringify({ env: { OMC_STATE_DIR: join(dir, `state-${fragment}`), TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));

    const status = collectJevStatus(jevEnvironment({}, settingsPath()).env, NOW);
    const text = renderJevStatus(status, KEY);
    const json = JSON.stringify(status);

    expect(status.logDir).toBe(WITHHELD);
    expect(text).toContain(`Log directory: ${WITHHELD}`);
    for (const output of [text, json]) {
      expect(output).not.toContain(fragment);
      expect(holdsPartOfKey(output, KEY)).toBe(false);
    }
  });
});

describe('the notice that the legacy and the centralized state directory both exist', () => {
  /** The last 8 characters of KEY: a fragment of exactly the length the check holds. */
  const FRAGMENT = KEY.slice(-8);

  /**
   * A project outside git with a legacy .omc directory, and a centralized root that holds the directory getOmcRoot
   * uses for a project outside git (`non-git`). The process runs in the project, so getOmcRoot finds both directories.
   */
  function bothDirsIn(central: string): void {
    mkdirSync(join(dir, 'project', '.omc'), { recursive: true });
    mkdirSync(join(central, 'non-git'), { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'project'));
  }

  /** Every console.warn and console.error call of the test, one string per call. */
  function captureStderr(): string[] {
    const stderr: string[] = [];
    const record = (...args: unknown[]) => {
      stderr.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'warn').mockImplementation(record);
    vi.spyOn(console, 'error').mockImplementation(record);
    return stderr;
  }

  it('withholds the notice when the centralized path holds a fragment of the key, in stderr and in the output', async () => {
    const central = join(dir, `state-${FRAGMENT}`);
    bothDirsIn(central);
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_STATE_DIR: central, OMC_JEV_LOG_DIR: '' });
    const stderr = captureStderr();
    const stdout: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(0);

    expect(stderr).toEqual([WITHHELD]);
    expect(stdout.join('\n')).toContain(`Log directory: ${WITHHELD}`);
    const output = [...stderr, ...stdout].join('\n');
    expect(output).not.toContain(FRAGMENT);
    expect(holdsPartOfKey(output, KEY)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('withholds the whole notice when a fragment of the key comes before a colon in the path', async () => {
    const central = join(dir, `state-${FRAGMENT}: x`);
    bothDirsIn(central);
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_STATE_DIR: central, OMC_JEV_LOG_DIR: '' });
    const stderr = captureStderr();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await jevStatusCommand({})).toBe(0);

    expect(stderr).toEqual([WITHHELD]);
  });

  it('prints the notice unchanged when neither path holds a fragment of the key', async () => {
    const central = join(dir, 'state-plain');
    bothDirsIn(central);
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_STATE_DIR: central, OMC_JEV_LOG_DIR: '' });
    const stderr = captureStderr();
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await jevStatusCommand({})).toBe(0);

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain(`legacy state dir (${join(dir, 'project', '.omc')})`);
    expect(stderr[0]).toContain(`centralized state dir (${join(central, 'non-git')})`);
    expect(stderr[0]).not.toContain(WITHHELD);
  });
});

describe('jevStatusCommand', () => {
  it('status --json with Jev off returns state off with exit code 0 and makes no transport call', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'off', OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker') });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await jevStatusCommand({ json: true });

    expect(exitCode).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { state: string; reason: string };
    expect(printed).toMatchObject({ state: 'off', reason: 'OMC_JEV=off' });
  });

  it('prints neither the key nor a fragment of it in text or JSON output', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker') });
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(0);
    expect(await jevStatusCommand({ json: true })).toBe(0);

    const text = printed.join('\n');
    expect(text).toContain('Jev: active');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });
});

describe('the key check of what the status returns and prints', () => {
  /** The last 8 characters of KEY: a fragment of exactly the length the check holds. */
  const FRAGMENT = KEY.slice(-8);

  it('withholds a fragment that the log directory and the settings file path hold, in the text and in the JSON', async () => {
    const settingsDir = join(dir, `claude-${FRAGMENT}`);
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ env: {} }));
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_LOG_DIR: join(dir, `log-${FRAGMENT}`) });
    vi.stubEnv('CLAUDE_CONFIG_DIR', settingsDir);
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(0);
    expect(await jevStatusCommand({ json: true })).toBe(0);

    const [text = '', json = ''] = printed;
    expect(text).toContain(`Log directory: ${WITHHELD}`);
    expect(text).toContain(`Settings file: ${WITHHELD} (read)`);
    expect(JSON.parse(json)).toMatchObject({ logDir: WITHHELD, settingsFile: { path: WITHHELD, state: 'read' } });
    for (const output of [text, json]) {
      expect(output).not.toContain(FRAGMENT);
      expect(output).not.toContain(KEY);
      expect(holdsPartOfKey(output, KEY)).toBe(false);
    }
  });

  it('prints a path that holds no 8 characters of the key unchanged, in the text and in the JSON', async () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: {} }));
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' });
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(0);
    expect(await jevStatusCommand({ json: true })).toBe(0);

    const [text = '', json = ''] = printed;
    expect(text).toContain(`Log directory: ${join(dir, 'log')}`);
    expect(text).toContain(`Settings file: ${join(dir, 'claude', 'settings.json')} (read)`);
    expect(JSON.parse(json)).toMatchObject({
      logDir: join(dir, 'log'),
      settingsFile: { path: join(dir, 'claude', 'settings.json'), state: 'read' },
    });
  });

  it('withholds a fragment split by a space, and shows a run of 7 characters, which the check does not hold', () => {
    const split = `${FRAGMENT.slice(0, 3)} ${FRAGMENT.slice(3)}`;
    const seven = KEY.slice(0, 7);
    expect(collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_LOG_DIR: join(dir, split) }), NOW).logDir).toBe(WITHHELD);
    expect(collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_LOG_DIR: join(dir, seven) }), NOW).logDir).toBe(join(dir, seven));
  });

  it('withholds a fragment that a log row, the breaker file and the registry hold, in the text and in the JSON', () => {
    writeLog([
      `{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev-${FRAGMENT}"}`,
      `{"ts":"2026-12-07T09:01:00.000Z","point":"intent","mode":"degraded","reason":"http-${FRAGMENT}"}`,
    ]);
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, 'breaker.json'), JSON.stringify({ until: NOW + 5 * 60_000, reason: `http-${FRAGMENT}`, since: NOW }));
    const registry = { intent: { status: 'experimental', calibrationModel: `jev-${FRAGMENT}` } } as unknown as JevRegistry;

    const status = collectJevStatus(env, NOW, registry);

    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:00:00.000Z', model: WITHHELD });
    expect(status.lastError).toEqual({ ts: '2026-12-07T09:01:00.000Z', point: 'intent', detail: WITHHELD });
    expect(status.breaker.open).toEqual({ until: new Date(NOW + 5 * 60_000).toISOString(), reason: WITHHELD });
    expect(status.points.find((point) => point.name === 'intent')?.calibrationModel).toBe(WITHHELD);
    const text = renderJevStatus(status);
    expect(text).not.toContain(FRAGMENT);
    expect(JSON.stringify(status)).not.toContain(FRAGMENT);
    expect(holdsPartOfKey(text + JSON.stringify(status), KEY)).toBe(false);
  });

  it('withholds a fragment in the error line it prints', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' });
    vi.spyOn(console, 'log').mockImplementation(() => {
      throw new Error(`cannot print ${FRAGMENT}`);
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(1);
    // The error text holds the fragment, so the whole text is withheld; the line keeps its prefix.
    expect(errors).toEqual([`[OMC] Failed to read Jev status: ${WITHHELD}`]);
    expect(errors[0]).not.toContain(FRAGMENT);
  });

  it('replaces each string that holds part of the key, at any depth, and leaves the other values as they are', () => {
    const value = { a: `x-${KEY}`, b: [1, true, null, 'plain'], c: { d: `jev-${FRAGMENT}`, e: null, n: 0 } };
    const before = structuredClone(value);
    expect(withholdKeyFragments(value, KEY)).toEqual({ a: WITHHELD, b: [1, true, null, 'plain'], c: { d: WITHHELD, e: null, n: 0 } });
    expect(value).toEqual(before);
  });

  it('holds a key shorter than 8 characters whole, and the result stays valid JSON', () => {
    const shown = withholdKeyFragments({ path: '/x/abc/y', count: 2 }, 'abc');
    expect(shown).toEqual({ path: WITHHELD, count: 2 });
    expect(JSON.parse(JSON.stringify(shown))).toEqual(shown);
  });
});

describe('the key check of joined lines, numbers, short keys and the env block', () => {
  it('withholds the error line of the status when the key is only in the env block of settings.json', async () => {
    const fragment = KEY.slice(-8);
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    stubJevEnv({});
    vi.spyOn(console, 'log').mockImplementation(() => {
      throw new Error(`cannot print ${fragment}`);
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(1);
    expect(errors).toEqual([`[OMC] Failed to read Jev status: ${WITHHELD}`]);
  });

  it('withholds a fragment in the log directory when the key is only in the env block, in the text and in the JSON', async () => {
    const fragment = KEY.slice(-8);
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active' } }));
    stubJevEnv({ OMC_JEV_LOG_DIR: join(dir, `log-${fragment}`) });
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(0);
    expect(await jevStatusCommand({ json: true })).toBe(0);

    const [text = '', json = ''] = printed;
    expect(text).toContain(`Log directory: ${WITHHELD}`);
    expect(JSON.parse(json)).toMatchObject({ logDir: WITHHELD });
    for (const output of [text, json]) {
      expect(output).not.toContain(fragment);
      expect(holdsPartOfKey(output, KEY)).toBe(false);
    }
  });

  it('withholds the last error line when its fields make up a fragment only when they are joined', () => {
    const key = 'tsk-6d5c4b3a-end';
    writeLog(['{"ts":"2026-12-07T09:01:00.000Z","point":"6d5c","mode":"degraded","reason":"4b3a"}']);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.lastError).toEqual({ ts: '2026-12-07T09:01:00.000Z', point: '6d5c', detail: '4b3a' });

    const text = renderJevStatus(status, key);
    expect(text).toContain(`Last error: ${WITHHELD}`);
    expect(holdsPartOfKey(text, key)).toBe(false);
    expect(holdsPartOfKey(JSON.stringify(status), key)).toBe(false);
  });

  it('withholds the requests line when its count and limit make up a fragment only when they are joined', () => {
    const key = 'tsk-7of12345-rest';
    const env = envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '12345' });
    const settings = breakerSettings(env, ENDPOINT, key);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW)}`), Array.from({ length: 7 }, (_, i) => `r${i} 12345`).join('\n') + '\n');

    const status = collectJevStatus(env, NOW);
    expect(status.requestsThisMinute).toEqual({ count: 7, limit: 12345 });
    const text = renderJevStatus(status, key);
    expect(text).toContain(`Requests this UTC minute: ${WITHHELD}`);
    expect(holdsPartOfKey(text, key)).toBe(false);
  });

  it('withholds a limit whose digits make up a fragment of the key, in the JSON and in the text', () => {
    const key = 'tsk-99887766';
    const env = envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '99887766' });
    const status = collectJevStatus(env, NOW);
    expect(status.requestsThisMinute).toEqual({ count: 0, limit: WITHHELD });

    const text = renderJevStatus(status, key);
    expect(text).toContain(`Requests this UTC minute: 0 of ${WITHHELD}`);
    for (const output of [text, JSON.stringify(status)]) {
      expect(output).not.toContain('99887766');
      expect(holdsPartOfKey(output, key)).toBe(false);
    }
  });

  it('holds a key shorter than 8 characters only as a whole word, so a word that contains it is shown', () => {
    expect(holdsPartOfKey('/x/abc/y', 'abc')).toBe(true);
    expect(holdsPartOfKey('/x/abcdef/y', 'abc')).toBe(false);
    expect(withholdKeyFragments({ path: '/x/abcdef' }, 'abc')).toEqual({ path: '/x/abcdef' });
  });

  it('holds a key shorter than 8 characters that white space splits in the text, and still shows a word that only contains it', () => {
    expect(holdsPartOfKey('  ok   model: x', 'ok model')).toBe(true);
    expect(holdsPartOfKey('  ok   model: x', 'okmodel')).toBe(true);
    expect(holdsPartOfKey('this is ok', 'ok')).toBe(true);
    expect(holdsPartOfKey('ab cdef', 'abc')).toBe(false);
  });

  it('holds a key shorter than 8 characters that white space splits wherever it stands in the line, and shows an ordinary line', () => {
    expect(holdsPartOfKey('x ab c', 'ab c')).toBe(true);
    expect(holdsPartOfKey('ab c d', 'ab c')).toBe(true);
    expect(holdsPartOfKey('warn ab c: x', 'ab c')).toBe(true);
    expect(holdsPartOfKey('a b cd', 'ab c')).toBe(false);
    expect(shownLine('warn ab c: x', 'ab c')).toBe(WITHHELD);
    expect(shownLine('Last error: none in the log', 'ab c')).toBe('Last error: none in the log');
  });

  it('keeps a state that a short key only contains in the status and in the text', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'act', OMC_JEV: 'content-rule-judge:active' }), NOW);
    expect(status.state).toBe('active');
    expect(renderJevStatus(status, 'act')).toContain('Jev: active');
  });

  it('does not read the key as missing when a short key equals the word set', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'set', OMC_JEV: 'content-rule-judge:active' }), NOW);
    expect(status.apiKey).toBe(WITHHELD);
    expect(JSON.stringify(status)).toContain(`"apiKey":"${WITHHELD}"`);
    expect(renderJevStatus(status, 'set')).toContain(`API key: ${WITHHELD}`);
    expect(renderJevStatus(status, 'set')).not.toContain('API key: missing');
  });
});

describe('the label of a status line that the key equals or holds', () => {
  it('withholds the line whose label is a short key that the label holds as a word', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'API', OMC_JEV: 'content-rule-judge:active' }), NOW);
    const lines = renderJevStatus(status, 'API').split('\n');
    expect(lines[0]).toBe('Jev: active');
    expect(lines[1]).toBe(WITHHELD);
    expect(lines.join('\n')).not.toContain('API key:');
  });

  it('withholds the model line when a short key equals its label', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'Model', OMC_JEV: 'content-rule-judge:active' }), NOW);
    const lines = renderJevStatus(status, 'Model').split('\n');
    expect(lines[3]).toBe(WITHHELD);
    expect(lines.join('\n')).not.toContain('Model:');
  });

  it('withholds the endpoint line when a key of 8 characters is the whole of its label', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'Endpoint', OMC_JEV: 'content-rule-judge:active' }), NOW);
    const lines = renderJevStatus(status, 'Endpoint').split('\n');
    expect(lines[2]).toBe(WITHHELD);
    expect(lines.join('\n')).not.toContain('Endpoint:');
  });

  it('keeps the label of a line whose text holds the key, and withholds the text', () => {
    expect(shownLine(`Log directory: /tmp/${KEY}/log`, KEY)).toBe(`Log directory: ${WITHHELD}`);
    expect(shownLine('Log directory: /tmp/log', KEY)).toBe('Log directory: /tmp/log');
  });

  it('withholds the whole line when a key run starts in the label and ends in the text', () => {
    expect(shownLine('Label: xyzwvut', 'l:xyzwvut')).toBe(WITHHELD);
  });

  it('withholds the error line when the key equals a word of its prefix', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: 'status', OMC_JEV: 'content-rule-judge:active' });
    vi.spyOn(console, 'log').mockImplementation(() => {
      throw new Error('cannot print the log');
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({})).toBe(1);
    expect(errors).toEqual([WITHHELD]);
  });
});

/** Words the output prints, each of them a value a key may equal: the output must not show such a key in any form. */
const COLLIDING_KEYS = ['key', 'set', 'withheld', 'ok', 'unset', '***', '[withheld]'];

/** The shape of a JSON value: its property names at every depth, each other value replaced by the word leaf. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shapeOf(item)]));
  }
  return 'leaf';
}

/** Every string value of a JSON value, at any depth. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

describe('a short key split by white space in the printed status', () => {
  it('withholds the API key line and the log directory line that hold the key as two words, in the text and in the JSON', () => {
    const key = 'API key';
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge:active', OMC_JEV_LOG_DIR: join(dir, 'API key', 'log') }), NOW);
    const text = renderJevStatus(status, key);
    const lines = text.split('\n');
    expect(lines[1]).toBe(WITHHELD);
    expect(lines).toContain(`Log directory: ${WITHHELD}`);
    expect(holdsPartOfKey(text, key)).toBe(false);
    expect(holdsPartOfKey(JSON.stringify(status), key)).toBe(false);
  });

  it('withholds the last served model when its name holds the key as two words, in the printed line', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev   API  key-2026"}']);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'API key', OMC_JEV: 'content-rule-judge' }), NOW);
    expect(status.model.lastServed).toEqual({ ts: '2026-12-07T09:00:00.000Z', model: WITHHELD });
    expect(renderJevStatus(status, 'API key')).toContain(`last served: ${WITHHELD} at 2026-12-07T09:00:00.000Z`);
  });
});

describe('a key equal to a word the status prints', () => {
  const statusFor = (key: string) =>
    collectJevStatus(
      envFor({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1', OMC_JEV_MAX_RPM: '60' }),
      NOW,
    );

  it.each([
    ['key', '[withheld]'],
    ['set', '[withheld]'],
    ['ok', '[withheld]'],
    ['unset', '[withheld]'],
    ['withheld', '***'],
    ['[withheld]', '***'],
    ['***', '[withheld]'],
    [KEY, '[withheld]'],
  ])('the placeholder for the key %s is %s', (key, placeholder) => {
    expect(withheldText(key)).toBe(placeholder);
  });

  it.each(COLLIDING_KEYS)('withholds the key %s in the text and in the JSON, and keeps the shape of the object', (key) => {
    const json = JSON.parse(JSON.stringify(statusFor(key)));
    for (const line of renderJevStatus(statusFor(key), key).split('\n')) expect(holdsPartOfKey(line, key)).toBe(false);
    for (const value of stringsOf(json)) expect(holdsPartOfKey(value, key)).toBe(false);
    expect(holdsPartOfKey(withheldText(key), key)).toBe(false);
    expect(shapeOf(json)).toEqual(shapeOf(JSON.parse(JSON.stringify(statusFor('unrelated-key-0987')))));
  });

  it('checks the printed line again: a label and a placeholder can make a run of the key between them', () => {
    expect(shownLine('Log directory: /var/ctory:[wxyz/x', 'ctory:[wxyz')).toBe(WITHHELD);
  });

  it('does not read a withheld state as running: a retired point whose state equals the key shows no enabled claim', () => {
    const registry = { intent: { status: 'retired', calibrationModel: 'not recorded' } } as unknown as JevRegistry;
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: 'off', OMC_JEV: 'model-routing' }), NOW, registry);
    expect(status.points.find((point) => point.name === 'intent')).toMatchObject({ state: WITHHELD, registryStatus: 'retired' });
    const text = renderJevStatus(status, 'off');
    expect(text).toMatch(/^  intent\s+\[withheld\]\s+retired$/m);
    expect(text).not.toContain('retired, enabled');
  });
});

describe('a key equal to a JSON property name of the status', () => {
  it.each(['points', 'endpoint', 'lastServed'])('prints the literal null with exit code 0 and no message when the key is the property name %s', async (key) => {
    stubJevEnv({ TYPESAFE_API_KEY: key, OMC_JEV: 'content-rule-judge:active' });
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({ json: true })).toBe(0);

    expect(printed).toEqual(['null']);
    expect(errors).toEqual([]);
  });

  it('prints the object as before when the key equals no property name', async () => {
    stubJevEnv({ TYPESAFE_API_KEY: 'unrelated-key-0987', OMC_JEV: 'content-rule-judge:active' });
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    expect(await jevStatusCommand({ json: true })).toBe(0);

    expect(JSON.parse(printed.join('\n'))).toMatchObject({ state: 'active', apiKey: 'set' });
  });

  it('finds a property name at any depth, in objects and in arrays, and prints the object when no name holds the key', () => {
    expect(shownJson({ model: { lastServed: null } }, 'lastServed')).toBe('null');
    expect(shownJson({ items: [{ endpoint: 'x' }] }, 'endpoint')).toBe('null');
    expect(shownJson({ items: [{ endpoint: 'x' }] }, 'unrelated-key-0987')).toBe(JSON.stringify({ items: [{ endpoint: 'x' }] }, null, 2));
  });
});

describe('the external LLM switch read from the project outside a session', () => {
  let home: string;
  let root: string;
  let sub: string;

  /** A git project with a subdirectory; the process runs in the subdirectory and the environment has no CLAUDE_PROJECT_DIR. */
  beforeEach(() => {
    clearSecurityConfigCache();
    const real = realpathSync.native(dir);
    home = join(real, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('APPDATA', join(home, 'AppData'));
    root = join(real, 'repo');
    sub = join(root, 'src');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    vi.spyOn(process, 'cwd').mockReturnValue(sub);
  });

  afterEach(() => {
    clearSecurityConfigCache();
  });

  function writeProjectConfig(content: string): void {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'omc.jsonc'), content);
  }

  it('reads the project file of the project root from a subdirectory, and turns Jev off as a session does', () => {
    writeProjectConfig(JSON.stringify({ security: { disableExternalLLM: true } }));

    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT }), NOW);

    expect(status).toMatchObject({ state: 'off', apiKey: 'set' });
    expect(status.reason).toContain('external LLM use is disabled');
    expect(JSON.stringify(status)).not.toContain(KEY);
  });

  it('reads OMC_SECURITY from the env block of the settings file outside a session', () => {
    const settingsPath = join(home, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ env: { OMC_SECURITY: 'strict' } }));

    const env = jevEnvironment(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT }), settingsPath).env;
    const status = collectJevStatus(env, NOW);

    expect(status).toMatchObject({ state: 'off', apiKey: 'set' });
    expect(status.reason).toContain('external LLM use is disabled');
  });

  it('names the project config file that cannot be parsed, since its security settings are not applied', () => {
    writeProjectConfig('{"security": { "disableExternalLLM": true ');
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT }), NOW);

    expect(warnings).toContain(`${join(root, '.claude', 'omc.jsonc')} cannot be read as JSON, so the security settings in it are not applied`);
  });

  it('stays silent about a project config file that parses, and about a project without one', () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT }), NOW);
    writeProjectConfig(JSON.stringify({ security: { restrictToolPaths: true } }));
    collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT }), NOW);

    expect(warnings).toEqual([]);
  });
});

describe('omc jev status (Commander)', () => {
  const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;

  afterEach(() => {
    if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
    else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
  });

  it('registers jev with the status subcommand and runs it with --json, exiting 0', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    stubJevEnv({ OMC_JEV: 'off', OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker') });
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();
    const jevCmd = program.commands.find((command) => command.name() === 'jev');
    expect(jevCmd?.commands.map((command) => command.name())).toContain('status');

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as () => never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'omc', 'jev', 'status', '--json']);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ state: 'off' });
  });
});
