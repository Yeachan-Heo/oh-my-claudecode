import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SYNTHETIC_THINKING_CONTENT = '[Synthetic thinking block inserted to preserve message structure]';

describe('recovery storage issue #1386 regression', () => {
  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'issue-1386-recovery-'));
    process.env.XDG_DATA_HOME = dataDir;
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

  it('prepends generic synthetic thinking instead of reusing prior assistant thinking', async () => {
    const sessionID = 'session-1';
    const priorMessageID = 'assistant-1';
    const targetMessageID = 'assistant-2';
    const staleThinking = 'Old reasoning that should never be copied forward';
    const storageRoot = join(dataDir, 'claude-code', 'storage');
    const messageDir = join(storageRoot, 'message', sessionID);
    const priorPartDir = join(storageRoot, 'part', priorMessageID);
    const targetPartDir = join(storageRoot, 'part', targetMessageID);

    mkdirSync(messageDir, { recursive: true });
    mkdirSync(priorPartDir, { recursive: true });
    mkdirSync(targetPartDir, { recursive: true });

    writeFileSync(
      join(messageDir, `${priorMessageID}.json`),
      JSON.stringify({
        id: priorMessageID,
        sessionID,
        role: 'assistant',
        time: { created: 1 },
      }),
    );
    writeFileSync(
      join(messageDir, `${targetMessageID}.json`),
      JSON.stringify({
        id: targetMessageID,
        sessionID,
        role: 'assistant',
        time: { created: 2 },
      }),
    );
    writeFileSync(
      join(priorPartDir, 'thinking.json'),
      JSON.stringify({
        id: 'thinking-1',
        sessionID,
        messageID: priorMessageID,
        type: 'thinking',
        thinking: staleThinking,
      }),
    );

    const { prependThinkingPart } = await import('../storage.js');

    expect(prependThinkingPart(sessionID, targetMessageID)).toBe(true);

    const insertedPart = JSON.parse(
      readFileSync(join(targetPartDir, 'prt_0000000000_thinking.json'), 'utf-8'),
    ) as { type: string; thinking: string; synthetic?: boolean };

    expect(insertedPart).toMatchObject({
      type: 'thinking',
      synthetic: true,
      thinking: SYNTHETIC_THINKING_CONTENT,
    });
    expect(insertedPart.thinking).not.toContain(staleThinking);
  });
});

describe('recovery storage input safety', () => {
  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  let dataDir: string;
  let storageRoot: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'recovery-storage-safety-'));
    storageRoot = join(dataDir, 'claude-code', 'storage');
    mkdirSync(join(storageRoot, 'message'), { recursive: true });
    mkdirSync(join(storageRoot, 'part'), { recursive: true });
    process.env.XDG_DATA_HOME = dataDir;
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

  it('does not read, write or delete outside the storage root for traversal IDs', async () => {
    const outsideDir = join(dataDir, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const victimPath = join(outsideDir, 'victim.json');
    const victim = JSON.stringify({ id: 'victim', type: 'thinking', thinking: 'keep me' });
    writeFileSync(victimPath, victim);
    const emptyPath = join(outsideDir, 'empty.json');
    const emptyText = JSON.stringify({ id: 'empty', type: 'text', text: '' });
    writeFileSync(emptyPath, emptyText);

    const storage = await import('../storage.js');

    expect(storage.stripThinkingParts('../../../outside')).toBe(false);
    expect(storage.replaceEmptyTextParts('../../../outside')).toBe(false);
    expect(storage.injectTextPart('session-1', '../../../outside-new', 'pwn')).toBe(false);
    expect(storage.prependThinkingPart('session-1', '../../../outside-new')).toBe(false);
    expect(storage.getMessageDir('')).toBe('');
    expect(storage.getMessageDir('../../..')).toBe('');
    expect(storage.readParts('../../../outside')).toEqual([]);
    expect(storage.readParts('')).toEqual([]);
    expect(storage.readMessages('../../..')).toEqual([]);
    expect(storage.messageHasContent('../../../outside')).toBe(false);

    expect(readFileSync(victimPath, 'utf-8')).toBe(victim);
    expect(readFileSync(emptyPath, 'utf-8')).toBe(emptyText);
    expect(existsSync(join(dataDir, 'outside-new'))).toBe(false);
  });

  it('skips stored JSON that is not an object with a string id', async () => {
    const sessionID = 'session-malformed';
    const messageDir = join(storageRoot, 'message', sessionID);
    mkdirSync(messageDir, { recursive: true });
    writeFileSync(join(messageDir, 'a.json'), '{}');
    writeFileSync(join(messageDir, 'b.json'), 'null');
    writeFileSync(
      join(messageDir, 'c.json'),
      JSON.stringify({ id: 'msg-1', sessionID, role: 'assistant', time: { created: 1 } }),
    );
    const partDir = join(storageRoot, 'part', 'msg-1');
    mkdirSync(partDir, { recursive: true });
    writeFileSync(join(partDir, 'a.json'), '{}');
    writeFileSync(join(partDir, 'b.json'), 'null');
    writeFileSync(
      join(partDir, 'c.json'),
      JSON.stringify({ id: 'prt-1', sessionID, messageID: 'msg-1', type: 'thinking', thinking: 'x' }),
    );

    const storage = await import('../storage.js');

    expect(storage.readMessages(sessionID).map((m) => m.id)).toEqual(['msg-1']);
    expect(storage.readParts('msg-1').map((p) => p.id)).toEqual(['prt-1']);
    expect(storage.findMessagesWithOrphanThinking(sessionID)).toEqual([]);
  });
});
