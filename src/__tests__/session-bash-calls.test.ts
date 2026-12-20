import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { readBashCalls } from '../../scripts/lib/transcript-reader.mjs';

type Row = Record<string, unknown>;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-bash-calls-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function writeJsonl(name: string, rows: Row[]): string {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf-8');
  return file;
}

function toolUse(messageId: string, id: string, name: string, input: Record<string, unknown>): Row {
  return {
    type: 'assistant',
    timestamp: '2026-12-18T10:00:00.000Z',
    message: { id: messageId, role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id, name, input }] },
  };
}

function toolResult(id: string, content: string, isError = false): Row {
  return {
    type: 'user',
    timestamp: '2026-12-18T10:00:01.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  };
}

describe('readBashCalls', () => {
  it('pairs each Bash call with its result and counts the result in UTF-8 bytes', async () => {
    const file = writeJsonl('s.jsonl', [
      toolUse('m1', 'toolu_1', 'Bash', { command: 'git status', description: 'status' }),
      toolResult('toolu_1', '€'.repeat(100)),
      toolUse('m2', 'toolu_2', 'Bash', { command: 'false' }),
      toolResult('toolu_2', 'boom', true),
    ]);
    expect(await readBashCalls(file)).toEqual([
      { command: 'git status', resultBytes: 300, isError: false, agent: null, ts: '2026-12-18T10:00:00.000Z' },
      { command: 'false', resultBytes: 4, isError: true, agent: null, ts: '2026-12-18T10:00:00.000Z' },
    ]);
  });

  it('leaves out tools other than Bash', async () => {
    const file = writeJsonl('s.jsonl', [
      toolUse('m1', 'toolu_1', 'Read', { file_path: '/tmp/a' }),
      toolResult('toolu_1', 'content'),
      toolUse('m2', 'toolu_2', 'Bash', { command: 'pwd' }),
      toolResult('toolu_2', '/tmp'),
    ]);
    expect((await readBashCalls(file)).map((call) => call.command)).toEqual(['pwd']);
  });

  it('counts a row repeated after a compaction boundary once', async () => {
    const file = writeJsonl('s.jsonl', [
      toolUse('m1', 'toolu_1', 'Bash', { command: 'ls -la' }),
      toolResult('toolu_1', 'listing'),
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-18T10:05:00.000Z' },
      toolUse('m1', 'toolu_1', 'Bash', { command: 'ls -la' }),
      toolResult('toolu_1', 'listing'),
    ]);
    const calls = await readBashCalls(file);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: 'ls -la', resultBytes: 7 });
  });

  it('keeps two Bash calls of one message written on separate rows', async () => {
    const file = writeJsonl('s.jsonl', [
      toolUse('m2', 'toolu_2', 'Bash', { command: 'ls' }),
      toolUse('m2', 'toolu_3', 'Bash', { command: 'pwd' }),
    ]);
    expect((await readBashCalls(file)).map((call) => call.command)).toEqual(['ls', 'pwd']);
  });

  it('gives a call without a result zero bytes and no error', async () => {
    const file = writeJsonl('s.jsonl', [toolUse('m1', 'toolu_1', 'Bash', { command: 'sleep 1' })]);
    expect(await readBashCalls(file)).toEqual([
      { command: 'sleep 1', resultBytes: 0, isError: false, agent: null, ts: '2026-12-18T10:00:00.000Z' },
    ]);
  });

  it('names the subagent of a subagent transcript', async () => {
    const file = writeJsonl('subagents/agent-1.jsonl', [
      toolUse('m1', 'toolu_1', 'Bash', { command: 'ls' }),
      toolResult('toolu_1', 'x'),
    ]);
    expect(await readBashCalls(file, { agent: 'agent-1' })).toEqual([
      { command: 'ls', resultBytes: 1, isError: false, agent: 'agent-1', ts: '2026-12-18T10:00:00.000Z' },
    ]);
  });
});
