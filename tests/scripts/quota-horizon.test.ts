// Behaviour of scripts/lib/quota-horizon.mjs: the quota posture from the HUD statusline cache or the usage cache, the bounded
// packet, the once-per-basis note and the switch OMC_QUOTA_HORIZON (default off). Nothing here reads the network.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildHorizon,
  currentHorizon,
  quotaHorizonEnabled,
  quotaHorizonNote,
  readUsageSnapshot,
} from '../../scripts/lib/quota-horizon.mjs';

const MINUTE = 60_000;
const PACKET_MAX_BYTES = 700;

let root: string;
let omcRoot: string;
let configDir: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'quota-horizon-'));
  omcRoot = join(root, '.omc');
  configDir = join(root, 'claude');
  mkdirSync(omcRoot, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

function writeHudCache(sessionId: string, fiveHour: number, sevenDay: number, resetsAtSeconds: number): string {
  const dir = join(omcRoot, 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'hud-stdin-cache.json');
  writeFileSync(file, JSON.stringify({
    session_id: sessionId,
    rate_limits: { five_hour: { used_percentage: fiveHour, resets_at: resetsAtSeconds }, seven_day: { used_percentage: sevenDay } },
  }));
  return file;
}

function writeUsageCache(fiveHour: number, weekly: number, resetsAt: string, timestamp: number): void {
  const dir = join(configDir, 'plugins', 'oh-my-claudecode');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.usage-cache-anthropic.json'), JSON.stringify({
    timestamp,
    data: { fiveHourPercent: fiveHour, weeklyPercent: weekly, fiveHourResetsAt: resetsAt },
  }));
}

function writeGoals(goals: Array<{ id: string; title: string; status: string }>): void {
  mkdirSync(join(omcRoot, 'ultragoal'), { recursive: true });
  writeFileSync(join(omcRoot, 'ultragoal', 'goals.json'), JSON.stringify({ version: 1, goals }));
}

function snapshot(fiveHourPct: number, weekPct: number | null = 0) {
  return { fiveHourPct, weekPct, resetsAtMs: Date.now() + 42 * MINUTE, source: 'hud' as const };
}

describe('quota horizon switch', () => {
  it('is on only for OMC_QUOTA_HORIZON=1', () => {
    expect(quotaHorizonEnabled({ OMC_QUOTA_HORIZON: '1' })).toBe(true);
    expect(quotaHorizonEnabled({ OMC_QUOTA_HORIZON: ' 1 ' })).toBe(true);
    expect(quotaHorizonEnabled({ OMC_QUOTA_HORIZON: '0' })).toBe(false);
    expect(quotaHorizonEnabled({ OMC_QUOTA_HORIZON: 'yes' })).toBe(false);
    expect(quotaHorizonEnabled({})).toBe(false);
  });

  it('writes nothing and returns no note without the switch', () => {
    writeHudCache('s1', 95, 30, Math.floor(Date.now() / 1000) + 600);
    const note = quotaHorizonNote({ omcRoot, sessionId: 's1', env: {} });
    expect(note).toBeNull();
    expect(existsSync(join(omcRoot, 'state', 'quota-horizon.json'))).toBe(false);
  });
});

describe('quota posture', () => {
  const postureOf = (fiveHour: number, week: number | null) =>
    buildHorizon({ snapshot: snapshot(fiveHour, week), goals: [] }).posture;

  it('is ample below 70% of the 5 hour window and 85% of the week', () => {
    expect(postureOf(69, 84)).toBe('ample');
    expect(postureOf(0, null)).toBe('ample');
  });

  it('is tight from 70% of the 5 hour window or 85% of the week', () => {
    expect(postureOf(70, 0)).toBe('tight');
    expect(postureOf(10, 85)).toBe('tight');
  });

  it('is critical from 90% of either window', () => {
    expect(postureOf(90, 0)).toBe('critical');
    expect(postureOf(10, 90)).toBe('critical');
  });

  it('keeps the basis while the percentage moves inside one posture, and changes it across postures', () => {
    const goals = [{ id: 'g1', title: 'One', status: 'in_progress' }];
    const at71 = buildHorizon({ snapshot: snapshot(71), goals }).basis;
    const at79 = buildHorizon({ snapshot: snapshot(79), goals }).basis;
    const at95 = buildHorizon({ snapshot: snapshot(95), goals }).basis;
    expect(at71).toMatch(/^[0-9a-f]{12}$/);
    expect(at79).toBe(at71);
    expect(at95).not.toBe(at71);
  });

  it('changes the basis when a goal changes status', () => {
    const before = buildHorizon({ snapshot: snapshot(78), goals: [{ id: 'g1', title: 'One', status: 'pending' }] }).basis;
    const after = buildHorizon({ snapshot: snapshot(78), goals: [{ id: 'g1', title: 'One', status: 'in_progress' }] }).basis;
    expect(after).not.toBe(before);
  });
});

