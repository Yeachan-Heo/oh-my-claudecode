/**
 * Tests of the RTF reader, of the pages of a document and of the untrusted frame of document_read. The reader and the
 * pages are called directly; document_read runs in the tool worker, which is rebuilt from this checkout first.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pageOf } from '../document/paginate.js';
import { partLoader } from '../document/package.js';
import { readRtf } from '../document/rtf.js';
import { addSheet, newDocument, renderUnits } from '../document/units.js';
import { documentTools } from '../document-tools.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const documentRead = documentTools[0];

beforeAll(() => {
  // The tool worker bundle is rebuilt so that the document task of this checkout is the one that runs.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

// Created when the module loads: the test below writes its file while it is collected.
const sandbox = mkdtempSync(join(tmpdir(), 'omc-document-rtf-'));

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** The text that readRtf reads from an RTF source, one line per text unit. */
function rtfText(rtf: string): string {
  const doc = readRtf(Buffer.from(rtf, 'latin1'));
  return renderUnits(doc, 0, doc.units.length);
}

describe('readRtf line breaks and groups', () => {
  it('does not count a line break between a \\u escape and its fallback as a character', () => {
    // The fallback is the \'b3 after the line break: one "l with stroke" in the output, not two.
    expect(rtfText('{\\rtf1\\ansi\\ansicpg1250 Za\\u322\r\n\\\'b3}')).toBe('Zał');
  });

  it('restores the \\uc of the outer group after a group that changed it', () => {
    // Inside the group \uc2 eats "ab"; outside it the default of one fallback character eats only "?".
    expect(rtfText('{\\rtf1 {\\uc2 \\u322ab}\\u380?ab}')).toBe('łżab');
  });

  it('does not let a \\uc0 inside a group stay in force after the group', () => {
    expect(rtfText('{\\rtf1 {\\uc0 \\u322}\\u380?}')).toBe('łż');
  });

  it('counts an escaped backslash or brace after a \\u escape as one fallback character', () => {
    // With the default \uc1 each of these two-character escapes is the whole fallback: the text after it stays, and
    // neither the backslash nor the brace is output.
    for (const fallback of ['\\\\', '\\{', '\\}']) {
      expect(rtfText(`{\\rtf1 \\u8364${fallback} tail}`)).toBe('\u20ac tail');
    }
  });
});

describe('readRtf fallback characters after a \\u escape', () => {
  // The visible Y after the fallback must be the next text shown.
  it.each([
    { name: 'a control word without a parameter', rtf: 'Za\\u322\\lquote Y', text: 'ZałY' },
    { name: 'a control word with a negative parameter', rtf: 'Za\\u322\\fs-24 Y', text: 'ZałY' },
    { name: 'a control word that is text (\\tab)', rtf: 'Za\\u322\\tab Y', text: 'ZałY' },
    { name: 'a control symbol \\~', rtf: 'Za\\u322\\~Y', text: 'ZałY' },
    { name: 'a control symbol \\_', rtf: 'Za\\u322\\_Y', text: 'ZałY' },
    { name: 'a control symbol \\-', rtf: 'Za\\u322\\-Y', text: 'ZałY' },
    { name: 'an escaped backslash', rtf: 'Za\\u322\\\\Y', text: 'ZałY' },
    { name: 'an escaped left brace', rtf: 'Za\\u322\\{Y', text: 'ZałY' },
    { name: 'an escaped right brace', rtf: 'Za\\u322\\}Y', text: 'ZałY' },
    { name: 'a byte \\\'hh', rtf: "Za\\u322\\'b3Y", text: 'ZałY' },
    { name: 'a next \\u escape, because the fallback was left out', rtf: 'Za\\u322\\u347?Y', text: 'ZałśY' },
    { name: 'a next \\u escape with a negative number', rtf: 'Za\\u322\\u-10179?\\u-8704?Y', text: 'Zał😀Y' },
    { name: '\\uc0 skips nothing', rtf: '\\uc0 Za\\u322Y', text: 'ZałY' },
    { name: '\\uc2 with a control word as the first fallback', rtf: '\\uc2 Za\\u322\\lquote XY', text: 'ZałY' },
    { name: '\\uc2 with a control symbol as the first fallback', rtf: '\\uc2 Za\\u322\\-XY', text: 'ZałY' },
    { name: '\\uc2 with a byte as the first fallback', rtf: "\\uc2 Za\\u322\\'b3XY", text: 'ZałY' },
    { name: 'a \\bin block whose payload is not fallback text', rtf: 'Za\\u322\\bin6 {\\par}Y', text: 'ZałY' },
  ])('$name', ({ rtf, text }) => {
    expect(rtfText(`{\\rtf1 ${rtf}}`)).toBe(text);
  });
});

