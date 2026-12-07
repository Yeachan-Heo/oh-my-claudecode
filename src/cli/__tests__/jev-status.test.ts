import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakerSettings, minuteKey } from '../../../scripts/lib/jev-breaker.mjs';
import { collectJevStatus, jevEnvironment, jevStatusCommand, renderJevStatus, type JevRegistry } from '../commands/jev-status.js';

const KEY = 'tsk-test-SECRET-KEY-8f3a2c91';
const ENDPOINT = 'https://jev.example.test/v1/systemone';
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);

const JEV_ENV_NAMES = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_ENDPOINT',
  'OMC_JEV_MODEL',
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

function stubJevEnv(values: Record<string, string> = {}): void {
  const env = envFor(values);
  for (const name of JEV_ENV_NAMES) vi.stubEnv(name, env[name] ?? '');
  // No settings file of the machine is read: the test directory has none.
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
}

function writeLog(lines: string[]): void {
  mkdirSync(join(dir, 'log'), { recursive: true });
  writeFileSync(join(dir, 'log', 'shadow.jsonl'), lines.join('\n') + '\n');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-status-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('collectJevStatus', () => {
  it('shows the registry status of each point and marks a retired one', () => {
    const registry = {
      intent: { status: 'retired', calibrationModel: 'not recorded' },
      'model-routing': { status: 'experimental', calibrationModel: 'not recorded' },
    } as unknown as JevRegistry;
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent:active,model-routing' }), NOW, registry);
    expect(status.points.find((point) => point.name === 'intent')).toMatchObject({ state: 'active', registryStatus: 'retired', calibrationModel: 'not recorded' });
    const text = renderJevStatus(status);
    expect(text).toMatch(/^  intent\s+active\s+retired, enabled$/m);
    expect(text).toMatch(/^  model-routing\s+shadow\s+experimental$/m);
    expect(text).toMatch(/^  slop-warning\s+off\s+not in the registry$/m);
  });

  it('names a retired point that is off as retired, and a retired point that runs as retired, enabled (registry of the code)', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' }), NOW);
    expect(status.points.find((point) => point.name === 'intent')).toMatchObject({ state: 'shadow', registryStatus: 'retired' });
    expect(renderJevStatus(status)).toMatch(/^  intent\s+shadow\s+retired, enabled$/m);
    expect(renderJevStatus(collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing' }), NOW))).toMatch(/^  intent\s+off\s+retired$/m);
  });

  it('shows the log directory it reads, in text and JSON', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' }), NOW);
    expect(status.logDir).toBe(join(dir, 'log'));
    expect(renderJevStatus(status)).toContain(`Log directory: ${join(dir, 'log')}`);
  });

  it('shows the last served model cleaned as the log cleans it: no control characters', () => {
    writeLog(['{"ts":"2026-12-07T09:00:00.000Z","point":"intent","mode":"shadow","model":"jev-2026\\u001b[31m-11-01\\r\\nnext"}']);
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' }), NOW);
    expect(status.model.lastServed?.model).toBe('jev-2026 [31m-11-01 next');
    expect(renderJevStatus(status)).not.toContain('\u001b');
  });

  it('withholds an endpoint or a requested model that holds part of the key, in the text and in the JSON', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_ENDPOINT: `https://jev.example.test/${KEY}`, OMC_JEV_MODEL: `jev-${KEY}` }), NOW);
    expect(status.endpoint).toBe('[withheld: it holds part of the key]');
    expect(status.model.requested).toBe('[withheld: it holds part of the key]');
    const text = renderJevStatus(status) + JSON.stringify(status);
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('reports off with the reason when no key is set', () => {
    const status = collectJevStatus(envFor({ OMC_JEV: 'intent:active' }), NOW);
    expect(status).toMatchObject({ state: 'off', reason: 'TYPESAFE_API_KEY is not set', apiKey: 'missing' });
  });

  it('a literal loopback endpoint is on with no key; without OMC_JEV its off reason is the points, not the key', () => {
    const loopback = 'http://127.0.0.1:9/v1/systemone';
    const on = collectJevStatus(envFor({ OMC_JEV: 'intent:active', OMC_JEV_ENDPOINT: loopback }), NOW);
    expect(on.state).not.toBe('off');
    expect(on.reason).toBeNull();
    expect(on).toMatchObject({ apiKey: 'missing' });
    const idle = collectJevStatus(envFor({ OMC_JEV_ENDPOINT: loopback }), NOW);
    expect(idle).toMatchObject({ state: 'off', reason: 'no point is enabled (set OMC_JEV)', apiKey: 'missing' });
  });

  it('reports off with the reason when OMC_JEV=off, even with a key', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'off' }), NOW);
    expect(status).toMatchObject({ state: 'off', reason: 'OMC_JEV=off', apiKey: 'set' });
  });

  it('never shows the key or any fragment of it', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent:active', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1', OMC_JEV_MAX_RPM: '60' });
    const status = collectJevStatus(env, NOW);
    const text = renderJevStatus(status) + JSON.stringify(status);
    expect(text).toContain('set (value not shown)');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('shows the endpoint without user information, query or fragment', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_ENDPOINT: 'https://user:pw-SECRET@jev.example.test/v1/systemone?token=abc#x' }), NOW);
    expect(status.endpoint).toBe(ENDPOINT);
    expect(JSON.stringify(status)).not.toContain('pw-SECRET');
    expect(JSON.stringify(status)).not.toContain('token=abc');
  });

  it('gives each point its state from pointState and lists the named-only points too', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent:active,model-routing' }), NOW);
    const states = Object.fromEntries(status.points.map((point) => [point.name, point.state]));
    expect(states).toMatchObject({ intent: 'active', 'model-routing': 'shadow', 'slop-warning': 'off', compaction: 'off', delegation: 'off' });
    expect(Object.keys(states)).toEqual(expect.arrayContaining(['delegation', 'session-routing']));
    expect(status.state).toBe('active');
    expect(status.reason).toBeNull();
  });

  it('shows the open breaker with the time it closes, and a closed one as closed', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_BREAKER: '1' });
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
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '60' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW)}`), 'a1 60\nb2 60\nc3 60\n');
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW - 60_000)}`), 'x 60\ny 60\nz 60\nw 60\nv 60\n');
    expect(collectJevStatus(env, NOW).requestsThisMinute).toEqual({ count: 3, limit: 60 });
    expect(renderJevStatus(collectJevStatus(env, NOW))).toContain('Requests this UTC minute: 3 of 60');
  });

  it('counts the requests the limit granted, not the lines: a line refused at a lower threshold takes no slot', () => {
    const env = envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_MAX_RPM: '60' });
    const settings = breakerSettings(env, ENDPOINT, KEY);
    expect(settings).toBeDefined();
    mkdirSync(settings!.dir, { recursive: true });
    writeFileSync(join(settings!.dir, `rpm-${minuteKey(NOW)}`), 'a1 60\nb2 60\nc3 1\n');
    expect(collectJevStatus(env, NOW).requestsThisMinute).toEqual({ count: 2, limit: 60 });
  });

  it('has no request count and says so when OMC_JEV_MAX_RPM is not set', () => {
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' }), NOW);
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
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent', OMC_JEV_MODEL: 'jev-2026-12-01' }), NOW);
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
    const status = collectJevStatus(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' }), NOW);
    expect(status.model.lastServed).toBeNull();
    expect(status.lastError).toBeNull();
    const text = renderJevStatus(status);
    expect(text).toContain('no served model in the log');
    expect(text).toContain('Last error: none in the log');
  });
});

