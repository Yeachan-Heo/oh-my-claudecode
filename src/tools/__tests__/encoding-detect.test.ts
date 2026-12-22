import { afterEach, describe, expect, it, vi } from 'vitest';
import chardet from 'chardet';
import iconv from 'iconv-lite';
import { decodeTextFile, encodeTextFile, MIN_CONFIDENCE } from '../encoding/detect.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const sjis = (text: string) => iconv.encode(text, 'shift_jis');

describe('decodeTextFile', () => {
  it('reads a UTF-8 byte order mark and keeps it out of the text', () => {
    const file = decodeTextFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('abc\n')]));
    expect(file.encoding).toBe('utf-8');
    expect(file.bom).toHaveLength(3);
    expect(file.text).toBe('abc\n');
  });

  it('reads UTF-16BE from its byte order mark and reports CRLF line ends', () => {
    const bytes = Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode('abc\r\ndef', 'utf-16be')]);
    const file = decodeTextFile(bytes);
    expect(file.encoding).toBe('utf-16be');
    expect(file.bom).toHaveLength(2);
    expect(file.text).toBe('abc\r\ndef');
    expect(file.eol).toBe('CRLF');
  });

  it('reads UTF-32LE from its byte order mark', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), iconv.encode('ab', 'utf-32le')]);
    const file = decodeTextFile(bytes);
    expect(file.encoding).toBe('utf-32le');
    expect(file.text).toBe('ab');
  });

  it('reads valid UTF-8 without a byte order mark as UTF-8 with full confidence', () => {
    const file = decodeTextFile(Buffer.from('h\u00e9llo\nworld', 'utf8'));
    expect(file.encoding).toBe('utf-8');
    expect(file.confidence).toBe(1);
    expect(file.bom).toHaveLength(0);
    expect(file.eol).toBe('LF');
  });

  it('marks a valid UTF-8 file as not guessed, and a Shift_JIS guess as guessed', () => {
    expect(decodeTextFile(Buffer.from('h\u00e9llo', 'utf8')).guessed).toBe(false);
    expect(decodeTextFile(sjis('これは日本語のテキストです。\r\n改行を含みます。\r\n')).guessed).toBe(true);
    expect(decodeTextFile(sjis('これは日本語のテキストです。\r\n改行を含みます。\r\n'), 'shift_jis').guessed).toBe(false);
  });

  it('guesses a legacy encoding for Shift_JIS text that is not UTF-8', () => {
    const file = decodeTextFile(sjis('これは日本語のテキストです。\r\n改行を含みます。\r\n'));
    expect(file.encoding.toLowerCase()).toBe('shift_jis');
    expect(file.confidence).toBeGreaterThanOrEqual(MIN_CONFIDENCE);
    expect(file.text).toBe('これは日本語のテキストです。\r\n改行を含みます。\r\n');
  });

  it('refuses a guess whose confidence is below the threshold and asks for the encoding', () => {
    vi.spyOn(chardet, 'analyse').mockReturnValue([{ name: 'windows-1251', confidence: 30 }]);
    expect(() => decodeTextFile(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]))).toThrow(/encoding/);
  });

  it('accepts the same bytes once the encoding is named', () => {
    vi.spyOn(chardet, 'analyse').mockReturnValue([{ name: 'windows-1251', confidence: 30 }]);
    const file = decodeTextFile(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), 'windows-1251');
    expect(file.text).toBe('Привет');
    expect(file.confidence).toBe(1);
  });

  it('refuses a UTF-16 guess without a byte order mark, because those are read only with one', () => {
    vi.spyOn(chardet, 'analyse').mockReturnValue([{ name: 'UTF-16LE', confidence: 95 }]);
    expect(() => decodeTextFile(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2]))).toThrow(/encoding/);
  });

  it('refuses NUL bytes without a byte order mark unless the encoding is named', () => {
    expect(() => decodeTextFile(Buffer.from([0x41, 0x00, 0x42, 0x00]))).toThrow(/encoding/);
    expect(decodeTextFile(Buffer.from([0x41, 0x00, 0x42, 0x00]), 'utf-16be').text).toBe('\u4100\u4200');
  });

  it('refuses an unknown encoding name', () => {
    expect(() => decodeTextFile(Buffer.from('abc'), 'no-such-encoding')).toThrow(/Unknown encoding/);
  });

  it('refuses a byte order mark that names another encoding than the one requested', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode('abc', 'utf-16le')]);
    expect(() => decodeTextFile(bytes, 'utf-8')).toThrow(/byte order mark/);
  });

  it('refuses bytes that do not decode and encode back to the same bytes', () => {
    expect(() => decodeTextFile(Buffer.from([0x61, 0x82, 0x0a]), 'shift_jis')).toThrow(/round trip/);
  });
});

describe('encodeTextFile', () => {
  it('writes the text back in the file encoding with the byte order mark', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a b', 'utf8')]);
    const file = decodeTextFile(bytes);
    expect(encodeTextFile(file, 'a c').equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a c')]))).toBe(true);
  });

  it('writes Windows-1251 text back to the same bytes', () => {
    const original = iconv.encode('Привет, мир\r\n', 'windows-1251');
    const file = decodeTextFile(original, 'windows-1251');
    expect(encodeTextFile(file, file.text).equals(original)).toBe(true);
  });

  it('refuses a character the file encoding cannot hold', () => {
    const file = decodeTextFile(sjis('abc'), 'shift_jis');
    expect(() => encodeTextFile(file, 'abc \u{1F600}')).toThrow(/cannot hold/);
  });
});
