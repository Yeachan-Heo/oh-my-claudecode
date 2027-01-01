// Usage ledger (scripts/lib/usage-ledger.mjs): incremental transcript scan, goal attribution, pricing.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { costOf, loadPricing, priceOf, pricesFor, readUsageRows, scanSessionUsage, scanTranscript, sessionKey, sumRows, usageSummary } from '../../scripts/lib/usage-ledger.mjs';
import { ANTHROPIC_PRICING } from '../../scripts/lib/pricing-anthropic.mjs';

const dirs = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempRoot() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-usage-ledger-')));
  dirs.push(dir);
  return dir;
}

function assistant(id, ts, usage, model = 'm-x') {
  return JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model, usage } });
}

describe('usage ledger scan', () => {
  it('keeps the last snapshot of a message across two scans and counts each message once', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 10 })}\n`);
    const key = sessionKey('s1', transcript);
    scanTranscript({ stateRoot: root, key, transcriptPath: transcript });
    appendFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 50 })}\n`);
    appendFileSync(transcript, `${assistant('m2', '2026-12-18T10:01:00Z', { output_tokens: 7 })}\n`);
    appendFileSync(transcript, `${assistant('m3', '2026-12-18T10:02:00Z', { output_tokens: 3 })}\n`);
    scanTranscript({ stateRoot: root, key, transcriptPath: transcript });
    const sum = sumRows(readUsageRows(root));
    expect(sum.output).toBe(50 + 7 + 3);
    expect(sum.messages).toBe(3);
  });

  it('reads only the bytes after the saved offset on the next scan', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { input_tokens: 5 })}\n`);
    const first = scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const second = scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    expect(first.appended).toBe(1);
    expect(second.appended).toBe(0);
    expect(readUsageRows(root, { key: 'k' })).toHaveLength(1);
  });

  it('starts again from zero when the saved inode no longer matches the transcript', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { input_tokens: 5 })}\n`);
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const cursorPath = join(root, 'usage', 'k.cursor.json');
    const cursors = JSON.parse(readFileSync(cursorPath, 'utf8'));
    cursors.main.inode = -1;
    writeFileSync(cursorPath, JSON.stringify(cursors));
    const again = scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    expect(again.appended).toBe(1);
  });

  it('returns null for a missing transcript and stores no content', () => {
    const root = tempRoot();
    expect(scanTranscript({ stateRoot: root, key: 'k', transcriptPath: join(root, 'missing.jsonl') })).toBeNull();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'secret prompt' } })}\n${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 1 })}\n`);
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    expect(readFileSync(join(root, 'usage', 'k.jsonl'), 'utf8')).not.toContain('secret prompt');
  });

  it('closes a torn last ledger line before appending, so the next scan keeps every new message', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 10 })}\n`);
    const key = sessionKey('s2', transcript);
    scanTranscript({ stateRoot: root, key, transcriptPath: transcript });
    // An interrupted append: the ledger row is cut before its newline.
    appendFileSync(join(root, 'usage', `${key}.jsonl`), '{"ts":"2026-12-18T10:00');
    appendFileSync(transcript, `${assistant('m2', '2026-12-18T10:01:00Z', { output_tokens: 7 })}\n`);
    appendFileSync(transcript, `${assistant('m3', '2026-12-18T10:02:00Z', { output_tokens: 3 })}\n`);
    scanTranscript({ stateRoot: root, key, transcriptPath: transcript });
    const sum = sumRows(readUsageRows(root, { key }));
    expect(sum.output).toBe(10 + 7 + 3);
    expect(sum.messages).toBe(3);
  });

  it('returns null without throwing when the ledger cannot be written, and does not save a cursor', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 10 })}\n`);
    const key = sessionKey('s3', transcript);
    // A directory where the ledger file belongs: the append fails whatever the permissions.
    mkdirSync(join(root, 'usage', `${key}.jsonl`), { recursive: true });
    expect(scanTranscript({ stateRoot: root, key, transcriptPath: transcript })).toBeNull();
    expect(existsSync(join(root, 'usage', `${key}.cursor.json`))).toBe(false);
    rmSync(join(root, 'usage', `${key}.jsonl`), { recursive: true });
    expect(scanTranscript({ stateRoot: root, key, transcriptPath: transcript }).appended).toBe(1);
    expect(sumRows(readUsageRows(root, { key })).messages).toBe(1);
  });

  it('returns null when the cursor cannot be saved, and the repeated rows drop out by message id', () => {
    const root = tempRoot();
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { output_tokens: 10 })}\n`);
    const key = sessionKey('s4', transcript);
    // A directory where the cursor file belongs: the rows are appended, then the cursor rename fails.
    mkdirSync(join(root, 'usage', `${key}.cursor.json`), { recursive: true });
    expect(scanTranscript({ stateRoot: root, key, transcriptPath: transcript })).toBeNull();
    rmSync(join(root, 'usage', `${key}.cursor.json`), { recursive: true });
    expect(scanTranscript({ stateRoot: root, key, transcriptPath: transcript }).appended).toBe(1);
    expect(sumRows(readUsageRows(root, { key })).messages).toBe(1);
  });
});

