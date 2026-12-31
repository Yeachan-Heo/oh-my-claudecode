import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readClaudeUsage } from '../claude-usage.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-claude-usage-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Writes a transcript; a string is written as it is (a broken line), any other value as a JSON line.
function write(file: string, lines: Array<object | string>): string {
  const path = join(dir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  return path;
}

const assistant = (fields: {
  messageId?: string;
  sessionId?: string;
  usage?: Record<string, unknown>;
  text?: string;
  content?: Array<Record<string, unknown>>;
}) => ({
  type: 'assistant',
  timestamp: '2026-12-30T10:00:00Z',
  sessionId: fields.sessionId ?? 'session-1',
  cwd: '/work/app',
  message: {
    id: fields.messageId,
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: fields.content ?? [{ type: 'text', text: fields.text ?? 'answer' }],
    usage: fields.usage,
  },
});

describe('readClaudeUsage', () => {
  it('keeps the last row of a message id', async () => {
    const file = write('session.jsonl', [
      assistant({ messageId: 'msg-1', usage: { input_tokens: 10, output_tokens: 5 } }),
      assistant({ messageId: 'msg-1', usage: { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 200 } }),
    ]);

    const events = await readClaudeUsage(file);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ key: 'claude:msg-1', input: 10, output: 50, cacheRead: 200 });
  });

  it('keeps the usage of a record whose content blocks are all unknown or absent', async () => {
    const file = write('session.jsonl', [
      assistant({ messageId: 'msg-4', usage: { input_tokens: 10, output_tokens: 5 } }),
      assistant({ messageId: 'msg-4', content: [{ type: 'server_tool_use' }], usage: { input_tokens: 10, output_tokens: 50 } }),
      assistant({ messageId: 'msg-5', content: [], usage: { input_tokens: 3, output_tokens: 7 } }),
    ]);

    const events = await readClaudeUsage(file);

    expect(events.map((event) => [event.key, event.input, event.output])).toEqual([
      ['claude:msg-4', 10, 50],
      ['claude:msg-5', 3, 7],
    ]);
  });

  it('gives a row without a message id a fallback key of session, agent and line', async () => {
    const user = { type: 'user', timestamp: '2026-12-30T09:59:00Z', sessionId: 's9', message: { role: 'user', content: 'hello' } };
    const main = write('session.jsonl', [user, assistant({ sessionId: 's9', usage: { input_tokens: 10, output_tokens: 5 } })]);
    const sub = write('subagents/agent-7.jsonl', [assistant({ sessionId: 's9', usage: { input_tokens: 3, output_tokens: 1 } })]);

    const [mainEvent] = await readClaudeUsage(main);
    const [subEvent] = await readClaudeUsage(sub);

    expect(mainEvent?.key).toBe('claude:s9:main:2');
    expect(subEvent).toMatchObject({ key: 'claude:s9:agent-7:1', agent: 'claude', input: 3 });
  });

  it('leaves out rows without tokens', async () => {
    const withoutUsage = assistant({ messageId: 'none' });
    const file = write('session.jsonl', [
      assistant({ messageId: 'zero', usage: { input_tokens: 0, output_tokens: 0 } }),
      withoutUsage,
      assistant({ messageId: 'real', usage: { input_tokens: 10, output_tokens: 5 } }),
    ]);

    const events = await readClaudeUsage(file);

    expect(events.map((event) => event.key)).toEqual(['claude:real']);
  });

  it('maps the usage fields, the 5-minute cache write, the time, cwd and model', async () => {
    const file = write('session.jsonl', [
      assistant({
        messageId: 'msg-2',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 50,
          cache_read_input_tokens: 200,
          cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 20 },
        },
      }),
    ]);

    const [event] = await readClaudeUsage(file);

    expect(event).toEqual({
      key: 'claude:msg-2',
      ts: '2026-12-30T10:00:00Z',
      cwd: '/work/app',
      agent: 'claude',
      model: 'claude-sonnet-4-5',
      input: 10,
      output: 5,
      cacheCreation: 50,
      cacheCreation5m: 30,
      cacheRead: 200,
    });
  });

  it('skips broken lines and keeps no conversation text', async () => {
    const file = write('session.jsonl', [
      '{ not json',
      '[1, 2]',
      assistant({ messageId: 'msg-3', usage: { input_tokens: 10, output_tokens: 5 }, text: 'PRIVATE CONVERSATION TEXT' }),
    ]);

    const events = await readClaudeUsage(file);

    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('PRIVATE CONVERSATION TEXT');
  });

  it('rejects a missing file', async () => {
    await expect(readClaudeUsage(join(dir, 'missing.jsonl'))).rejects.toThrow();
  });
});
