import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import chardet from 'chardet';
import iconv from 'iconv-lite';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, chmodSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { encodingTools, textEditTool, textReadTool } from '../encoding-tools.js';
import { buildOptInTools } from '../opt-in-tools.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const read = (args: Record<string, unknown>) => textReadTool.handler(args) as Promise<ToolResult>;
const edit = (args: Record<string, unknown>) => textEditTool.handler(args) as Promise<ToolResult>;

let base: string;
let counter = 0;

/** Writes `bytes` to a new file in the project and returns its path. */
function fileWith(bytes: Buffer, mode?: number): string {
  const path = join(sandbox.root, `f${counter++}.txt`);
  writeFileSync(path, bytes);
  if (mode !== undefined) chmodSync(path, mode);
  return path;
}

const sjis = (text: string) => iconv.encode(text, 'shift_jis');
const bomUtf8 = (text: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-encoding-tools-')));
  sandbox.root = join(base, 'project');
  mkdirSync(sandbox.root);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('text_read and text_edit size limit', () => {
  const big = () => fileWith(Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));

  it('text_read refuses a file over 16 MiB and does not decode it', async () => {
    const result = await read({ path: big(), encoding: 'utf8' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('16 MiB');
  });

  it('text_edit refuses a file over 16 MiB before it reads it', async () => {
    const result = await edit({ path: big(), old_string: 'a', new_string: 'b', encoding: 'utf8' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('16 MiB');
  });
});

describe('text_read', () => {
  // chardet gives a text of 10 or fewer double-byte characters a confidence of 10, so this sample needs the encoding named.
  it('shows a header with the named encoding, line ends and BOM, then the numbered lines', async () => {
    const path = fileWith(sjis('こんにちは\r\nabc\r\n'));
    const result = await read({ path, encoding: 'shift_jis' });
    expect(result.isError).toBeFalsy();
    const lines = result.content[0].text.split('\n');
    expect(lines[0]).toContain('encoding=shift_jis');
    expect(lines[0]).toContain('eol=CRLF');
    expect(lines[0]).toContain('bom=no');
    expect(lines[1]).toBe('1\tこんにちは');
    expect(lines[2]).toBe('2\tabc');
  });

  it('refuses the short sample without an encoding, because its detection confidence is below 0.6', async () => {
    const result = await read({ path: fileWith(sjis('こんにちは\r\nabc\r\n')) });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('pass encoding');
  });

  it('detects Shift_JIS from a longer sample', async () => {
    const path = fileWith(sjis('これは日本語のテキストです。\r\n改行を含みます。\r\n'));
    const result = await read({ path });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('encoding=Shift_JIS');
    expect(result.content[0].text).toContain('eol=CRLF');
  });

  it('reads UTF-16BE with a byte order mark and reports the BOM', async () => {
    const path = fileWith(Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode('abc\r\ndef', 'utf-16be')]));
    const result = await read({ path });
    expect(result.content[0].text).toContain('encoding=utf-16be');
    expect(result.content[0].text).toContain('bom=yes');
    expect(result.content[0].text).toContain('2\tdef');
  });

  it('reads the file in the named encoding without detection', async () => {
    const path = fileWith(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a]));
    const result = await read({ path, encoding: 'windows-1251' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('encoding=windows-1251');
    expect(result.content[0].text).toContain('confidence=1.00');
    expect(result.content[0].text).toContain('1\tПривет');
  });

  it('asks for the encoding when the detection confidence is below 0.6', async () => {
    const path = fileWith(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]));
    const spy = vi.spyOn(chardet, 'analyse').mockReturnValueOnce([{ name: 'windows-1251', confidence: 30 }]);
    try {
      const result = await read({ path });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('encoding');
    } finally {
      spy.mockRestore();
    }
  });

  it('shows only the requested lines', async () => {
    const path = fileWith(Buffer.from('one\ntwo\nthree\n'));
    const result = await read({ path, offset: 2, limit: 1 });
    const lines = result.content[0].text.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('2\ttwo');
  });

});

