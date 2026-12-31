/**
 * Text of RTF files, for document_read. An RTF file is 7-bit text with control words (\par, \u322), control symbols
 * (\'hh is a byte of the code page, \{ is a brace) and groups in braces. The text is what remains when the control
 * words are taken out. Groups that hold no text (the font and colour tables, the generator, pictures, field
 * instructions) are skipped. The result is one text unit per line.
 */
import { newDocument, addText, type Document } from './units.js';

/** The code page of a file that names none in \ansicpg: Windows-1250, the code page of the files this reads. */
const DEFAULT_CODEPAGE = 1250;

/** Decoders of the code pages that the browser text decoder knows, by their \ansicpg number. */
const CODEPAGE_LABELS: ReadonlyMap<number, string> = new Map([
  [1250, 'windows-1250'],
  [1251, 'windows-1251'],
  [1252, 'windows-1252'],
  [1253, 'windows-1253'],
  [1254, 'windows-1254'],
  [1255, 'windows-1255'],
  [1256, 'windows-1256'],
  [1257, 'windows-1257'],
  [1258, 'windows-1258'],
  [932, 'shift_jis'],
  [936, 'gbk'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [65001, 'utf-8'],
]);

/** The control words that stand for a character or a line break. */
const TEXT_WORDS: ReadonlyMap<string, string> = new Map([
  ['par', '\n'],
  ['line', '\n'],
  ['cell', '\t'],
  ['nestcell', '\t'],
  ['row', '\n'],
  ['nestrow', '\n'],
  ['page', '\n'],
  ['sect', '\n'],
  ['tab', '\t'],
  ['emdash', '\u2014'],
  ['endash', '\u2013'],
  ['lquote', '\u2018'],
  ['rquote', '\u2019'],
  ['ldblquote', '\u201c'],
  ['rdblquote', '\u201d'],
  ['bullet', '\u2022'],
]);

/** A group that starts with one of these holds no text: it is skipped with everything under it. */
const SKIPPED_GROUP = /\{(\\\*|\\(?:fonttbl|colortbl|stylesheet|info|pict|object|fldinst)(?![a-zA-Z]))/y;
const CONTROL_WORD = /\\([a-zA-Z]+)(-?\d+)? ?/y;

/** The units of an RTF file: its lines of text. */
export function readRtf(bytes: Buffer): Document {
  const src = bytes.toString('latin1');
  let text = '';
  let pending: number[] = [];
  let codepage: number | undefined;
  let fallbackUnits = 1;
  // \uc and the font are scoped to their group, as in the RTF specification: each open group saves them.
  const saved: Array<{ fallbackUnits: number; fontCodepage: number | null | undefined }> = [];
  let fontCodepage: number | null | undefined;
  let defaultFont: number | undefined;
  const fontCodepages = new Map<number, number | null>();

  const flush = (): void => {
    if (pending.length === 0) return;
    text += decodeBytes(pending, fontCodepage ?? codepage ?? DEFAULT_CODEPAGE);
    pending = [];
  };

  // An ASCII character is text, or the second byte of a double-byte character whose first byte is pending. A pair that
  // is not in the code page is not joined, so the ASCII character is not lost.
  const addAscii = (char: string): void => {
    const pairCodepage = fontCodepage === undefined ? codepage : fontCodepage;
    if (pairCodepage != null && endsInLeadByte(pending, pairCodepage)) {
      const pair = decodeBytes([pending[pending.length - 1], char.charCodeAt(0)], pairCodepage);
      if (!pair.includes('\ufffd')) {
        pending.pop();
        flush();
        text += pair;
        return;
      }
    }
    flush();
    text += char;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '{') {
      SKIPPED_GROUP.lastIndex = i;
      if (SKIPPED_GROUP.test(src)) {
        flush();
        const end = endOfGroup(src, i);
        if (src.startsWith('{\\fonttbl', i)) {
          fontCodepagesOf(src.slice(i, end), fontCodepages);
          // \deff names the default font before the font table that holds it is read.
          if (defaultFont !== undefined) fontCodepage = fontCodepages.get(defaultFont);
        }
        i = end;
      } else {
        flush();
        saved.push({ fallbackUnits, fontCodepage });
        i++;
      }
      continue;
    }
    if (c === '}') {
      flush();
      const outer = saved.pop();
      if (outer !== undefined) {
        fallbackUnits = outer.fallbackUnits;
        fontCodepage = outer.fontCodepage;
      }
      i++;
      continue;
    }
    if (c === '\\') {
      const next = src[i + 1];
      if (next === "'") {
        const code = Number.parseInt(src.slice(i + 2, i + 4), 16);
        if (!Number.isNaN(code)) pending.push(code);
        i += 4;
        continue;
      }
      if (next === '\\' || next === '{' || next === '}') {
        addAscii(next);
        i += 2;
        continue;
      }
      if (next === '\r' || next === '\n') {
        flush();
        text += '\n';
        i += 2;
        continue;
      }
      if (next === '~' || next === '_') {
        flush();
        text += next === '~' ? '\u00a0' : '-';
        i += 2;
        continue;
      }
      if (next === '-' || next === '*') {
        i += 2;
        continue;
      }
      CONTROL_WORD.lastIndex = i;
      const match = CONTROL_WORD.exec(src);
      if (!match) {
        i += 2;
        continue;
      }
      i = CONTROL_WORD.lastIndex;
      const name = match[1];
      const value = match[2] === undefined ? undefined : Number(match[2]);
      if (name === 'ansicpg' && value !== undefined) {
        codepage = value;
      } else if (name === 'deff' && value !== undefined) {
        flush();
        defaultFont = value;
        fontCodepage = fontCodepages.get(value);
      } else if (name === 'f' && value !== undefined) {
        flush();
        fontCodepage = fontCodepages.get(value);
      } else if (name === 'plain') {
        flush();
        fontCodepage = defaultFont === undefined ? undefined : fontCodepages.get(defaultFont);
      } else if (name === 'uc' && value !== undefined) {
        fallbackUnits = Math.max(0, value);
      } else if (name === 'u' && value !== undefined) {
        flush();
        text += String.fromCharCode(value < 0 ? value + 0x10000 : value);
        i = skipFallback(src, i, fallbackUnits);
      } else if (name === 'bin' && value !== undefined) {
        i += Math.max(0, value);
      } else if (TEXT_WORDS.has(name)) {
        flush();
        text += TEXT_WORDS.get(name) ?? '';
      }
      continue;
    }
    if (c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if (c.charCodeAt(0) < 0x80) {
      addAscii(c);
    } else {
      pending.push(c.charCodeAt(0));
    }
    i++;
  }
  flush();

  const out = newDocument();
  for (const line of text.split('\n')) addText(out, line.trim());
  return out;
}

/** The index just after the group that starts at `start` (a brace). A group that is not closed runs to the end. */
function endOfGroup(src: string, start: number): number {
  let level = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === '{') level++;
    else if (c === '}' && --level === 0) return i + 1;
  }
  return src.length;
}