describe('readRtf code pages of fonts', () => {
  it('decodes the bytes of a font through the code page of its charset', () => {
    // The document names Windows-1252, but the font that the text uses has charset 238, which is Windows-1250.
    const rtf = '{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0\\fcharset238 Calibri;}}\\f0 Za\\\'bf\\\'f3\\\'b3\\\'e6}';
    expect(rtfText(rtf)).toBe('Zażółć');
  });
});

describe('readRtf double-byte characters whose second byte is plain text', () => {
  it.each([
    { name: 'Shift-JIS', codepage: 932, body: "\\'83R\\'83s\\'81[", text: 'コピー' },
    { name: 'GBK', codepage: 936, body: "\\'81@\\'d6\\'d0", text: '丂中' },
    { name: 'Big5', codepage: 950, body: "\\'a4@\\'a4H", text: '一人' },
  ])('reads $name', ({ codepage, body, text }) => {
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg${codepage} ${body}}`)).toBe(text);
  });

  it('reads a second byte that is an escaped backslash or brace', () => {
    expect(rtfText("{\\rtf1\\ansi\\ansicpg932 \\'83\\\\\\'83\\{\\'83\\}}")).toBe('ソボマ');
  });

  it('keeps the characters before a joined one in order', () => {
    expect(rtfText("{\\rtf1\\ansi\\ansicpg932 \\'83\\'52\\'83s \\'b1\\'83R}")).toBe('コピ ｱコ');
  });

  it('keeps the letters after a complete character, a half-width kana and an invalid pair', () => {
    expect(rtfText("{\\rtf1\\ansi\\ansicpg932 \\'83\\'52R \\'b1R \\'82@}")).toBe('コR ｱR \ufffd@');
  });

  it.each([936, 950])('keeps the letter after a complete character whose second byte could start one (code page %i)', (codepage) => {
    const bytes = codepage === 936 ? "\\'d6\\'d0" : "\\'a4\\'a4";
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg${codepage} ${bytes}A}`)).toBe('中A');
  });

  it('does not join the bytes of two fonts, and joins only in the double-byte one', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset128 Mincho;}{\\f1\\fcharset238 Calibri;}}';
    const body = "\\f0\\'83R\\f1\\'b3R\\f0\\'83\\f1 R";
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${fonts}${body}}`)).toBe('コłR\ufffdR');
  });

  it('joins the bytes of a font whose charset defers to the code page of the file', () => {
    // Charset 1 is the default charset: the font inherits the code page of the file, so its bytes are joined.
    const fonts = '{\\fonttbl{\\f0\\fcharset1 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932${fonts}\\f0 \\'83R}`)).toBe('コ');
  });

  it('keeps the letter after a byte of a Western font in a Japanese file', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932${fonts}\\f0 caf\\'e9s {\\f1\\'83R}\\'e9s}`)).toBe('caf\ufffds コ\ufffds');
  });

  it('keeps the letter after a byte of the default Western font named by \\deff', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932\\deff0${fonts}caf\\'e9s {\\f1\\'83R}}`)).toBe('caf\ufffds コ');
  });

  it('joins bytes after \\plain in a Japanese file that names no default font', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932${fonts}\\f0 cafe\\plain \\'83R}`)).toBe('cafeコ');
  });

  it.each([
    ['before the font table', '\\deff1', '', ''],
    ['after the font table', '', '\\deff1', ''],
    ['and \\plain returns to it', '\\deff1', '', '\\f0 caf\\\'e9s\\plain '],
  ])('reads the bytes of a Japanese default font in a Western file: \\deff %s', (_name, before, after, body) => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    const expected = body === '' ? 'コ' : 'cafésコ';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${before}${fonts}${after}${body}\\'83R}`)).toBe(expected);
  });

  it('returns to the default font after a group that changed the font', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252\\deff1${fonts}{\\f0 caf\\'e9s}\\'83R}`)).toBe('cafésコ');
  });

  it('returns to the default font at \\plain', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932\\deff0${fonts}\\f1\\'83R\\plain  caf\\'e9s}`)).toBe('コ caf\ufffds');
  });

  it('returns to the code page of the file at \\plain when no default font is named', () => {
    const fonts = '{\\fonttbl{\\f0\\fcharset0 Arial;}{\\f1\\fcharset128 Mincho;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${fonts}\\f1\\'83R\\plain  caf\\'e9s}`)).toBe('コ cafés');
  });

  it.each(['\\plain', '\\deff1'])('reads the bytes before %s through the font they were written in', (word) => {
    const fonts = '{\\fonttbl{\\f0\\fcharset128 Mincho;}{\\f1\\fcharset0 Arial;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${fonts}\\f0\\'83\\'52${word}  caf\\'e9s}`)).toBe('コ cafés');
  });

  it('keeps the letter after a byte of a Western theme font of Word', () => {
    const western = '{\\fonttbl{\\flominor\\f31506\\fbidi \\froman\\fcharset0\\fprq2 Century;}}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932${western}\\f31506 caf\\'e9s}`)).toBe('caf\ufffds');
  });

  it.each([
    'flomajor', 'fhimajor', 'fdbmajor', 'fbimajor', 'flominor', 'fhiminor', 'fdbminor', 'fbiminor',
  ])('reads a Japanese theme font of Word in a Western file (\\%s)', (theme) => {
    const japanese = `{\\fonttbl{\\${theme}\\f31505\\fbidi \\froman\\fcharset128\\fprq1 Mincho;}}`;
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${japanese}\\f31505 \\'83R}`)).toBe('コ');
  });

  it('reads the fonts of a table that has no group around each font', () => {
    const fonts = '{\\fonttbl\\f0\\fnil\\fcharset0 Arial;\\f1\\fnil Plain;\\f2\\fnil\\fcharset128 Mincho;}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg932${fonts}\\f0 caf\\'e9s}`)).toBe('caf\ufffds');
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${fonts}\\f1 caf\\'e9s \\f2\\'83R}`)).toBe('cafés コ');
  });

  it.each([
    [932, "\\'81A", '、'],
    [932, "\\'9fA", '蘗'],
    [932, "\\'e0A", '漓'],
    [932, "\\'fcA", '魵'],
    [936, "\\'81A", '丄'],
  ])('joins at the first and last bytes that start a character (code page %i, %s)', (codepage, bytes, expected) => {
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg${codepage}${bytes}}`)).toBe(expected);
  });

  it('joins at the byte fe in GBK, whose character differs between decoder versions', () => {
    const text = rtfText("{\\rtf1\\ansi\\ansicpg936\\'feP}");
    expect(text).toHaveLength(1);
    expect(text).not.toBe('P');
  });

  it.each([
    [932, '80', 'コ'], [932, 'a0', 'コ'], [932, 'df', 'コ'], [932, 'fd', 'コ'], [932, 'fe', 'コ'], [932, 'ff', 'コ'],
    [936, '80', '僐'], [936, 'ff', '僐'],
  ])('joins the character after a byte that starts none (code page %i, %s)', (codepage, byte, expected) => {
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg${codepage}\\'${byte}\\'83R}`).endsWith(expected)).toBe(true);
  });

  it('reads the Windows-1252 characters that Latin-1 does not have', () => {
    expect(rtfText("{\\rtf1\\ansi\\ansicpg1252 \\'93a\\'94 \\'80\\'92}")).toBe('\u201ca\u201d \u20ac\u2019');
  });

  it('keeps Western text as it is', () => {
    expect(rtfText("{\\rtf1\\ansi\\ansicpg1252 caf\\'e9s \\'83R}")).toBe('cafés ƒR');
  });

  it('gives a charset to the nearest font number before it', () => {
    const fonts = '{\\fonttbl\\f0\\f1\\fcharset128 Mincho;}';
    expect(rtfText(`{\\rtf1\\ansi\\ansicpg1252${fonts}\\f0 \\'e9s\\f1 \\'83R}`)).toBe('ésコ');
  });

  it.each([
    ['many font numbers without a charset', '\\f0'.repeat(100_000)],
    ['one very long font number', `\\f${'1'.repeat(300_000)}`],
  ])('reads a font table with %s in linear time', (_name, entries) => {
    // Quadratic matching takes many seconds here; linear matching takes milliseconds.
    const start = performance.now();
    expect(rtfText(`{\\rtf1\\ansi{\\fonttbl${entries}}text}`)).toBe('text');
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 120_000);
});

