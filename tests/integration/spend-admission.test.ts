import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  admit,
  formatSpendReason,
  measureSpend,
  spendPolicy,
  invalidCeilingsOf,
  subagentLaunchStop,
  subagentTranscriptPath,
} from '../../scripts/lib/spend-admission.mjs';
import { scanSessionUsage } from '../../scripts/lib/usage-ledger.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(homedir(), 'omc-spend-admission-'));
  dirs.push(dir);
  return dir;
}

/** A state root (the .omc directory) with a usage ledger file for one session. */
function ledger(rows: string[]): string {
  const root = join(tempDir(), '.omc');
  mkdirSync(join(root, 'usage'), { recursive: true });
  writeFileSync(join(root, 'usage', 'sess-1.jsonl'), rows.map((line) => `${line}\n`).join(''));
  return root;
}

function usageRow(id: string, agoMs: number, tokens: number, model = 'm-x', agent = 'main'): string {
  return JSON.stringify({
    ts: new Date(NOW - agoMs).toISOString(),
    id,
    agent,
    model,
    input: tokens,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
  });
}

describe('spendPolicy', () => {
  it('is off without a ceiling', () => {
    expect(spendPolicy({})).toBeNull();
    expect(spendPolicy({ OMC_SPEND_CEILING_TOKENS: 'abc' })).toBeNull();
  });

  it('reads the defaults: 24h window, soft mode, no bound', () => {
    expect(spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' })).toEqual({
      unit: 'tokens',
      ceiling: 1000000,
      window: '24h',
      windowMs: 24 * HOUR,
      mode: 'soft',
      bound: null,
      margin: 32000,
    });
  });

  it('reads the window, mode, bound and margin', () => {
    expect(spendPolicy({
      OMC_SPEND_CEILING_USD: '5',
      OMC_SPEND_WINDOW: '7d',
      OMC_SPEND_MODE: 'hard',
      OMC_SPEND_LAUNCH_BOUND_TOKENS: '150000',
      OMC_SPEND_RESPONSE_MARGIN_TOKENS: '1000',
    })).toMatchObject({ unit: 'usd', ceiling: 5, window: '7d', windowMs: 7 * 24 * HOUR, mode: 'hard', bound: 150000, margin: 1000 });
  });
});

describe('admit', () => {
  const soft = { ceiling: 1000000, unit: 'tokens', window: '24h', mode: 'soft' };
  const hard = { ...soft, mode: 'hard' };

  it.each([
    ['900000 + 150000 at 1000000 is over the ceiling', { ...soft, observed: 900000, bound: 150000 }, 'deny', 'spend_ceiling_exceeded'],
    ['900000 + 50000 is admitted and reserves the bound', { ...soft, observed: 900000, bound: 50000 }, 'allow', null],
    ['the reservations count toward the ceiling', { ...soft, observed: 900000, reservations: [50000, 50000], bound: 50000 }, 'deny', 'spend_ceiling_exceeded'],
    ['a measurement error blocks the launch', { ...soft, observed: { error: 'spend_measurement_unreadable' }, bound: 50000 }, 'deny', 'spend_measurement_unreadable'],
    ['a price error blocks the launch', { ...soft, unit: 'usd', observed: { error: 'spend_price_unknown' } }, 'deny', 'spend_price_unknown'],
    ['soft without a bound is admitted with a warning below the ceiling', { ...soft, observed: 990000, bound: null }, 'allow', 'spend_launch_bound_unavailable'],
    ['soft without a bound is refused at the ceiling', { ...soft, observed: 1000000, bound: null }, 'deny', 'spend_ceiling_exceeded'],
    ['hard without a bound is refused', { ...hard, observed: 0, bound: null }, 'deny', 'spend_launch_bound_unavailable'],
    ['hard reserves the bound plus the response margin', { ...hard, observed: 800000, bound: 150000, margin: 32000 }, 'allow', null],
    ['hard counts the margin toward the ceiling', { ...hard, observed: 850000, bound: 150000, margin: 32000 }, 'deny', 'spend_ceiling_exceeded'],
    ['usd without a bound is admitted below the ceiling', { ...soft, unit: 'usd', ceiling: 5, observed: 4.5, bound: null }, 'allow', 'spend_launch_bound_unavailable'],
    ['usd at the ceiling is refused', { ...soft, unit: 'usd', ceiling: 5, observed: 5, bound: null }, 'deny', 'spend_ceiling_exceeded'],
    ['usd in hard mode is refused by its own code, whatever the bound', { ...hard, unit: 'usd', ceiling: 5, observed: 0, bound: 1000 }, 'deny', 'spend_usd_hard_unsupported'],
    // Conservative by design: a running agent's spend is in `observed` and its full bound is still reserved.
    ['an alive reservation counts at its full bound on top of the spend measured for its agent', { ...soft, observed: 500000, reservations: [150000, 150000, 150000, 150000, 150000], bound: 150000 }, 'deny', 'spend_ceiling_exceeded'],
  ])('%s', (_name, input, decision, code) => {
    const result = admit(input);
    expect(result.decision).toBe(decision);
    expect(result.code).toBe(code);
  });

  it('reserves the bound in soft mode and the bound plus margin in hard mode', () => {
    expect(admit({ ...soft, observed: 0, bound: 50000 }).reserve).toBe(50000);
    expect(admit({ ...hard, observed: 0, bound: 50000, margin: 32000 }).reserve).toBe(82000);
  });

  it('keeps a denial reason under 300 bytes and starts it with the code', () => {
    const result = admit({ ...soft, observed: 900000, bound: 150000 });
    const reason = formatSpendReason(result);
    expect(reason.startsWith('[SPEND] spend_ceiling_exceeded')).toBe(true);
    expect(Buffer.byteLength(reason, 'utf8')).toBeLessThanOrEqual(300);
  });
});