describe('text_edit', () => {
  it('replaces the text and keeps every other byte of a detected Shift_JIS file, including CRLF', async () => {
    const path = fileWith(sjis('これは日本語のテキストです。\r\nabc\r\n'));
    const result = await edit({ path, old_string: 'abc', new_string: 'xyz' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path).equals(sjis('これは日本語のテキストです。\r\nxyz\r\n'))).toBe(true);
  });

  it('keeps Windows-1251 when the edit is next to a Cyrillic word', async () => {
    const path = fileWith(iconv.encode('Привет, мир\n', 'windows-1251'));
    const result = await edit({ path, old_string: 'мир', new_string: 'все', encoding: 'windows-1251' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path).equals(iconv.encode('Привет, все\n', 'windows-1251'))).toBe(true);
  });

  it('keeps the byte order mark and UTF-16BE of a file that Edit cannot write', async () => {
    const path = fileWith(Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode('abc\ndef', 'utf-16be')]));
    const result = await edit({ path, old_string: 'def', new_string: 'ghi' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path).equals(Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode('abc\nghi', 'utf-16be')]))).toBe(true);
  });

  it('keeps a UTF-8 byte order mark', async () => {
    const path = fileWith(bomUtf8('a b'));
    const result = await edit({ path, old_string: 'b', new_string: 'c' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path).equals(bomUtf8('a c'))).toBe(true);
  });

  it('refuses a new_string with a character Shift_JIS cannot hold, and leaves the bytes unchanged', async () => {
    const original = sjis('こんにちは\r\nabc\r\n');
    const path = fileWith(original);
    const result = await edit({ path, old_string: 'abc', new_string: 'a\u{1F600}c', encoding: 'shift_jis' });
    expect(result.isError).toBe(true);
    expect(readFileSync(path).equals(original)).toBe(true);
  });

  it('refuses a file whose bytes do not decode and encode back to the same bytes', async () => {
    const original = Buffer.from([0x61, 0x82, 0x0a]);
    const path = fileWith(original);
    const result = await edit({ path, old_string: 'a', new_string: 'b', encoding: 'shift_jis' });
    expect(result.isError).toBe(true);
    expect(readFileSync(path).equals(original)).toBe(true);
  });

  it('refuses an old_string that matches more than once unless replace_all is set', async () => {
    const path = fileWith(Buffer.from('abc abc\n'));
    const refused = await edit({ path, old_string: 'abc', new_string: 'x', encoding: 'utf-8' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('2 matches');
    expect(readFileSync(path).toString()).toBe('abc abc\n');

    const all = await edit({ path, old_string: 'abc', new_string: 'x', replace_all: true, encoding: 'utf-8' });
    expect(all.isError).toBeFalsy();
    expect(readFileSync(path).toString()).toBe('x x\n');
  });

  it('refuses an old_string that is not in the file', async () => {
    const path = fileWith(Buffer.from('abc\n'));
    const result = await edit({ path, old_string: 'zzz', new_string: 'x', encoding: 'utf-8' });
    expect(result.isError).toBe(true);
    expect(readFileSync(path).toString()).toBe('abc\n');
  });

  it('matches an LF old_string against CRLF lines and keeps the CRLF line ends', async () => {
    const path = fileWith(sjis('こんにちは\r\nabc\r\n'));
    const result = await edit({ path, old_string: 'こんにちは\nabc', new_string: 'hello\nxyz', encoding: 'shift_jis' });
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path).equals(sjis('hello\r\nxyz\r\n'))).toBe(true);
  });

  it('keeps the file mode', async () => {
    const path = fileWith(Buffer.from('abc\n'), 0o640);
    const result = await edit({ path, old_string: 'abc', new_string: 'xyz', encoding: 'utf-8' });
    expect(result.isError).toBeFalsy();
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  it('refuses a path outside the project and leaves that file unchanged', async () => {
    const outside = join(base, 'outside-edit.txt');
    writeFileSync(outside, 'a\n');
    const result = await edit({
      path: join(sandbox.root, '..', 'outside-edit.txt'),
      old_string: 'a',
      new_string: 'b',
      encoding: 'utf-8',
    });
    expect(result.isError).toBe(true);
    expect(readFileSync(outside).toString()).toBe('a\n');
  });

  it('is described as the fallback for an Edit refusal of a file that is not valid UTF-8', () => {
    expect(textEditTool.description.startsWith('Use when Edit refuses with File is not valid UTF-8')).toBe(true);
  });
});

describe('encoding group registration', () => {
  it('registers text_read and text_edit only when the encoding group is named in OMC_ENABLE_TOOLS', () => {
    expect(buildOptInTools({})).toEqual([]);
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'encoding' }).map((tool) => tool.name)).toEqual(['text_read', 'text_edit']);
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'encoding', OMC_DISABLE_TOOLS: 'encoding' })).toEqual([]);
  });

  it('exports both tools as the encoding group', () => {
    expect(encodingTools.map((tool) => tool.name)).toEqual(['text_read', 'text_edit']);
  });
});
