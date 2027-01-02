import { describe, expect, it } from 'vitest';
import { encodeEntryRef, parseEntryRef } from '../entry-ref.js';

describe('notes refs', () => {
  it('a folder name that starts with a hyphen and a note id with a colon are encoded, and parse back to the same ref', () => {
    const ref = { kind: 'notes' as const, folder: '-home-me-app', id: 'port:2.md' };

    const text = encodeEntryRef(ref);

    expect(text).toBe('notes:-home-me-app:port%3A2.md');
    expect(parseEntryRef(text)).toEqual(ref);
  });

  it('refuses a notes ref without exactly two parts, an empty part, or a part that is not percent-encoded text', () => {
    for (const text of ['notes:-home-me-app', 'notes:-home-me-app:port.md:extra', 'notes::port.md', 'notes:-home-me-app:', 'notes:%ZZ:port.md']) {
      expect(parseEntryRef(text), text).toBeNull();
    }
  });

  it('keeps the notes kind apart from the note kind', () => {
    expect(parseEntryRef('note:port.md')).toEqual({ kind: 'note', id: 'port.md' });
    expect(parseEntryRef('notes:port.md')).toBeNull();
  });
});
