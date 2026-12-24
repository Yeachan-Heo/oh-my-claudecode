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

/** The provider's own error text, written as an assistant row with the synthetic model. */
const API_ERROR_LINE = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  message: {
    role: 'assistant',
    model: '<synthetic>',
    content: [{ type: 'text', text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' }],
  },
});

const PROMPT_TOO_LONG_LINE = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Prompt is too long' }] },
});

/** The row the provider writes when the usage limit is reached: an error row with its own apiError. */
const USAGE_LIMIT_LINE = JSON.stringify({
  type: 'assistant',
  isApiErrorMessage: true,
  apiError: 'usage_limit_reached',
  message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your limit · resets 5pm" }] },
});

function toolCallLine(name: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${name}`, name, input: {} }] },
  });
}

const ASK_RESULT_LINE = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_AskUserQuestion', content: 'Parser A' }] },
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

  it('reads a provider error row as api_error, not as a finished turn', () => {
    writeTranscript(path, [ASSISTANT_TEXT_LINE, API_ERROR_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('api_error');
  });

  it('reads a provider row that says the prompt is too long as context_full', () => {
    writeTranscript(path, [ASSISTANT_TEXT_LINE, PROMPT_TOO_LONG_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('context_full');
  });

  it('reads a usage limit row as usage_limit, not as a provider error', () => {
    writeTranscript(path, [ASSISTANT_TEXT_LINE, USAGE_LIMIT_LINE, ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('usage_limit');
  });

  it('reads an open AskUserQuestion or ExitPlanMode call as window_open', () => {
    writeTranscript(path, [TOOL_RESULT_LINE, toolCallLine('AskUserQuestion'), ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('window_open');
    writeTranscript(path, [TOOL_RESULT_LINE, toolCallLine('ExitPlanMode'), ...BOOKKEEPING_LINES]);
    expect(readTranscriptSnapshot(path)?.lastEntry).toBe('window_open');
  });

  it('reads an answered AskUserQuestion, whose result follows the call, as not open', () => {
    writeTranscript(path, [toolCallLine('AskUserQuestion'), ASK_RESULT_LINE, ...BOOKKEEPING_LINES]);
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