describe('quota horizon packet', () => {
  it('names the core goal, the 5 hour figure and the reset time, and says it is a recommendation', () => {
    const horizon = buildHorizon({
      snapshot: snapshot(78, 30),
      goals: [
        { id: 'g1', title: 'Done', status: 'complete' },
        { id: 'g2', title: 'Write the importer', status: 'in_progress' },
        { id: 'g3', title: 'Document it', status: 'pending' },
      ],
    });
    expect(horizon.text).toMatch(/^\[QUOTA HORIZON\] Recommendation only/);
    expect(horizon.text).toContain('5h 78% (resets in 42 min)');
    expect(horizon.text).toContain('week 30%');
    expect(horizon.text).toContain('Core goal: g2 Write the importer');
    expect(horizon.text).toContain('Next: g3');
    expect(horizon.text).toContain(`basis: ${horizon.basis}`);
    expect(Buffer.byteLength(horizon.text, 'utf8')).toBeLessThanOrEqual(PACKET_MAX_BYTES);
  });

  it('lists at most five next goals and at most three attention goals', () => {
    const pending = Array.from({ length: 7 }, (_, i) => ({ id: `p${i + 1}`, title: 'next', status: 'pending' }));
    const attention = Array.from({ length: 4 }, (_, i) => ({ id: `f${i + 1}`, title: 'failed', status: 'failed' }));
    const { text } = buildHorizon({ snapshot: snapshot(90), goals: [...pending, ...attention] });
    expect(text).toContain('p5');
    expect(text).not.toContain('p6');
    expect(text).toContain('f3');
    expect(text).not.toContain('f4');
  });

  it('stays within the byte budget for long goal titles and ids', () => {
    const long = (i: number) => ({ id: `G${String(i).padStart(3, '0')}-${'x'.repeat(90)}`, title: 'y'.repeat(300), status: i === 1 ? 'in_progress' : 'pending' });
    const { text } = buildHorizon({ snapshot: snapshot(95, 95), goals: Array.from({ length: 9 }, (_, i) => long(i + 1)) });
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(PACKET_MAX_BYTES);
    expect(text).toContain('Core goal: G001-');
  });
});

