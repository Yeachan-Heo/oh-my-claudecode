import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChatRegistry } from '../projects.js';

describe('chat registry (06.6)', () => {
  it('keeps a damaged registry as it is and does not start it over', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'chat-registry-')), 'chats.json');
    writeFileSync(file, '{"abc": {"project"');

    expect(() => new ChatRegistry(file).projectFor('imessage', 'chat-1', 'Team')).toThrow('is damaged');
    expect(readFileSync(file, 'utf8')).toBe('{"abc": {"project"');
  });

  it('gives a chat the same project on the next start', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'chat-registry-')), 'chats.json');
    const first = new ChatRegistry(file).projectFor('imessage', 'chat-1', 'Team');

    expect(new ChatRegistry(file).projectFor('imessage', 'chat-1', 'Team')).toEqual(first);
  });
});
