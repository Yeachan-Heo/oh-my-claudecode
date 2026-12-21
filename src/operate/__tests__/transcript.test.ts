import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTranscriptSnapshot } from '../transcript.js';
import { ASSISTANT_TEXT_LINE, TOOL_RESULT_LINE, writeTranscript } from './helpers.js';

/** Bookkeeping entries Claude Code appends after the last message of a turn. */
const BOOKKEEPING_LINES = [
  JSON.stringify({ type: 'last-prompt', lastPrompt: 'Fix the parser', sessionId: 'sess-transcript' }),
  JSON.stringify({ type: 'api-request-route', route: 'primary' }),
  JSON.stringify({ type: 'cost-state', totalCostUsd: 0.12 }),
];

const TOOL_USE_LINE = JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }] },
});

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'operate-transcript-'));
  path = join(dir, 'session.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readTranscriptSnapshot', () => {
  it('reads a finished turn past the bookkeeping entries that follow it', () => {
    writeTranscript(path, [TOOL_RESULT_LINE, ASSISTANT_TEXT_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('assistant_text');
  });

  it('reads a tool result followed by bookkeeping as not finished', () => {
    writeTranscript(path, [ASSISTANT_TEXT_LINE, TOOL_RESULT_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('other');
  });

  it('reads an assistant entry that calls a tool as not finished, even with bookkeeping after it', () => {
    writeTranscript(path, [TOOL_USE_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('other');
  });

  it('reports no conversation entry for a transcript with bookkeeping entries only', () => {
    writeTranscript(path, BOOKKEEPING_LINES);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('none');
  });

  it('returns null for a transcript that does not exist', () => {
    expect(readTranscriptSnapshot(join(dir, 'missing.jsonl'))).toBeNull();
  });
});