describe('usage ledger goal attribution', () => {
  it('attributes each message to the goal whose window holds its timestamp', () => {
    const root = tempRoot();
    mkdirSync(join(root, 'ultragoal'), { recursive: true });
    writeFileSync(join(root, 'ultragoal', 'ledger.jsonl'), [
      { ts: '2026-12-18T10:00:00Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-18T10:10:00Z', event: 'goal_completed', goalId: 'G001' },
      { ts: '2026-12-18T10:10:00Z', event: 'goal_started', goalId: 'G002' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, [
      assistant('a', '2026-12-18T10:05:00Z', { input_tokens: 1000, output_tokens: 200 }),
      assistant('b', '2026-12-18T10:12:00Z', { input_tokens: 500, output_tokens: 100 }),
    ].join('\n') + '\n');
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const summary = usageSummary({ stateRoot: root, nowMs: Date.parse('2026-12-18T10:20:00Z') });
    expect(summary.goals.G001.input).toBe(1000);
    expect(summary.goals.G002.input).toBe(500);
    expect(summary.goals.G001.durationMs).toBe(600000);
    expect(summary.total.input).toBe(1500);
    expect(JSON.stringify(summary)).not.toContain('secret');
  });
});

describe('usage ledger subagents', () => {
  it('counts the subagent transcripts next to the main one, each with its own cursor', () => {
    const root = tempRoot();
    const transcript = join(root, 'sess.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { input_tokens: 5 })}\n`);
    const subagents = join(root, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-a1.jsonl'), `${assistant('s1', '2026-12-18T10:01:00Z', { input_tokens: 40 })}\n`);
    writeFileSync(join(subagents, 'agent-a2.jsonl'), `${assistant('s2', '2026-12-18T10:02:00Z', { output_tokens: 7 })}\n`);
    const key = sessionKey('sess', transcript);
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    const rows = readUsageRows(root, { key });
    expect(sumRows(rows)).toMatchObject({ input: 45, output: 7, messages: 3 });
    expect(rows.map((row) => row.agent).sort()).toEqual(['agent-a1', 'agent-a2', 'main']);
  });

  it('writes nothing on a second scan when no transcript changed, with dozens of subagents', () => {
    const root = tempRoot();
    const transcript = join(root, 'sess.jsonl');
    writeFileSync(transcript, `${assistant('m1', '2026-12-18T10:00:00Z', { input_tokens: 5 })}\n`);
    const subagents = join(root, 'sess', 'subagents');
    mkdirSync(subagents, { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(subagents, `agent-${i}.jsonl`), `${assistant(`s${i}`, '2026-12-18T10:01:00Z', { input_tokens: 1 })}\n`);
    }
    const key = sessionKey('sess', transcript);
    scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript });
    const ledger = join(root, 'usage', `${key}.jsonl`);
    const cursor = join(root, 'usage', `${key}.cursor.json`);
    const before = { ledger: statSync(ledger), cursor: statSync(cursor) };
    scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript });
    const after = { ledger: statSync(ledger), cursor: statSync(cursor) };
    // A cursor save renames a new file over the old one, which changes its inode and mtime; a row append changes the size.
    expect(after.cursor.ino).toBe(before.cursor.ino);
    expect(after.cursor.mtimeMs).toBe(before.cursor.mtimeMs);
    expect(after.ledger.size).toBe(before.ledger.size);
    expect(sumRows(readUsageRows(root, { key })).messages).toBe(41);
  });

  it('returns null and reads no subagent when the main transcript is missing', () => {
    const root = tempRoot();
    expect(scanSessionUsage({ stateRoot: root, key: 'k', transcriptPath: join(root, 'missing.jsonl') })).toBeNull();
  });
});