describe('measureSpend', () => {
  it('counts the rows of the window only', () => {
    const root = ledger([usageRow('m1', 1 * HOUR, 900000), usageRow('m2', 25 * HOUR, 500000)]);
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW })).toEqual({ observed: 900000 });
    const week = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_WINDOW: '7d' });
    expect(measureSpend({ stateRoot: root, policy: week, nowMs: NOW })).toEqual({ observed: 1400000 });
  });

  it('skips a last line without its newline, which may still be being written', () => {
    const root = join(tempDir(), '.omc');
    mkdirSync(join(root, 'usage'), { recursive: true });
    writeFileSync(join(root, 'usage', 'sess-1.jsonl'), `${usageRow('m1', HOUR, 900000)}\n{"ts":"2026-12-18T11:`);
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW })).toEqual({ observed: 900000 });
  });

  it('skips a ledger line that is not JSON and counts the rest', () => {
    const root = ledger([usageRow('m1', HOUR, 100), 'not json']);
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW })).toEqual({ observed: 100 });
  });

  it('does not price a record without usage, so a synthetic error record does not block a USD ceiling', () => {
    const root = ledger([usageRow('m1', HOUR, 2000000, 'm-x'), usageRow('m2', HOUR, 0, '<synthetic>')]);
    const pricing = join(tempDir(), 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3 } }));
    const policy = spendPolicy({ OMC_SPEND_CEILING_USD: '5' });
    const priced = measureSpend({ stateRoot: root, policy, nowMs: NOW, env: { OMC_PRICING_FILE: pricing } });
    expect(priced.observed).toBeCloseTo(6, 6);
  });

  it('counts the subagent transcripts of the session at any depth, once', () => {
    const dir = tempDir();
    const session = join(dir, 'sess-1.jsonl');
    writeFileSync(session, '');
    const nested = join(dir, 'sess-1', 'subagents', 'workflows', 'w1');
    mkdirSync(nested, { recursive: true });
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(NOW - HOUR).toISOString(),
      message: { id: 'nested-msg', model: 'm-x', usage: { input_tokens: 700000, output_tokens: 0 } },
    });
    writeFileSync(join(nested, 'agent-a1.jsonl'), `${line}\n`);
    const root = join(dir, '.omc');
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    const args = { stateRoot: root, policy, nowMs: NOW, sessionId: 'sess-1', transcriptPath: session };
    expect(measureSpend(args)).toEqual({ observed: 700000 });
    expect(measureSpend(args)).toEqual({ observed: 700000 });
  });

  it('counts the subagents of a session that another session measures, including what they wrote since the first scan', () => {
    const dir = tempDir();
    const subagentLine = (id: string, tokens: number): string => JSON.stringify({
      type: 'assistant',
      timestamp: new Date(NOW - HOUR).toISOString(),
      message: { id, model: 'm-x', usage: { input_tokens: tokens, output_tokens: 0 } },
    });
    const sessionA = join(dir, 'sess-A.jsonl');
    writeFileSync(sessionA, '');
    mkdirSync(join(dir, 'sess-A', 'subagents'), { recursive: true });
    const agentFile = join(dir, 'sess-A', 'subagents', 'agent-x.jsonl');
    writeFileSync(agentFile, `${subagentLine('x-1', 100000)}\n`);
    const sessionB = join(dir, 'sess-B.jsonl');
    writeFileSync(sessionB, '');
    const root = join(dir, '.omc');
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW, sessionId: 'sess-A', transcriptPath: sessionA })).toEqual({ observed: 100000 });
    appendFileSync(agentFile, `${subagentLine('x-2', 50000)}\n`);
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW, sessionId: 'sess-B', transcriptPath: sessionB })).toEqual({ observed: 150000 });
  });

  it('reports only the ceiling variables that are set to a value that is not a positive number', () => {
    expect(invalidCeilingsOf({ OMC_SPEND_CEILING_TOKENS: '1e6', OMC_SPEND_CEILING_USD: '' })).toEqual(['OMC_SPEND_CEILING_TOKENS']);
    expect(invalidCeilingsOf({ OMC_SPEND_CEILING_TOKENS: '1000000' })).toEqual([]);
    expect(invalidCeilingsOf({})).toEqual([]);
  });

  it('is unreadable when the session transcript cannot be read', () => {
    const root = ledger([]);
    const policy = spendPolicy({ OMC_SPEND_CEILING_TOKENS: '1000000' });
    const missing = join(tempDir(), 'missing.jsonl');
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW, sessionId: 'sess-1', transcriptPath: missing })).toEqual({ error: 'spend_measurement_unreadable', name: missing });
  });

  it('prices usd from OMC_PRICING_FILE and reports an unpriced model as spend_price_unknown', () => {
    const root = ledger([usageRow('m1', HOUR, 2000000, 'm-x')]);
    const pricing = join(tempDir(), 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3 } }));
    const policy = spendPolicy({ OMC_SPEND_CEILING_USD: '5' });
    const priced = measureSpend({ stateRoot: root, policy, nowMs: NOW, env: { OMC_PRICING_FILE: pricing } });
    expect(priced.observed).toBeCloseTo(6, 6);
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW, env: {} })).toEqual({ error: 'spend_price_unknown', model: 'm-x' });
    const other = ledger([usageRow('m1', HOUR, 10, 'm-other')]);
    expect(measureSpend({ stateRoot: other, policy, nowMs: NOW, env: { OMC_PRICING_FILE: pricing } })).toEqual({ error: 'spend_price_unknown', model: 'm-other' });
  });

  it('prices usd from the bundled table when OMC_PRICING_FILE is not set', () => {
    const root = ledger([usageRow('m1', HOUR, 1000000, 'claude-sonnet-4-6')]);
    const policy = spendPolicy({ OMC_SPEND_CEILING_USD: '5' });
    const priced = measureSpend({ stateRoot: root, policy, nowMs: NOW, env: {} });
    expect(priced.observed).toBeCloseTo(3, 6);
  });

  it('adds the OMC_PRICING_FILE models to the bundled table for usd', () => {
    const root = ledger([usageRow('m1', HOUR, 2000000, 'm-x'), usageRow('m2', HOUR, 1000000, 'claude-sonnet-4-6')]);
    const pricing = join(tempDir(), 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3 } }));
    const policy = spendPolicy({ OMC_SPEND_CEILING_USD: '50' });
    const priced = measureSpend({ stateRoot: root, policy, nowMs: NOW, env: { OMC_PRICING_FILE: pricing } });
    expect(priced.observed).toBeCloseTo(6 + 3, 6);
  });

  it('refuses a damaged OMC_PRICING_FILE, also for a model the bundled table prices', () => {
    const root = ledger([usageRow('m1', HOUR, 1000000, 'claude-sonnet-4-6')]);
    const pricing = join(tempDir(), 'prices.json');
    writeFileSync(pricing, '[]');
    const policy = spendPolicy({ OMC_SPEND_CEILING_USD: '5' });
    expect(measureSpend({ stateRoot: root, policy, nowMs: NOW, env: { OMC_PRICING_FILE: pricing } })).toEqual({ error: 'spend_price_unknown' });
  });
});

