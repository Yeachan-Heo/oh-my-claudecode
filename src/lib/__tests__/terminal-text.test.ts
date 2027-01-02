import { describe, expect, it } from 'vitest';
import { terminalText } from '../terminal-text.js';

/** The tag characters that spell `letters`: each ASCII letter moved into the tag block (U+E0000 + its code). */
function tagsOf(letters: string): string {
  return Array.from(letters, (letter) => String.fromCodePoint(0xe0000 + letter.codePointAt(0)!)).join('');
}

/** What terminalText prints for tagsOf(letters): each tag character as an escape. */
function escapedTagsOf(letters: string): string {
  return Array.from(letters, (letter) => `\\u{${(0xe0000 + letter.codePointAt(0)!).toString(16)}}`).join('');
}

const BLACK_FLAG = '\u{1f3f4}';
const CANCEL_TAG = '\u{e007f}';

describe('terminalText', () => {
  it('escapes the zero-width space, the line and paragraph separators and the tag block', () => {
    expect(terminalText('a\u200bb')).toBe('a\\u200bb');
    expect(terminalText('a\u2028b')).toBe('a\\u2028b');
    expect(terminalText('a\u2029b')).toBe('a\\u2029b');
    expect(terminalText('\u{e0000}')).toBe('\\u{e0000}');
    expect(terminalText('\u{e0001}')).toBe('\\u{e0001}');
    expect(terminalText('\u{e0041}')).toBe('\\u{e0041}');
    expect(terminalText('\u{e007f}')).toBe('\\u{e007f}');
  });

  it('escapes hidden tag characters one by one, so text smuggled as tags shows as escapes', () => {
    const smuggled = Array.from('ok', (letter) => String.fromCodePoint(0xe0000 + letter.codePointAt(0)!)).join('');
    expect(terminalText(`read${smuggled}`)).toBe('read\\u{e006f}\\u{e006b}');
  });

  it('keeps the zero-width joiner, so an emoji sequence with a joiner is printed whole', () => {
    const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
    expect(terminalText(family)).toBe(family);
    expect(terminalText(`${family}\u200b`)).toBe(`${family}\\u200b`);
    expect(terminalText('a\u200db')).toBe('a\u200db');
  });

  it('keeps the tag sequences of the England, Scotland and Wales flags', () => {
    for (const region of ['gbeng', 'gbsct', 'gbwls']) {
      const flag = `${BLACK_FLAG}${tagsOf(region)}${CANCEL_TAG}`;
      expect(terminalText(flag), region).toBe(flag);
    }
  });

  it('escapes hidden text added after a flag, and keeps the flag before it', () => {
    const england = `${BLACK_FLAG}${tagsOf('gbeng')}${CANCEL_TAG}`;
    expect(terminalText(`${england}${tagsOf('ok')}`)).toBe(`${england}${escapedTagsOf('ok')}`);
    expect(terminalText(`${england}${tagsOf('ok')}${CANCEL_TAG}`)).toBe(`${england}${escapedTagsOf('ok')}\\u{e007f}`);
  });

  it('escapes a tag sequence that only looks like a flag', () => {
    const unknownRegion = `${BLACK_FLAG}${tagsOf('gbxyz')}${CANCEL_TAG}`;
    expect(terminalText(unknownRegion)).toBe(`${BLACK_FLAG}${escapedTagsOf('gbxyz')}\\u{e007f}`);

    const longer = `${BLACK_FLAG}${tagsOf('gbeng')}${tagsOf('a')}${CANCEL_TAG}`;
    expect(terminalText(longer)).toBe(`${BLACK_FLAG}${escapedTagsOf('gbenga')}\\u{e007f}`);

    const unfinished = `${BLACK_FLAG}${tagsOf('gbeng')}`;
    expect(terminalText(unfinished)).toBe(`${BLACK_FLAG}${escapedTagsOf('gbeng')}`);
  });

  it('escapes a flag tag sequence that has no black flag before it', () => {
    const alone = `${tagsOf('gbeng')}${CANCEL_TAG}`;
    expect(terminalText(alone)).toBe(`${escapedTagsOf('gbeng')}\\u{e007f}`);
  });

  it('leaves the code points next to the escaped ones unchanged', () => {
    expect(terminalText('\u200a\u200c\u2027\u202f\u{e0080}\u{10ffff}')).toBe('\u200a\u200c\u2027\u202f\u{e0080}\u{10ffff}');
  });

  it('still escapes the controls and bidirectional marks that were escaped before', () => {
    expect(terminalText('\x1b[31m\u202e\u2066\x9b')).toBe('\\x1b[31m\\u202e\\u2066\\x9b');
  });

  it('leaves plain text, including emoji without joiners, unchanged', () => {
    const plain = 'wiadomość \u{1f600} 50%';
    expect(terminalText(plain)).toBe(plain);
  });
});