describe('usage ledger goal reviews', () => {
  it('closes the goal window on goal_review_blocked so the next goal gets its own usage', () => {
    const root = tempRoot();
    mkdirSync(join(root, 'ultragoal'), { recursive: true });
    writeFileSync(join(root, 'ultragoal', 'ledger.jsonl'), [
      { ts: '2026-12-18T10:00:00Z', event: 'goal_started', goalId: 'G001' },
      { ts: '2026-12-18T10:10:00Z', event: 'goal_review_blocked', goalId: 'G001' },
      { ts: '2026-12-18T10:10:00Z', event: 'goal_started', goalId: 'G002' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, [
      assistant('m1', '2026-12-18T10:05:00Z', { input_tokens: 100 }),
      assistant('m2', '2026-12-18T10:20:00Z', { input_tokens: 200 }),
    ].join('\n') + '\n');
    scanSessionUsage({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const summary = usageSummary({ stateRoot: root, nowMs: Date.parse('2026-12-18T10:30:00Z') });
    expect(summary.goals.G001.input).toBe(100);
    expect(summary.goals.G002.input).toBe(200);
  });
});

describe('usage ledger cost', () => {
  it('prices a row per million tokens and marks a model without a price as partial', () => {
    const root = tempRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3, output: 15 } }));
    const prices = loadPricing(pricing);
    const row = { model: 'm-x', input: 1_000_000, output: 100_000, cacheCreation: 0, cacheRead: 0 };
    expect(costOf(row, prices)).toBeCloseTo(4.5, 10);
    expect(costOf({ ...row, model: 'm-unknown' }, prices)).toBeNull();

    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('a', '2026-12-18T10:05:00Z', { input_tokens: 1_000_000, output_tokens: 100_000 }, 'm-x')}\n${assistant('b', '2026-12-18T10:06:00Z', { input_tokens: 1 }, 'm-unknown')}\n`);
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const summary = usageSummary({ stateRoot: root, prices, nowMs: Date.parse('2026-12-18T11:00:00Z') });
    expect(summary.total.costPartial).toBe(true);
    expect(summary.total.costUsd).toBeCloseTo(4.5, 10);
  });

  it('keeps the cost null when the only rows of a target carry no tokens', () => {
    const root = tempRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3, output: 15 } }));
    const prices = loadPricing(pricing);
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('s', '2026-12-18T10:05:00Z', {}, '<synthetic>')}\n`);
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const summary = usageSummary({ stateRoot: root, prices, nowMs: Date.parse('2026-12-18T11:00:00Z') });
    expect(summary.total.messages).toBe(1);
    expect(summary.total.costUsd).toBeNull();
    expect(summary.total.costPartial).toBe(false);
  });

  it('keeps the cost null, and marks it partial, when a zero-token row sits beside an unpriced row', () => {
    const root = tempRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: 3, output: 15 } }));
    const prices = loadPricing(pricing);
    const transcript = join(root, 't.jsonl');
    writeFileSync(transcript, `${assistant('s', '2026-12-18T10:05:00Z', {}, '<synthetic>')}\n${assistant('u', '2026-12-18T10:06:00Z', { input_tokens: 1 }, 'm-unknown')}\n`);
    scanTranscript({ stateRoot: root, key: 'k', transcriptPath: transcript });
    const summary = usageSummary({ stateRoot: root, prices, nowMs: Date.parse('2026-12-18T11:00:00Z') });
    expect(summary.total.costUsd).toBeNull();
    expect(summary.total.costPartial).toBe(true);
  });

  it('rejects a pricing file that is not an object of non-negative numbers', () => {
    const root = tempRoot();
    const pricing = join(root, 'bad.json');
    writeFileSync(pricing, JSON.stringify({ 'm-x': { input: -1 } }));
    expect(() => loadPricing(pricing)).toThrow(/non-negative/);
  });
});