describe('subagentLaunchStop', () => {
  function subagentFixture(agents: Record<string, number>): string {
    const dir = tempDir();
    const session = join(dir, 'sess-1.jsonl');
    writeFileSync(session, '');
    mkdirSync(join(dir, 'sess-1', 'subagents'), { recursive: true });
    for (const [agentId, tokens] of Object.entries(agents)) {
      const line = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(NOW - HOUR).toISOString(),
        message: { id: `${agentId}-msg`, model: 'm-x', usage: { input_tokens: tokens, output_tokens: 0 } },
      });
      writeFileSync(join(dir, 'sess-1', 'subagents', `agent-${agentId}.jsonl`), `${line}\n`);
    }
    return session;
  }

  it('derives the subagent transcript from the session transcript', () => {
    expect(subagentTranscriptPath('/x/s1.jsonl', 'a1')).toBe(join('/x', 's1', 'subagents', 'agent-a1.jsonl'));
  });

  it('stops the agent that reached its bound and leaves the others alone', () => {
    const session = subagentFixture({ a1: 1200, a2: 200 });
    const root = join(tempDir(), '.omc');
    const stop = subagentLaunchStop({ stateRoot: root, sessionId: 'sess-1', transcriptPath: session, agentId: 'a1', bound: 1000 });
    expect(stop?.code).toBe('spend_launch_bound_exceeded');
    expect(stop?.reason.startsWith('[SPEND] spend_launch_bound_exceeded')).toBe(true);
    expect(subagentLaunchStop({ stateRoot: root, sessionId: 'sess-1', transcriptPath: session, agentId: 'a2', bound: 1000 })).toBeNull();
  });

  it('keeps the bound after the session scan reads the subagent under the key it stored', () => {
    const session = subagentFixture({ a1: 1200 });
    const root = join(tempDir(), '.omc');
    const args = { stateRoot: root, sessionId: 'sess-1', transcriptPath: session, agentId: 'a1', bound: 1000 };
    expect(subagentLaunchStop(args)?.code).toBe('spend_launch_bound_exceeded');
    // The session-end scan reads the same subagent transcript under the cursor key it shares with subagentLaunchStop.
    expect(scanSessionUsage({ stateRoot: root, key: 'sess-1', transcriptPath: session })).not.toBeNull();
    expect(subagentLaunchStop(args)?.code).toBe('spend_launch_bound_exceeded');
  });

  it('treats a subagent transcript that has not been written yet as zero spend', () => {
    const session = subagentFixture({});
    const root = join(tempDir(), '.omc');
    expect(subagentLaunchStop({ stateRoot: root, sessionId: 'sess-1', transcriptPath: session, agentId: 'a9', bound: 1000 })).toBeNull();
  });

  it('is unavailable without a readable transcript path', () => {
    const root = join(tempDir(), '.omc');
    expect(subagentLaunchStop({ stateRoot: root, sessionId: 'sess-1', transcriptPath: undefined, agentId: 'a1', bound: 1000 })?.code).toBe('spend_launch_bound_unavailable');
    // A directory where the transcript should be is not a readable transcript.
    const broken = subagentFixture({});
    mkdirSync(join(broken.replace(/\.jsonl$/, ''), 'subagents', 'agent-a7.jsonl'), { recursive: true });
    expect(subagentLaunchStop({ stateRoot: root, sessionId: 'sess-1', transcriptPath: broken, agentId: 'a7', bound: 1000 })?.code).toBe('spend_launch_bound_unavailable');
  });
});