describe('jevEnvironment', () => {
  const settingsPath = () => join(dir, 'settings.json');

  it('keeps a non-empty process value and takes the settings value for an unset or empty one', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'model-routing', OMC_JEV_MAX_RPM: 60 } }));
    const source = jevEnvironment({ OMC_JEV: 'intent', TYPESAFE_API_KEY: '' }, settingsPath());
    expect(source.env.OMC_JEV).toBe('intent');
    expect(source.env.TYPESAFE_API_KEY).toBe(KEY);
    expect(source.env.OMC_JEV_MAX_RPM).toBe('60');
    expect(source.settingsFile).toEqual({ path: settingsPath(), state: 'read' });
  });

  it('copies only the Jev variables of the env block', () => {
    writeFileSync(settingsPath(), JSON.stringify({ env: { PATH_HINT: 'x', OMC_JEV: 'intent', OMC_JEV_MODEL: true } }));
    const source = jevEnvironment({}, settingsPath());
    expect(source.env.PATH_HINT).toBeUndefined();
    expect(source.env.OMC_JEV).toBe('intent');
    expect(source.env.OMC_JEV_MODEL).toBeUndefined();
  });

  it('reads the Jev variables from the settings env block through the status command, when the process has none', async () => {
    mkdirSync(join(dir, 'claude'), { recursive: true });
    writeFileSync(join(dir, 'claude', 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent' } }));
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

  it('reports a missing settings file as not found, and a broken one as unreadable, with the process environment alone', () => {
    expect(jevEnvironment({ OMC_JEV: 'intent' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'intent' },
      settingsFile: { path: settingsPath(), state: 'not found' },
    });
    writeFileSync(settingsPath(), '{broken');
    expect(jevEnvironment({ OMC_JEV: 'intent' }, settingsPath())).toEqual({
      env: { OMC_JEV: 'intent' },
      settingsFile: { path: settingsPath(), state: 'unreadable' },
    });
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
    stubJevEnv({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'intent:active', OMC_JEV_LOG_DIR: join(dir, 'log'), OMC_JEV_BREAKER_DIR: join(dir, 'breaker') });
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