describe('quota snapshot sources', () => {
  it('reads the session HUD statusline cache first, with resets_at in seconds', () => {
    writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('hud');
    expect(snap?.fiveHourPct).toBe(78);
    expect(snap?.weekPct).toBe(30);
    expect(snap?.resetsAtMs).toBeGreaterThan(Date.now() + 41 * MINUTE);
  });

  it('falls back to the newest usage cache when the HUD cache is missing', () => {
    writeUsageCache(78, 30, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('usage');
    expect(snap?.fiveHourPct).toBe(78);
  });

  it('prefers a fresh HUD cache over a fresh usage cache that holds different values', () => {
    writeHudCache('s1', 95, 30, Math.floor(Date.now() / 1000) + 600);
    writeUsageCache(10, 12, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('hud');
    expect(snap?.fiveHourPct).toBe(95);
    expect(snap?.weekPct).toBe(30);
  });

  it('takes the usage cache, and only it, when the HUD cache is older than 15 minutes', () => {
    const file = writeHudCache('s1', 95, 99, Math.floor(Date.now() / 1000) + 600);
    const old = new Date(Date.now() - 16 * MINUTE);
    utimesSync(file, old, old);
    writeUsageCache(78, 30, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('usage');
    expect(snap?.fiveHourPct).toBe(78);
    expect(snap?.weekPct).toBe(30);
  });

  it('keeps a HUD reading that has only the week percentage when no usage cache is fresh', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 96 } } }));
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('hud');
    expect(snap?.weekPct).toBe(96);
    expect(snap?.fiveHourPct).toBeNull();
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env: { OMC_QUOTA_HORIZON: '1' } })?.text).toContain('Quota: critical | week 96%');
  });

  it('takes the five-hour figure of a fresh usage cache over a HUD reading that has only the week percentage, and keeps the higher week', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 40 } } }));
    writeUsageCache(95, 12, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('hud');
    expect(snap?.fiveHourPct).toBe(95);
    expect(snap?.weekPct).toBe(40);
    expect(currentHorizon({ omcRoot, sessionId: 's1' })?.posture).toBe('critical');
  });

  it('keeps a critical week from a HUD reading that has only the week percentage beside a calm fresh usage cache', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 96 } } }));
    writeUsageCache(10, 12, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.fiveHourPct).toBe(10);
    expect(snap?.weekPct).toBe(96);
    expect(currentHorizon({ omcRoot, sessionId: 's1' })?.posture).toBe('critical');
  });

  it('keeps the week of a fresher HUD reading when an older usage cache holds a lower week', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { seven_day: { used_percentage: 95 } } }));
    writeUsageCache(10, 60, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now() - 14 * MINUTE);
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.fiveHourPct).toBe(10);
    expect(snap?.weekPct).toBe(95);
    expect(currentHorizon({ omcRoot, sessionId: 's1' })?.posture).toBe('critical');
  });

  it('keeps a usage cache that has only the weekly percentage as a critical packet', () => {
    const dir = join(configDir, 'plugins', 'oh-my-claudecode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.usage-cache-anthropic.json'), JSON.stringify({ timestamp: Date.now(), data: { weeklyPercent: 96 } }));
    const horizon = currentHorizon({ omcRoot, sessionId: 's1' });
    expect(horizon?.posture).toBe('critical');
    expect(horizon?.text).not.toContain('5h');
  });

  it('returns no snapshot when neither percentage is a number', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: '95' }, seven_day: { used_percentage: null } } }));
    expect(readUsageSnapshot({ omcRoot, sessionId: 's1' })).toBeNull();
  });

  it('falls through an empty HUD reading to a fresh usage cache', () => {
    const dir = join(omcRoot, 'state', 'sessions', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { five_hour: {}, seven_day: {} } }));
    writeUsageCache(78, 30, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now());
    const snap = readUsageSnapshot({ omcRoot, sessionId: 's1' });
    expect(snap?.source).toBe('usage');
    expect(snap?.fiveHourPct).toBe(78);
  });

  it('reads a rate-limited cache by its last success, not by its new timestamp', () => {
    const dir = join(configDir, 'plugins', 'oh-my-claudecode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.usage-cache-anthropic.json'), JSON.stringify({
      timestamp: Date.now(),
      lastSuccessAt: Date.now() - 16 * MINUTE,
      data: { fiveHourPercent: 96, weeklyPercent: 30, fiveHourResetsAt: new Date(Date.now() + 42 * MINUTE).toISOString() },
    }));
    expect(readUsageSnapshot({ omcRoot, sessionId: 's1' })).toBeNull();
  });

  it('returns no snapshot when both sources are older than 15 minutes', () => {
    const file = writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 600);
    const old = new Date(Date.now() - 16 * MINUTE);
    utimesSync(file, old, old);
    writeUsageCache(78, 30, new Date(Date.now() + 42 * MINUTE).toISOString(), Date.now() - 16 * MINUTE);
    expect(readUsageSnapshot({ omcRoot, sessionId: 's1' })).toBeNull();
    expect(currentHorizon({ omcRoot, sessionId: 's1' })).toBeNull();
  });
});

describe('quota horizon note', () => {
  const env = { OMC_QUOTA_HORIZON: '1' };

  it('returns the packet once per basis and records the sent basis', () => {
    writeGoals([{ id: 'g2', title: 'Write the importer', status: 'in_progress' }]);
    writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    const first = quotaHorizonNote({ omcRoot, sessionId: 's1', env });
    expect(first?.text).toContain('[QUOTA HORIZON]');
    first?.commit();
    const state = JSON.parse(readFileSync(join(omcRoot, 'state', 'sessions', 's1', 'quota-horizon.json'), 'utf-8')) as { basis: string };
    expect(state.basis).toBe(currentHorizon({ omcRoot, sessionId: 's1' })?.basis);
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })).toBeNull();
  });

  it('sends the packet again when the posture changes', () => {
    writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    const tight = quotaHorizonNote({ omcRoot, sessionId: 's1', env });
    expect(tight?.text).toContain('tight');
    tight?.commit();
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })).toBeNull();
    writeHudCache('s1', 95, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })?.text).toContain('critical');
  });

  it('sends the packet again after an ample stretch, even when the basis is the one sent before', () => {
    writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    quotaHorizonNote({ omcRoot, sessionId: 's1', env })?.commit();
    writeHudCache('s1', 10, 10, Math.floor(Date.now() / 1000) + 42 * 60);
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })).toBeNull();
    expect(existsSync(join(omcRoot, 'state', 'sessions', 's1', 'quota-horizon.json'))).toBe(false);
    writeHudCache('s1', 78, 30, Math.floor(Date.now() / 1000) + 42 * 60);
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })?.text).toContain('tight');
  });

  it('stays silent while the quota is ample', () => {
    writeHudCache('s1', 10, 10, Math.floor(Date.now() / 1000) + 42 * 60);
    expect(quotaHorizonNote({ omcRoot, sessionId: 's1', env })).toBeNull();
    expect(existsSync(join(omcRoot, 'state', 'sessions', 's1', 'quota-horizon.json'))).toBe(false);
  });
});