describe('pageOf with a table header larger than a page', () => {
  it('reads a row under a header that fills a page as a list of its cells, after the header', () => {
    const doc = newDocument();
    addSheet(doc, 'Arkusz', [['h'.repeat(41_000)], ['wartosc-wiersza']]);
    const last = doc.units.length - 1;
    const page = pageOf(doc, last, undefined);
    expect(page.text).toContain('- column 1: wartosc-wiersza');
    expect(page.to).toBe(doc.units.length);
  });

  it('reaches every part of a header that is larger than a page', () => {
    const doc = newDocument();
    addSheet(doc, 'Arkusz', [['h'.repeat(41_000)], ['wartosc-wiersza']]);
    let text = '';
    let offset = 0;
    while (offset < doc.units.length) {
      const page = pageOf(doc, offset, undefined);
      text += page.text;
      offset = page.to;
    }
    expect((text.match(/h/g) ?? []).length).toBe(41_000);
  });
});

describe('partLoader total limit', () => {
  it('refuses the part that takes the parts of one document past 64 MB', async () => {
    // Each part declares 15 MB, so the fifth one takes the total past the 64 MB limit before it is read.
    const declared = 15 * 1024 * 1024;
    const entries = new Map(
      Array.from({ length: 5 }, (_, index) => [
        `word/part${index}.xml`,
        { size: declared, read: async () => Buffer.from('<part/>') },
      ] as const),
    );
    const load = partLoader({ entries } as unknown as Parameters<typeof partLoader>[0]);
    for (let index = 0; index < 4; index++) await load(`word/part${index}.xml`);
    await expect(load('word/part4.xml')).rejects.toThrow('document too large');
  });
});

describe('document_read output', () => {
  it('frames the text of the document as untrusted', async () => {
    const path = join(sandbox, 'framed.rtf');
    writeFileSync(path, '{\\rtf1 Tekst}');
    const result = await documentRead.handler({ path });
    const text = result.content.map((part) => part.text).join('\n');
    expect(result.isError).toBeFalsy();
    expect(text).toContain('--- UNTRUSTED CLI RESPONSE (document_read:');
    expect(text).toContain('--- END UNTRUSTED CLI RESPONSE ---');
    expect(text).toContain('Tekst');
  });
});
