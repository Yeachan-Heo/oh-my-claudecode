import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('recovery session-recovery empty content fallback (outside review of #105, finding 2)', () => {
  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  let dataDir: string;
  let storageRoot: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'recovery-session-recovery-'));
    process.env.XDG_DATA_HOME = dataDir;
    storageRoot = join(dataDir, 'claude-code', 'storage');
    vi.resetModules();
  });

  afterEach(() => {
    if (originalXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = originalXdgDataHome;
    }
    vi.resetModules();
  });

  function writeMessage(sessionID: string, messageID: string, created: number): void {
    const messageDir = join(storageRoot, 'message', sessionID);
    mkdirSync(messageDir, { recursive: true });
    writeFileSync(
      join(messageDir, `${messageID}.json`),
      JSON.stringify({ id: messageID, sessionID, role: 'assistant', time: { created } }),
    );
  }

  function writePart(messageID: string, fileName: string, part: Record<string, unknown>): void {
    const partDir = join(storageRoot, 'part', messageID);
    mkdirSync(partDir, { recursive: true });
    writeFileSync(join(partDir, fileName), JSON.stringify(part));
  }

  function readPartsOf(messageID: string): Array<Record<string, unknown>> {
    const partDir = join(storageRoot, 'part', messageID);
    try {
      return readdirSync(partDir)
        .filter((file) => file.endsWith('.json'))
        .map((file) => JSON.parse(readFileSync(join(partDir, file), 'utf-8')) as Record<string, unknown>);
    } catch {
      return [];
    }
  }

  it('does not add a placeholder to a failed message that already has text, and repairs the empty message', async () => {
    const sessionID = 'session-f2a';
    writeMessage(sessionID, 'msg-1', 1);
    writeMessage(sessionID, 'msg-2', 2);
    writePart('msg-2', 'prt_text.json', {
      id: 'prt_text',
      sessionID,
      messageID: 'msg-2',
      type: 'text',
      text: 'Valid response',
    });

    const { handleSessionRecovery } = await import('../session-recovery.js');
    const result = await handleSessionRecovery(
      sessionID,
      new Error('empty content in message'),
      { info: { id: 'msg-2' }, parts: [] },
    );

    expect(result).toMatchObject({ attempted: true, success: true, errorType: 'empty_content' });
    expect(readPartsOf('msg-2')).toEqual([
      expect.objectContaining({ type: 'text', text: 'Valid response' }),
    ]);
    expect(readPartsOf('msg-1')).toEqual([
      expect.objectContaining({ type: 'text', synthetic: true }),
    ]);
  });

  it('repairs a failed message with one empty text part without adding a second part', async () => {
    const sessionID = 'session-f2b';
    writeMessage(sessionID, 'msg-1', 1);
    writePart('msg-1', 'prt_empty.json', {
      id: 'prt_empty',
      sessionID,
      messageID: 'msg-1',
      type: 'text',
      text: '',
    });

    const { handleSessionRecovery } = await import('../session-recovery.js');
    const result = await handleSessionRecovery(
      sessionID,
      new Error('empty content in message'),
      { info: { id: 'msg-1' }, parts: [] },
    );

    expect(result).toMatchObject({ attempted: true, success: true, errorType: 'empty_content' });
    expect(readPartsOf('msg-1')).toEqual([
      expect.objectContaining({ type: 'text', synthetic: true }),
    ]);
  });
});

describe('recovery session-recovery provider error text (outside review of #105, finding 4)', () => {
  it.each([
    [
      'data.error.message after a generic top-level message',
      Object.assign(new Error('API request failed'), {
        data: { error: { message: 'thinking is disabled and cannot contain thinking blocks' } },
      }),
      'thinking_disabled_violation',
    ],
    [
      'error.error.message after a generic top-level message',
      {
        message: '400 Bad Request',
        error: {
          error: { message: 'messages.2: thinking is disabled and cannot contain thinking blocks' },
        },
      },
      'thinking_disabled_violation',
    ],
    [
      'data.responseBody when the top-level message is generic',
      {
        message: 'Request failed',
        data: {
          responseBody:
            '{"type":"error","error":{"message":"messages.1: Expected thinking or redacted_thinking, but found text"}}',
        },
      },
      'thinking_block_order',
    ],
    [
      'an unrelated "empty" word in a raw responseBody',
      {
        message: 'Request failed',
        data: {
          responseBody:
            '{"type":"error","error":{"type":"rate_limit_error","message":"Queue is empty, retry later"}}',
        },
      },
      null,
    ],
  ])('reads the provider text from %s', async (_name, error, expected) => {
    const { detectErrorType } = await import('../session-recovery.js');
    expect(detectErrorType(error)).toBe(expected);
  });
});
