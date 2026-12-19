import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/keyword-detector.mjs', import.meta.url));
const libModule = fileURLToPath(new URL('../../scripts/lib/time-envelope.mjs', import.meta.url));
const START = '2026-12-16T22:45:10Z';
const LINE = '[time] Wed 2026-12-16 23:45:10 CET (Europe/Berlin)';
const ON = { OMC_TIME_ENVELOPE: '1', OMC_USER_TIMEZONE: 'Europe/Berlin' };

// The hook reads the clock through Date.now() and new Date(); this preload pins both to TIME_ENVELOPE_TEST_NOW_MS.
const CLOCK_PRELOAD = `const fixed = Number(process.env.TIME_ENVELOPE_TEST_NOW_MS);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
  static now() { return fixed; }
};
`;

// Digest of a log directory, as the Jev delivery guard names its daily files.
function dailyFile(deliveryDir: string, logDir: string, kind: string): string {
  const [name, extension] = kind.split('.');
  const digest = createHash('sha256').update(logDir).digest('hex').slice(0, 16);
  return join(deliveryDir, `${name}-${digest}.${extension}`);
}

describe('time envelope (OMC_TIME_ENVELOPE)', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-time-envelope-'));
    writeFileSync(join(cwd, 'clock.mjs'), CLOCK_PRELOAD);
  });

  afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

  function run(prompt: string, options: { at?: string; session?: string; env?: Record<string, string> } = {}): string {
    const base = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !name.startsWith('OMC_') && name !== 'CLAUDE_PLUGIN_ROOT'));
    const result = spawnSync(process.execPath, [script], {
      cwd,
      input: JSON.stringify({ prompt, session_id: options.session ?? 's1', cwd }),
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...base,
        HOME: cwd,
        USERPROFILE: cwd,
        CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
        NODE_OPTIONS: `--import ${pathToFileURL(join(cwd, 'clock.mjs')).href}`,
        TIME_ENVELOPE_TEST_NOW_MS: String(Date.parse(options.at ?? START)),
        ...options.env,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  function contextOf(stdout: string): string {
    return JSON.parse(stdout).hookSpecificOutput.additionalContext;
  }

  function laterBy(seconds: number): string {
    return new Date(Date.parse(START) + seconds * 1000).toISOString();
  }

  it('adds the local time to the first turn of a session', () => {
    const out = JSON.parse(run('hi', { env: ON }));
    expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(out.hookSpecificOutput.additionalContext).toBe(LINE);
    expect(out).not.toHaveProperty('suppressOutput');
  });

  it.each([
    [30, '+30s'],
    [4 * 60, '+4m'],
    [2 * 3600, '+2h'],
    [3 * 86400, '+3d'],
  ])('ends the time line with the time since the previous prompt after %i s', (seconds, suffix) => {
    run('hi', { env: ON });
    const context = contextOf(run('hi', { at: laterBy(seconds), env: ON }));
    expect(context.startsWith('[time] ')).toBe(true);
    expect(context.endsWith(` ${suffix}`)).toBe(true);
  });

  it('measures the elapsed time from the previous prompt, not from the first one', () => {
    run('hi', { env: ON });
    expect(contextOf(run('hi', { at: laterBy(30), env: ON }))).toMatch(/ \+30s$/);
    expect(contextOf(run('hi', { at: laterBy(40), env: ON }))).toMatch(/ \+10s$/);
  });

  it('keeps the last prompt time per session: a new session has no elapsed time, and the other session keeps its own', () => {
    run('hi', { session: 'a', env: ON });
    expect(contextOf(run('hi', { session: 'b', at: laterBy(30), env: ON }))).toMatch(/\(Europe\/Berlin\)$/);
    expect(contextOf(run('hi', { session: 'a', at: laterBy(60), env: ON }))).toMatch(/ \+1m$/);
  });

  it('keeps the output unchanged when the switch is off', () => {
    expect(run('hi')).toBe('{"continue":true,"suppressOutput":true}');
  });

  it('uses the host zone when OMC_USER_TIMEZONE is not a zone name', () => {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const context = contextOf(run('hi', { env: { OMC_TIME_ENVELOPE: '1', OMC_USER_TIMEZONE: 'Mars/Base' } }));
    expect(context.startsWith('[time] ')).toBe(true);
    expect(context.endsWith(`(${host})`)).toBe(true);
  });

  it('keeps the skill invocation text and puts the time line last', () => {
    const lines = contextOf(run('ralph fix the bug in src/auth.ts', { env: ON })).split('\n');
    expect(lines[lines.length - 1]).toBe(LINE);
    expect(lines.slice(0, -1).join('\n')).toContain('[MAGIC KEYWORD: RALPH]');
    expect(lines.filter((line: string) => line.startsWith('[time]'))).toHaveLength(1);
  });

  it('puts the Jev guard message in systemMessage and the time line in additionalContext', () => {
    const now = Date.parse(START);
    const logDir = join(cwd, 'jev-logs');
    const deliveryDir = join(cwd, '.claude', '.omc', 'jev-delivery');
    mkdirSync(deliveryDir, { recursive: true });
    // A fresh daily check keeps the detached daily worker out of the test.
    writeFileSync(dailyFile(deliveryDir, logDir, 'daily.json'), JSON.stringify({ lastStart: now }));
    writeFileSync(dailyFile(deliveryDir, logDir, 'delivery.json'), JSON.stringify({
      ts: now - 3600000, windowHours: 24, decisions: 100, withAgent: 100, delivered: 85,
      deliveredPercent: 85, deliveredPercentFull: 85.3, interruptedAgentHooks: 0, interruptedOtherHooks: 0,
    }));
    const sessionDir = join(cwd, '.claude', '.omc', 'state', 'sessions', 'guard');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'jev-guard-state.json'), JSON.stringify({
      start: now - 86400000, hooks: null, env: null, warnedHooks: null, warnedEnv: null, shownByLogDir: {},
    }));

    const out = JSON.parse(run('hi', {
      session: 'guard',
      env: { ...ON, OMC_JEV_GUARD: '1', OMC_JEV: 'model-routing:active', TYPESAFE_API_KEY: 'test-key', OMC_JEV_LOG_DIR: logDir },
    }));
    expect(out.systemMessage).toContain('85');
    expect(out.hookSpecificOutput.additionalContext).toBe(LINE);
  });

  it('omits the elapsed time and keeps the hook running when the state directory is unusable', () => {
    // A file where the state directory belongs: reads and writes under it fail.
    mkdirSync(join(cwd, '.omc', 'state'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'state', 'time-envelope'), '');
    expect(contextOf(run('hi', { env: ON }))).toBe(LINE);
    expect(contextOf(run('hi', { at: laterBy(30), env: ON }))).toBe(LINE.replace('23:45:10', '23:45:40'));
  });

  it('keeps no state for a session id that is not a plain name', () => {
    run('hi', { session: '../escape', env: ON });
    expect(existsSync(join(cwd, '.omc', 'state', 'time-envelope'))).toBe(false);
    const context = contextOf(run('hi', { session: '../escape', at: laterBy(30), env: ON }));
    expect(context).toBe(LINE.replace('23:45:10', '23:45:40'));
  });
});