describe('bundled Anthropic price table', () => {
  const usage = (model, usageFields) => ({ model, input: 0, output: 0, cacheCreation: 0, cacheRead: 0, ...usageFields });

  it('is dated and names its source', () => {
    expect(ANTHROPIC_PRICING.readOn).toBe('2026-12-26');
    expect(ANTHROPIC_PRICING.source).toBe('https://platform.claude.com/docs/en/about-claude/pricing');
  });

  it('prices a dated snapshot id by its alias', () => {
    expect(priceOf('claude-opus-4-8-20260528', ANTHROPIC_PRICING.models)).toEqual(ANTHROPIC_PRICING.models['claude-opus-4-8']);
    expect(priceOf('claude-opus-4-8', ANTHROPIC_PRICING.models)).not.toBeNull();
  });

  it('returns no price for an unknown model or a prototype key', () => {
    expect(priceOf('m-unknown', ANTHROPIC_PRICING.models)).toBeNull();
    expect(priceOf('constructor', ANTHROPIC_PRICING.models)).toBeNull();
    expect(priceOf('claude-opus-4-8', null)).toBeNull();
  });

  it('prices every bucket of a row per million tokens', () => {
    const row = usage('claude-sonnet-4-6', { input: 1_000_000, output: 1_000_000, cacheCreation: 1_000_000, cacheRead: 1_000_000 });
    // 3 + 15 + 6 (1-hour cache write) + 0.3
    expect(costOf(row, ANTHROPIC_PRICING.models)).toBeCloseTo(24.3, 10);
  });

  it('uses the prompt-length price of Haiku 5.5 above 100,000 prompt tokens', () => {
    const short = usage('claude-haiku-5-5', { input: 100_000 });
    const long = usage('claude-haiku-5-5', { input: 60_000, cacheRead: 50_000 });
    expect(costOf(short, ANTHROPIC_PRICING.models)).toBeCloseTo(0.01, 10);
    // 110,000 prompt tokens: 60,000 input at 0.50 and 50,000 cache reads at 0.05 per million
    expect(costOf(long, ANTHROPIC_PRICING.models)).toBeCloseTo(0.0325, 10);
  });

  it('returns null when a model has no price, so the caller can say so', () => {
    expect(costOf(usage('m-unknown', { input: 1 }), ANTHROPIC_PRICING.models)).toBeNull();
  });

  it('adds the OMC_PRICING_FILE models to the bundled table: a model the file does not name keeps its bundled price', () => {
    const root = tempRoot();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'claude-sonnet-4-6': { input: 1 }, 'codex-x': { input: 2 } }));
    expect(pricesFor(undefined)).toBe(ANTHROPIC_PRICING.models);
    const prices = pricesFor(pricing);
    expect(costOf(usage('claude-sonnet-4-6', { input: 1_000_000 }), prices)).toBeCloseTo(1, 10);
    expect(costOf(usage('codex-x', { input: 1_000_000 }), prices)).toBeCloseTo(2, 10);
    const opus = usage('claude-opus-4-8', { input: 1_000_000, output: 1_000 });
    expect(costOf(opus, prices)).toBeCloseTo(costOf(opus, ANTHROPIC_PRICING.models), 10);
  });

  it('throws on a malformed OMC_PRICING_FILE instead of falling back to the bundled table', () => {
    const root = tempRoot();
    const pricing = join(root, 'bad.json');
    writeFileSync(pricing, '[]');
    expect(() => pricesFor(pricing)).toThrow(/pricing file must be a JSON object/);
  });
});
