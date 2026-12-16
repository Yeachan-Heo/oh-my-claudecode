import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentResultEnabled,
  agentResultPath,
  MASK_CHUNK_CHARS,
  RESULT_TEXT_MAX,
  storeAgentResult,
} from '../../../../scripts/lib/agent-result-store.mjs';
import { recordHandbackReport, resolveSubagentReport } from '../report-source.js';

const SESSION = 'sess-agent-result';
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('agent result store (OMC_AGENT_RESULT=1)', () => {
  let base: string;
  let omcRoot: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'agent-result-store-'));
    omcRoot = join(base, '.omc');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const hookInput = (extra: Record<string, unknown> = {}) => ({
    session_id: SESSION,
    cwd: base,
    agent_id: 'ag-1',
    agent_type: 'oh-my-claudecode:verifier',
    last_assistant_message: 'x'.repeat(3000),
    ...extra,
  });
  const store = (data: Record<string, unknown>, result: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
    storeAgentResult(omcRoot, data, result, { resolveReport: resolveSubagentReport, ...options });
  const fileOf = (id = 'ag-1') => join(omcRoot, 'state', 'sessions', SESSION, 'agent-results', `${id}.json`);
  const recordOf = (id = 'ag-1') => JSON.parse(readFileSync(fileOf(id), 'utf8'));

  it('is switched on only by exactly 1', () => {
    expect(agentResultEnabled({ OMC_AGENT_RESULT: '1' })).toBe(true);
    for (const value of [undefined, '', '0', 'true', ' 1']) {
      expect(agentResultEnabled({ OMC_AGENT_RESULT: value }), String(value)).toBe(false);
    }
  });

  it('writes the text with its byte count, sha256 and the stop metadata, owner-only', () => {
    const path = store(hookInput({ agent_transcript_path: '/t/agent-ag-1.jsonl' }));

    expect(path).toBe(fileOf());
    const record = recordOf();
    expect(record).toMatchObject({
      agent_id: 'ag-1',
      agent_type: 'oh-my-claudecode:verifier',
      generation: 1,
      source: 'last_assistant_message',
      bytes: 3000,
      sha256: sha256('x'.repeat(3000)),
      text: 'x'.repeat(3000),
      truncated: false,
      transcript_path: '/t/agent-ag-1.jsonl',
    });
    expect(Number.isNaN(Date.parse(record.completed_at))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(fileOf()).mode & 0o777).toBe(0o600);
    }
  });

  it('gives a second stop of the same agent id generation 2', () => {
    store(hookInput());
    store(hookInput());
    expect(recordOf().generation).toBe(2);
  });

  it('writes nothing when the hook result blocks the stop', () => {
    expect(store(hookInput(), { decision: 'block', reason: 'more' })).toBeUndefined();
    expect(existsSync(fileOf())).toBe(false);
  });

  it.each(['../x', '', 'a/b', 'with space', 'a'.repeat(129)])('writes nothing for the agent id %j', (agentId) => {
    expect(store(hookInput({ agent_id: agentId }))).toBeUndefined();
    expect(existsSync(join(omcRoot, 'state'))).toBe(false);
  });

  it('keeps the handback report and names it as the handback source', () => {
    const handback = 'Full handback report body';
    recordHandbackReport(omcRoot, SESSION, 'ag-h', handback);
    store(hookInput({ agent_id: 'ag-h', last_assistant_message: 'Done.' }));
    expect(recordOf('ag-h')).toMatchObject({ text: handback, source: 'handback', bytes: Buffer.byteLength(handback, 'utf8') });
  });

  it('cuts a text past the hard limit and marks it truncated', () => {
    store(hookInput({ last_assistant_message: 'y'.repeat(RESULT_TEXT_MAX + 5000) }));
    const record = recordOf();
    expect(record.text).toBe('y'.repeat(RESULT_TEXT_MAX));
    expect(record).toMatchObject({ truncated: true, bytes: RESULT_TEXT_MAX, sha256: sha256('y'.repeat(RESULT_TEXT_MAX)) });
  });

  it('masks secrets before it writes the text', () => {
    const secret = `A`.repeat(36);
    store(hookInput({ last_assistant_message: `Report body with a token ghp_${secret} inside it, long enough to store.` }));
    const record = recordOf();
    expect(record.text).not.toContain(secret);
    expect(record.sha256).toBe(sha256(record.text));
    expect(record.bytes).toBe(Buffer.byteLength(record.text, 'utf8'));
  });

  it('masks in chunks that end at a newline when there is one in the window', () => {
    const seen: number[] = [];
    const text = `${'a'.repeat(MASK_CHUNK_CHARS - 10)}\n${'b'.repeat(MASK_CHUNK_CHARS)}`;
    store(hookInput({ last_assistant_message: text }), {}, {
      mask: (chunk: string) => {
        seen.push(chunk.length);
        return chunk;
      },
    });
    expect(seen[0]).toBe(MASK_CHUNK_CHARS - 9);
    expect(seen.every((n) => n <= MASK_CHUNK_CHARS)).toBe(true);
    expect(seen.reduce((a, b) => a + b, 0)).toBe(text.length);
    expect(recordOf().text).toBe(text);
    expect(recordOf().truncated).toBe(false);
  });

  it('under a slow mask keeps only the chunks it checked in time and marks the file truncated', () => {
    const slowMask = (chunk: string) => {
      const until = performance.now() + 40;
      while (performance.now() < until) { /* stand-in for a slow masking pass */ }
      return chunk;
    };
    const text = 'c'.repeat(120_000);
    store(hookInput({ last_assistant_message: text }), {}, { mask: slowMask, maskBudgetMs: 60 });
    const record = recordOf();
    expect(record.truncated).toBe(true);
    expect(record.text.length).toBeGreaterThan(0);
    expect(record.text.length).toBeLessThan(text.length);
    expect(record.text.length % MASK_CHUNK_CHARS).toBe(0);
    expect(record.text).toBe(text.slice(0, record.text.length));
    expect(record.sha256).toBe(sha256(record.text));
    expect(record.bytes).toBe(record.text.length);
  });

  it('paths only for a safe session and agent id', () => {
    expect(agentResultPath(omcRoot, SESSION, 'ag-1')).toBe(fileOf());
    expect(agentResultPath(omcRoot, SESSION, '../x')).toBeUndefined();
    expect(agentResultPath(omcRoot, '../s', 'ag-1')).toBeUndefined();
    expect(agentResultPath(omcRoot, undefined, 'ag-1')).toBeUndefined();
  });

  it('replaces a damaged file of the same id with a fresh, consistent one', () => {
    mkdirSync(join(omcRoot, 'state', 'sessions', SESSION, 'agent-results'), { recursive: true });
    writeFileSync(fileOf(), '{not json', 'utf8');
    store(hookInput());
    expect(recordOf()).toMatchObject({ bytes: 3000, generation: 2 });
  });
});