/** The control words of TEXT_WORDS that mean a break or cell structure: they are never the fallback of a \u escape. */
const STRUCTURE_WORDS: ReadonlySet<string> = new Set([
  'par',
  'line',
  'tab',
  'cell',
  'nestcell',
  'row',
  'nestrow',
  'page',
  'sect',
]);

/** The control symbols that stand for a character, and so may be the fallback of a \u escape. */
const CHARACTER_SYMBOLS: ReadonlySet<string> = new Set(['\\', '{', '}', '~', '_', '-']);

/**
 * The index after the `count` characters that a \u escape replaces. Each character is one unit: a plain character, a
 * \'hh escape, a control symbol that stands for a character (\~, \_, \-, \\, \{, \}), or a control word that is a key
 * of TEXT_WORDS other than a break or cell structure, such as \emdash with its delimiter space. Any other control word
 * or control symbol ends the skipping: a writer may leave the fallback out, and then the text after the escape, such as a
 * paragraph break, must still be read. A brace ends it too. Line breaks are not text in RTF, so a generator may put one
 * between the escape and its fallback; they are skipped uncounted.
 */
function skipFallback(src: string, start: number, count: number): number {
  let i = start;
  let units = 0;
  while (units < count && i < src.length) {
    const c = src[i];
    if (c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if (c === '{' || c === '}') break;
    if (c !== '\\') {
      i++;
      units++;
      continue;
    }
    CONTROL_WORD.lastIndex = i;
    const word = CONTROL_WORD.exec(src);
    if (word !== null) {
      const name = word[1];
      if (!TEXT_WORDS.has(name) || STRUCTURE_WORDS.has(name)) break;
      i = CONTROL_WORD.lastIndex;
    } else if (src[i + 1] === "'") {
      i += 4;
    } else if (CHARACTER_SYMBOLS.has(src[i + 1])) {
      i += 2;
    } else {
      break;
    }
    units++;
  }
  return i;
}

/** The code page of each charset number of a font, for the charsets that have one in CODEPAGE_LABELS. */
const CHARSET_CODEPAGES: ReadonlyMap<number, number> = new Map([
  [128, 932],
  [129, 949],
  [134, 936],
  [136, 950],
  [161, 1253],
  [162, 1254],
  [177, 1255],
  [178, 1256],
  [186, 1257],
  [204, 1251],
  [238, 1250],
]);

/**
 * One entry of a font table: a font number, then its charset number in the same entry. An entry may be in its own group
 * or directly in the table, where a semicolon ends it. A word may come before the number, such as \flominor in Word.
 * A match stops at the next font number and takes all digits of its own, so a crafted table is read in linear time.
 */
const FONT_ENTRY = /\\f(\d+)(?!\d)(?:(?!\\f\d)[^{};])*?\\fcharset(\d+)/g;

/** The charset number that names no charset: the font uses the code page of the file. */
const DEFAULT_CHARSET = 1;

/**
 * Adds the code page of each font of a font table. A font whose charset has none (0 is Western) gets null: its bytes are
 * read through the code page of the file, but they are not joined into double-byte characters.
 */
function fontCodepagesOf(table: string, into: Map<number, number | null>): void {
  for (const entry of table.matchAll(FONT_ENTRY)) {
    const charset = Number(entry[2]);
    if (charset !== DEFAULT_CHARSET) into.set(Number(entry[1]), CHARSET_CODEPAGES.get(charset) ?? null);
  }
}

/** Whether the last byte is the first byte of a double-byte character. It is not when it is the second byte of one. */
function endsInLeadByte(bytes: number[], codepage: number): boolean {
  if (codepage !== 932 && codepage !== 936 && codepage !== 949 && codepage !== 950) return false;
  let lead = false;
  for (const byte of bytes) {
    // In Shift-JIS, 0xA0 to 0xDF are half-width kana, which are single bytes.
    lead = !lead && byte > 0x80 && byte < 0xff && !(codepage === 932 && ((byte >= 0xa0 && byte < 0xe0) || byte > 0xfc));
  }
  return lead;
}

/** A code page that is not in CODEPAGE_LABELS is read as Windows-1252, so the rest of the text is still shown. */
function decodeBytes(bytes: number[], codepage: number): string {
  const label = CODEPAGE_LABELS.get(codepage) ?? 'windows-1252';
  const decoder = new TextDecoder(label);
  // Some Node versions decode Windows-1252 as Latin-1, which loses 0x80 to 0x9f, unless the text is decoded as a stream.
  return decoder.decode(Uint8Array.from(bytes), { stream: true }) + decoder.decode();
}