describe('formatTimeEnvelope', () => {
  const now = Date.parse(START);

  it.each([
    [59_000, '+59s'],
    [60_000, '+1m'],
    [59 * 60_000 + 59_000, '+59m'],
    [3600_000, '+1h'],
    [47 * 3600_000, '+47h'],
    [48 * 3600_000, '+2d'],
  ])('shows %i ms since the previous prompt as %s', async (elapsed, suffix) => {
    const { formatTimeEnvelope } = await import(libModule);
    expect(formatTimeEnvelope({ now, timeZone: 'Europe/Berlin', previousMs: now - elapsed })).toBe(`${LINE} ${suffix}`);
  });

  it('has no suffix without a previous prompt or with a previous prompt in the future', async () => {
    const { formatTimeEnvelope } = await import(libModule);
    expect(formatTimeEnvelope({ now, timeZone: 'Europe/Berlin' })).toBe(LINE);
    expect(formatTimeEnvelope({ now, timeZone: 'Europe/Berlin', previousMs: now + 1000 })).toBe(LINE);
  });

  it('uses the host zone for a missing or unknown zone name without throwing', async () => {
    const { formatTimeEnvelope } = await import(libModule);
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(formatTimeEnvelope({ now, timeZone: 'Mars/Base' }).endsWith(`(${host})`)).toBe(true);
    expect(formatTimeEnvelope({ now })).toBe(formatTimeEnvelope({ now, timeZone: undefined }));
  });
});
