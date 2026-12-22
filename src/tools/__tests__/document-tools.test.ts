import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deflateRawSync } from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documentTools } from '../document-tools.js';
import { buildOptInTools } from '../opt-in-tools.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const documentRead = documentTools[0];

beforeAll(() => {
  // The tool worker bundle is rebuilt so that the inflate task of this checkout is the one that runs.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

// Created when the module loads: the tests below write their files while they are collected.
const sandbox = mkdtempSync(join(tmpdir(), 'omc-document-read-'));

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Builders: every test document is spelled out in the test, as in the archive_read tests.
// ---------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: string;
  /** The uncompressed size written in the central record; the real size when omitted. */
  declaredSize?: number;
}

/** A zip of deflated entries. Each entry gets a correct local header, so only the declared size can differ. */
function buildZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data, 'utf8');
    const stored = deflateRawSync(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.declaredSize ?? raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function writeFile(name: string, bytes: Buffer): string {
  const path = join(sandbox, name);
  writeFileSync(path, bytes);
  return path;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL_NS = `xmlns:r="${REL_TYPE}"`;

function rels(items: Array<{ id: string; type: string; target: string }>): string {
  const body = items
    .map((item) => `<Relationship Id="${item.id}" Type="${item.type}" Target="${item.target}"/>`)
    .join('');
  return `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`;
}

// Word
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function docxDocument(body: string): string {
  return `${XML_HEAD}<w:document ${W_NS}><w:body>${body}</w:body></w:document>`;
}

function docxPara(text: string, style?: string): string {
  const props = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${props}<w:r><w:t>${text}</w:t></w:r></w:p>`;
}

function docxTable(rows: string[][]): string {
  const cell = (text: string): string => `<w:tc>${docxPara(text)}</w:tc>`;
  return `<w:tbl>${rows.map((cells) => `<w:tr>${cells.map(cell).join('')}</w:tr>`).join('')}</w:tbl>`;
}

// Excel
const SS_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

// PowerPoint
const P_NS = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const A_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';

function slideXml(text: string): string {
  return `${XML_HEAD}<p:sld ${P_NS} ${A_NS}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
}

function notesXml(text: string): string {
  return `${XML_HEAD}<p:notes ${P_NS} ${A_NS}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
}

async function readTool(
  path: string,
  args: { offset?: number; limit?: number } = {},
): Promise<{ text: string; isError: boolean }> {
  const result = await documentRead.handler({ path, ...args });
  return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true };
}

// ---------------------------------------------------------------------------

describe('document_read on docx files', () => {
  it('turns Heading1 and Heading2 paragraphs into Markdown headings', async () => {
    const path = writeFile(
      'headings.docx',
      buildZip([
        {
          name: 'word/document.xml',
          data: docxDocument(docxPara('Title', 'Heading1') + docxPara('Sub', 'Heading2') + docxPara('Body text')),
        },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('\n# Title\n');
    expect(result.text).toContain('\n## Sub\n');
    expect(result.text).toContain('Body text');
  });

  it('writes a table as a Markdown table with its first row as the header', async () => {
    const path = writeFile(
      'table.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(docxTable([['a', 'b'], ['c', 'd']])) }]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| a | b |\n| --- | --- |\n| c | d |');
  });

  it('pages a long docx table by row, so that the last row is reachable with an offset', async () => {
    const rows = [['name', 'note'], ...Array.from({ length: 300 }, (_, index) => [`row-${index + 1}`, 'x'.repeat(400)])];
    const path = writeFile(
      'long-table.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(docxTable(rows)) }]),
    );
    const seen: string[] = [];
    let offset = 0;
    for (let page = 0; page < 400; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      seen.push(...[...result.text.matchAll(/\| (row-\d+) \|/g)].map((match) => match[1]));
      if (result.text.includes('| row-')) expect(result.text).toContain('| name | note |\n| --- | --- |');
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(seen).toEqual(rows.slice(1).map((row) => row[0]));
  });

  it('refuses a .docx file that has no word/document.xml part', async () => {
    const path = writeFile(
      'not-word.docx',
      buildZip([{ name: 'xl/workbook.xml', data: `${XML_HEAD}<workbook/>` }]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('word/document.xml');
  });

  it('splits a paragraph larger than a page into units, so that every part of it has an offset', async () => {
    const path = writeFile(
      'huge-paragraph.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(docxPara(`${'x'.repeat(45 * 1024)}END`) + docxPara('Short paragraph')) }]),
    );
    const first = await readTool(path);
    expect(first.isError).toBe(false);
    expect(Buffer.byteLength(first.text)).toBeLessThan(40 * 1024);
    expect(first.text).toContain('next_offset: 1');
    let text = '';
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      text += result.text;
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(text).toContain('xEND');
    expect(text).toContain('Short paragraph');
    expect(text).not.toContain('[unit cut');
  });

  it('cuts a page at 40 KB and gives the offset of the next unit', async () => {
    const paragraphs = Array.from({ length: 2000 }, (_, index) => docxPara(`Line ${index} ${'x'.repeat(40)}`));
    const path = writeFile(
      'long.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(paragraphs.join('')) }]),
    );
    const first = await readTool(path);
    expect(first.isError).toBe(false);
    expect(Buffer.byteLength(first.text)).toBeLessThan(40 * 1024);
    const next = /next_offset: (\d+)/.exec(first.text);
    expect(next).not.toBeNull();
    const second = await readTool(path, { offset: Number(next?.[1]) });
    expect(second.text).toContain(`Line ${next?.[1]} ${'x'.repeat(40)}`);
  });
});

describe('document_read on xlsx files', () => {
  it('writes each sheet as a table, with shared strings and numbers as cell values', async () => {
    const workbook = `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const sheet = `${XML_HEAD}<worksheet ${SS_NS}><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" t="s"><v>0</v></c></row></sheetData></worksheet>`;
    const shared = `${XML_HEAD}<sst ${SS_NS}><si><t>x</t></si></sst>`;
    const path = writeFile(
      'sheet.xlsx',
      buildZip([
        { name: 'xl/workbook.xml', data: workbook },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
        },
        { name: 'xl/worksheets/sheet1.xml', data: sheet },
        { name: 'xl/sharedStrings.xml', data: shared },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('## Data');
    expect(result.text).toContain('| 1 | x |');
  });
});

describe('document_read on pptx files', () => {
  it('writes each slide as a section, with the notes of the slide after its text', async () => {
    const presentation = `${XML_HEAD}<p:presentation ${P_NS} ${REL_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`;
    const path = writeFile(
      'deck.pptx',
      buildZip([
        { name: 'ppt/presentation.xml', data: presentation },
        {
          name: 'ppt/_rels/presentation.xml.rels',
          data: rels([
            { id: 'rId1', type: `${REL_TYPE}/slide`, target: 'slides/slide1.xml' },
            { id: 'rId2', type: `${REL_TYPE}/slide`, target: 'slides/slide2.xml' },
          ]),
        },
        { name: 'ppt/slides/slide1.xml', data: slideXml('First') },
        {
          name: 'ppt/slides/_rels/slide1.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/notesSlide`, target: '../notesSlides/notesSlide1.xml' }]),
        },
        { name: 'ppt/notesSlides/notesSlide1.xml', data: notesXml('Speaker note') },
        { name: 'ppt/slides/slide2.xml', data: slideXml('Second') },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('## Slide 1');
    expect(result.text).toContain('## Slide 2');
    expect(result.text.indexOf('## Slide 1')).toBeLessThan(result.text.indexOf('## Slide 2'));
    expect(result.text).toContain('First');
    expect(result.text).toContain('Notes:\nSpeaker note');
    expect(result.text).toContain('Second');
  });
});

describe('document_read on docx files: styles, tabs, breaks and alternate content', () => {
  it('reads a built-in heading under its localized style id, by the English style name', async () => {
    // Word keeps the English name "heading 1" for the built-in styles in every language; the id is the localized one.
    const styles = `${XML_HEAD}<w:styles ${W_NS}>`
      + '<w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Nagwek2"><w:name w:val="heading 2"/></w:style>'
      + '</w:styles>';
    const path = writeFile(
      'localized.docx',
      buildZip([
        {
          name: 'word/document.xml',
          data: docxDocument(docxPara('Titel', 'berschrift1') + docxPara('Podtytuł', 'Nagwek2') + docxPara('Tekst')),
        },
        { name: 'word/styles.xml', data: styles },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('\n# Titel\n');
    expect(result.text).toContain('\n## Podtytuł\n');
    expect(result.text).toContain('Tekst');
  });

  it('reads a style with an outline level as a heading of that level', async () => {
    const styles = `${XML_HEAD}<w:styles ${W_NS}>`
      + '<w:style w:type="paragraph" w:styleId="Kapitel"><w:name w:val="Kapitel"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style>'
      + '</w:styles>';
    const path = writeFile(
      'outline.docx',
      buildZip([
        { name: 'word/document.xml', data: docxDocument(docxPara('Rozdział', 'Kapitel')) },
        { name: 'word/styles.xml', data: styles },
      ]),
    );
    const result = await readTool(path);
    expect(result.text).toContain('\n### Rozdział\n');
  });

  it('writes a tab and a line break inside a run as a space', async () => {
    const row = '<w:p><w:r><w:t>Name</w:t><w:tab/><w:t>Value</w:t></w:r><w:r><w:br/><w:t>Next</w:t></w:r></w:p>';
    const path = writeFile('tabs.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(row) }]));
    const result = await readTool(path);
    expect(result.text).toContain('Name Value Next');
  });

  it('reads the Choice of an AlternateContent block once, and not its Fallback', async () => {
    const boxed = '<w:p><mc:AlternateContent><mc:Choice Requires="wps"><w:r><w:t>Boxed text</w:t></w:r></mc:Choice>'
      + '<mc:Fallback><w:r><w:t>Boxed text</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>';
    const document = `${XML_HEAD}<w:document ${W_NS} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>${boxed}</w:body></w:document>`;
    const path = writeFile('boxed.docx', buildZip([{ name: 'word/document.xml', data: document }]));
    const result = await readTool(path);
    expect(result.text.split('Boxed text').length - 1).toBe(1);
  });

  const MC_NS = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';

  it('reads the paragraphs under a body-level customXml block, in order', async () => {
    const body = '<w:customXml w:uri="http://www.contoso.com/2006/invoice" w:element="invoice">'
      + '<w:p><w:r><w:t>This is an invoice.</w:t></w:r></w:p><w:p><w:r><w:t>Tristan Davis</w:t></w:r></w:p></w:customXml>'
      + '<w:p><w:r><w:t>After</w:t></w:r></w:p>';
    const path = writeFile('custom-xml.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(body) }]));
    const result = await readTool(path);
    expect(result.text).toContain('This is an invoice.\n\nTristan Davis\n\nAfter');
  });

  it('reads a body-level AlternateContent block once, from its Choice', async () => {
    const control = (text: string): string => `<w:sdt><w:sdtContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:sdtContent></w:sdt>`;
    const body = `<mc:AlternateContent><mc:Choice Requires="w14">${control('Controlled')}</mc:Choice>`
      + `<mc:Fallback>${control('Controlled')}</mc:Fallback></mc:AlternateContent>`;
    const document = `${XML_HEAD}<w:document ${W_NS} ${MC_NS}><w:body>${body}</w:body></w:document>`;
    const path = writeFile('body-alt.docx', buildZip([{ name: 'word/document.xml', data: document }]));
    const result = await readTool(path);
    expect(result.text.split('Controlled').length - 1).toBe(1);
  });

  it('reads the text of a tracked move once, from its destination', async () => {
    const paragraph = '<w:p><w:moveToRangeStart w:id="0" w:name="move1"/>'
      + '<w:moveTo w:id="1" w:author="A" w:date="2024-01-01T00:00:00Z"><w:r><w:t>New place</w:t></w:r></w:moveTo>'
      + '<w:moveToRangeEnd w:id="0"/><w:r><w:t xml:space="preserve"> Some text.</w:t></w:r><w:moveFromRangeStart w:id="2" w:name="move1"/>'
      + '<w:moveFrom w:id="3" w:author="A" w:date="2024-01-01T00:00:00Z"><w:r><w:t>Old place</w:t></w:r></w:moveFrom>'
      + '<w:moveFromRangeEnd w:id="2"/></w:p>';
    const path = writeFile('moved.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(paragraph) }]));
    const result = await readTool(path);
    expect(result.text.split('New place').length - 1).toBe(1);
    expect(result.text).not.toContain('Old place');
  });

  it('does not read the non-breaking hyphen, tab or break of a deleted run', async () => {
    const body = '<w:p><w:r><w:t>foo</w:t></w:r>'
      + '<w:del w:id="4" w:author="A" w:date="2024-01-01T00:00:00Z"><w:r><w:noBreakHyphen/><w:tab/><w:delText>gone</w:delText></w:r></w:del>'
      + '<w:r><w:t>bar</w:t></w:r></w:p>';
    const path = writeFile('deleted.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(body) }]));
    const result = await readTool(path);
    expect(result.text).toContain('foobar');
  });

  it('does not glue the text around a positional tab, a non-breaking hyphen or a carriage return', async () => {
    const body = '<w:p><w:r><w:t>Chapter 1</w:t></w:r><w:r><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="dot"/></w:r><w:r><w:t>3</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t>well</w:t><w:noBreakHyphen/><w:t>known</w:t></w:r></w:p>'
      + '<w:p><w:r><w:t>A</w:t><w:cr/><w:t>B</w:t></w:r></w:p>';
    const path = writeFile('glue.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(body) }]));
    const result = await readTool(path);
    expect(result.text).toContain('Chapter 1 3');
    expect(result.text).toContain('well-known');
    expect(result.text).toContain('A B');
  });
});

describe('document_read on pptx files: breaks and alternate content', () => {
  it('writes a soft line break as a space, and reads an AlternateContent text box once', async () => {
    const slide = `${XML_HEAD}<p:sld ${P_NS} ${A_NS} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><p:cSld><p:spTree>`
      + '<p:sp><p:txBody><a:p><a:r><a:t>Line one</a:t></a:r><a:br/><a:r><a:t>Line two</a:t></a:r></a:p></p:txBody></p:sp>'
      + '<mc:AlternateContent><mc:Choice Requires="a14"><p:sp><p:txBody><a:p><a:r><a:t>Text box</a:t></a:r></a:p></p:txBody></p:sp></mc:Choice>'
      + '<mc:Fallback><p:sp><p:txBody><a:p><a:r><a:t>Text box</a:t></a:r></a:p></p:txBody></p:sp></mc:Fallback></mc:AlternateContent>'
      + '</p:spTree></p:cSld></p:sld>';
    const presentation = `${XML_HEAD}<p:presentation ${P_NS} ${REL_NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`;
    const path = writeFile(
      'breaks.pptx',
      buildZip([
        { name: 'ppt/presentation.xml', data: presentation },
        {
          name: 'ppt/_rels/presentation.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/slide`, target: 'slides/slide1.xml' }]),
        },
        { name: 'ppt/slides/slide1.xml', data: slide },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Line one Line two');
    expect(result.text.split('Text box').length - 1).toBe(1);
  });
});

describe('document_read on xlsx files: sheets with sparse cells', () => {
  const sheetWorkbook = (sheet: string, shared: string): ZipEntry[] => [
    { name: 'xl/workbook.xml', data: `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
    },
    { name: 'xl/worksheets/sheet1.xml', data: `${XML_HEAD}<worksheet ${SS_NS}><sheetData>${sheet}</sheetData></worksheet>` },
    { name: 'xl/sharedStrings.xml', data: `${XML_HEAD}<sst ${SS_NS}>${shared}</sst>` },
  ];

  it('leaves a styled empty cell far to the right out of the table', async () => {
    const path = writeFile(
      'styled.xlsx',
      buildZip(sheetWorkbook(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="XFD1" s="1"/></row><row r="2"><c r="A2"><v>2</v></c></row>',
        '<si><t>x</t></si>',
      )),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| x |\n| --- |\n| 2 |');
  });

  it('pages a table that is over 64 KB: the first page is under 40 KB and names the next offset', async () => {
    const long = 'x'.repeat(100);
    const rows: string[] = [];
    for (let n = 1; n <= 2000; n++) rows.push(`<row r="${n}"><c r="A${n}" t="s"><v>0</v></c></row>`);
    const path = writeFile('long.xlsx', buildZip(sheetWorkbook(rows.join(''), `<si><t>${long}</t></si>`)));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(Buffer.byteLength(result.text)).toBeLessThan(40 * 1024);
    expect(result.text).toContain('next_offset:');
  });

  it('keeps the columns of a row whose first, middle or last cell is empty', async () => {
    const path = writeFile(
      'gaps.xlsx',
      buildZip(sheetWorkbook(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="B2" t="s"><v>0</v></c></row>',
        '<si><t>a</t></si><si><t>c</t></si>',
      )),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| a |  | c |\n| --- | --- | --- |\n|  | a |  |');
  });

  it('writes a header wider than 1024 columns as a list, because a value sits far to the right', async () => {
    const path = writeFile(
      'far.xlsx',
      buildZip(sheetWorkbook('<row r="1"><c r="A1"><v>1</v></c><c r="XFD1"><v>1</v></c></row>', '')),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('- column 16384: 1');
    expect(result.text).not.toContain('| --- |');
    expect(Buffer.byteLength(result.text)).toBeLessThan(40 * 1024);
  });
});

describe('document_read limits and formats', () => {
  it('refuses a part that declares 300 MB before it is read', async () => {
    const path = writeFile(
      'bomb.docx',
      buildZip([
        {
          name: 'word/document.xml',
          data: docxDocument(docxPara('small')),
          declaredSize: 300 * 1024 * 1024,
        },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('entry too large');
  });

  it('refuses a file whose extension is not a supported document format', async () => {
    const path = writeFile('notes.pdf', buildZip([{ name: 'content.xml', data: '<x/>' }]));
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Unsupported document format');
  });

  it('refuses a file over 50 MB before it reads it', async () => {
    const path = writeFile('huge.docx', Buffer.alloc(0));
    truncateSync(path, 51 * 1024 * 1024);
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('too large');
  });

  it('refuses an offset past the last unit', async () => {
    const path = writeFile('short.docx', buildZip([{ name: 'word/document.xml', data: docxDocument(docxPara('one')) }]));
    const result = await readTool(path, { offset: 5 });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('past the end');
  });
});

// ---------------------------------------------------------------------------
// OpenDocument, epub, RTF and legacy builders
// ---------------------------------------------------------------------------

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

function odfContent(body: string): string {
  return `${XML_HEAD}<office:document-content ${ODF_NS}><office:body>${body}</office:body></office:document-content>`;
}

function xhtml(body: string): string {
  return `${XML_HEAD}<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Book</title></head><body>${body}</body></html>`;
}

const OPF_NS = 'xmlns="http://www.idpf.org/2007/opf"';

/** A worksheet of `count` rows, each with one text cell `row-N`. Row 1 is the header of the table. */
function xlsxWithRows(count: number): Buffer {
  const rows = Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    return `<row r="${n}"><c r="A${n}" t="inlineStr"><is><t>row-${n}</t></is></c></row>`;
  }).join('');
  return buildZip([
    {
      name: 'xl/workbook.xml',
      data: `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
    },
    { name: 'xl/worksheets/sheet1.xml', data: `${XML_HEAD}<worksheet ${SS_NS}><sheetData>${rows}</sheetData></worksheet>` },
  ]);
}

/** A shell script named soffice: it copies `prepared` to the --outdir directory, named after the input file. */
function fakeSoffice(prepared: string): string {
  return `#!/bin/sh
outdir=""
input=""
while [ $# -gt 0 ]; do
  case "$1" in
    --outdir) outdir="$2"; shift 2 ;;
    --convert-to) shift 2 ;;
    --*) shift ;;
    *) input="$1"; shift ;;
  esac
done
base=$(basename "$input")
base="\${base%.*}"
cp "${prepared}" "$outdir/$base.docx"
`;
}

// ---------------------------------------------------------------------------

describe('document_read on OpenDocument files', () => {
  it('reads an odt paragraph and leaves the phonetic ruby annotation out', async () => {
    const content = odfContent(
      '<office:text><text:p>Akapit <text:ruby><text:ruby-base>東京</text:ruby-base><text:ruby-text>トウキョウ</text:ruby-text></text:ruby></text:p></office:text>',
    );
    const path = writeFile('letter.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Akapit 東京');
    expect(result.text).not.toContain('トウキョウ');
  });

  it('leaves the paragraphs of a tracked deletion out', async () => {
    const content = odfContent(
      '<office:text><text:tracked-changes><text:changed-region><text:deletion><text:p>Deleted clause</text:p></text:deletion></text:changed-region></text:tracked-changes><text:p>Kept clause</text:p></office:text>',
    );
    const path = writeFile('tracked.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.text).toContain('Kept clause');
    expect(result.text).not.toContain('Deleted clause');
  });

  it('reads the text of an odt body that follows automatic styles with a number format', async () => {
    const content = `${XML_HEAD}<office:document-content ${ODF_NS}>`
      + '<office:automatic-styles><number:date-style style:name="N1"><number:text>Styl</number:text></number:date-style></office:automatic-styles>'
      + '<office:body><office:text><text:p>Kept text</text:p></office:text></office:body></office:document-content>';
    const path = writeFile('styled.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Kept text');
    expect(result.text).not.toContain('Styl');
  });

  it('leaves the comments of a paragraph out of its text', async () => {
    const content = odfContent(
      '<office:text><text:p>Akapit <office:annotation><dc:creator>Autor</dc:creator><dc:date>2026-12-22</dc:date><text:p>Komentarz</text:p></office:annotation>tekst zdania</text:p></office:text>',
    );
    const path = writeFile('comment.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Akapit tekst zdania');
    expect(result.text).not.toContain('Komentarz');
  });

  it('leaves the comments of a cell out of its value', async () => {
    const content = odfContent(
      '<office:spreadsheet><table:table table:name="K"><table:table-row><table:table-cell><text:p>Wartosc</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="float" office:value="1200"><office:annotation><text:p>uwaga autora</text:p></office:annotation><text:p>1200</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>',
    );
    const path = writeFile('comment.ods', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| 1200 |');
    expect(result.text).not.toContain('uwaga');
  });

  it('pages a long odt table by row, so that the last row is reachable with an offset', async () => {
    const cells = (name: string, note: string): string =>
      `<table:table-row><table:table-cell><text:p>${name}</text:p></table:table-cell><table:table-cell><text:p>${note}</text:p></table:table-cell></table:table-row>`;
    const names = Array.from({ length: 300 }, (_, index) => `row-${index + 1}`);
    const body = names.map((name) => cells(name, 'x'.repeat(400))).join('');
    const content = odfContent(`<office:text><table:table table:name="T">${cells('name', 'note')}${body}</table:table></office:text>`);
    const path = writeFile('long-table.odt', buildZip([{ name: 'content.xml', data: content }]));
    const seen: string[] = [];
    let offset = 0;
    for (let page = 0; page < 400; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      seen.push(...[...result.text.matchAll(/\| (row-\d+) \|/g)].map((match) => match[1]));
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(seen).toEqual(names);
  });

  it('reads a row larger than a page as a list of its cells, and the rows after it stay reachable', async () => {
    const row = (text: string): string => `<table:table-row><table:table-cell><text:p>${text}</text:p></table:table-cell></table:table-row>`;
    const content = odfContent(`<office:text><table:table table:name="T">${row('name')}${row(`${'y'.repeat(60 * 1024)}END`)}${row('after')}</table:table></office:text>`);
    const path = writeFile('big-row.odt', buildZip([{ name: 'content.xml', data: content }]));
    let text = '';
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      text += result.text;
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(text).toContain('- column 1: yyy');
    expect(text).toContain('END');
    expect(text).toContain('| after |');
    expect(text).not.toContain('is larger than a page');
  });

  it('writes a row wider than 1024 columns as a list, so that the rows after it stay reachable', async () => {
    const wide = '<table:table-row><table:table-cell><text:p>row-3</text:p></table:table-cell><table:table-cell table:number-columns-repeated="6999"/><table:table-cell><text:p>far</text:p></table:table-cell></table:table-row>';
    const content = odfContent(
      '<office:spreadsheet><table:table table:name="T"><table:table-row><table:table-cell><text:p>name</text:p></table:table-cell><table:table-cell><text:p>value</text:p></table:table-cell></table:table-row>'
        + '<table:table-row><table:table-cell><text:p>row-2</text:p></table:table-cell></table:table-row>'
        + wide
        + '<table:table-row><table:table-cell><text:p>row-4</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>',
    );
    const path = writeFile('wide-row.ods', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path, { offset: 2 });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('- column 7001: far');
    expect(result.text).toContain('| row-4 |');
  });

  it('splits a row wider than 1024 columns that is larger than a page, so that every cell of it has an offset', async () => {
    const wide = `<table:table-row><table:table-cell><text:p>row-3</text:p></table:table-cell><table:table-cell><text:p>${'z'.repeat(60 * 1024)}END</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1100"/><table:table-cell><text:p>far</text:p></table:table-cell></table:table-row>`;
    const content = odfContent(
      `<office:spreadsheet><table:table table:name="T"><table:table-row><table:table-cell><text:p>name</text:p></table:table-cell></table:table-row>${wide}<table:table-row><table:table-cell><text:p>after</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>`,
    );
    const path = writeFile('wide-big-row.ods', buildZip([{ name: 'content.xml', data: content }]));
    let text = '';
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      text += result.text;
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(text).toContain('- column 2: zzz');
    expect(text).toContain('END');
    expect(text).toContain('- column 1103: far');
    expect(text).toContain('| after |');
  });

  it('counts the cells of an ods sheet as its rows times its widest row', async () => {
    const wide = '<table:table-row><table:table-cell table:number-columns-repeated="7000"><text:p>x</text:p></table:table-cell></table:table-row>';
    const tall = '<table:table-row table:number-rows-repeated="150000"><table:table-cell><text:p>y</text:p></table:table-cell></table:table-row>';
    const content = odfContent(`<office:spreadsheet><table:table table:name="T">${wide}${tall}</table:table></office:spreadsheet>`);
    const path = writeFile('tall.ods', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('cells');
  });

  it('writes a footnote in brackets after its mark, and each paragraph of a frame on a line of its own', async () => {
    const content = odfContent(
      '<office:text><text:p>Umowa<text:note text:id="ftn1"><text:note-citation>1</text:note-citation><text:note-body><text:p>Treść przypisu</text:p></text:note-body></text:note> dalej'
        + '<draw:frame><draw:text-box><text:p>Ramka A</text:p><text:p>Ramka B</text:p></draw:text-box></draw:frame></text:p></office:text>',
    );
    const path = writeFile('notes.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Umowa1 [Treść przypisu] dalej');
    expect(result.text).toContain('Ramka A\nRamka B');
  });

  it('refuses an odt table with more cells than the document limit, instead of building it', async () => {
    const content = odfContent(
      '<office:text><table:table table:name="T"><table:table-row table:number-rows-repeated="2000"><table:table-cell table:number-columns-repeated="1000"><text:p>x</text:p></table:table-cell></table:table-row></table:table></office:text>',
    );
    const path = writeFile('wide.odt', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(true);
  });

  it('writes each sheet of an ods file as a table under its name', async () => {
    const content = odfContent(
      '<office:spreadsheet><table:table table:name="Dane"><table:table-row><table:table-cell><text:p>Nazwa</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="float" office:value="3.5"><text:p>3.5</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>',
    );
    const path = writeFile('dane.ods', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('## Dane');
    expect(result.text).toContain('| Nazwa |\n| --- |\n| 3.5 |');
  });

  it('writes each slide of an odp file as a section, with the notes after its text', async () => {
    const content = odfContent(
      '<office:presentation><draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Slajd tekst</text:p></draw:text-box></draw:frame><presentation:notes><draw:frame><draw:text-box><text:p>Notatka</text:p></draw:text-box></draw:frame></presentation:notes></draw:page></office:presentation>',
    );
    const path = writeFile('deck.odp', buildZip([{ name: 'content.xml', data: content }]));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('## Slide 1');
    expect(result.text).toContain('Slajd tekst');
    expect(result.text).toContain('## Slide 1\n\nSlajd tekst\n\nNotes:\nNotatka');
    expect(result.text.split('Notatka')).toHaveLength(2);
  });

  it('refuses an odt package that has no content.xml', async () => {
    const path = writeFile('broken.odt', buildZip([{ name: 'styles.xml', data: '<x/>' }]));
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('content.xml');
  });
});

describe('document_read on epub files', () => {
  it('reads the chapters in spine order, whatever the order of the files in the package', async () => {
    const container = `${XML_HEAD}<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `${XML_HEAD}<package ${OPF_NS} version="3.0"><manifest><item id="first" href="one.xhtml" media-type="application/xhtml+xml"/><item id="second" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="second"/><itemref idref="first"/></spine></package>`;
    const path = writeFile(
      'book.epub',
      buildZip([
        { name: 'META-INF/container.xml', data: container },
        { name: 'OEBPS/content.opf', data: opf },
        { name: 'OEBPS/one.xhtml', data: xhtml('<h1>One</h1><p>First chapter text</p>') },
        { name: 'OEBPS/two.xhtml', data: xhtml('<p>Second chapter text</p>') },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('First chapter text');
    expect(result.text).toContain('Second chapter text');
    expect(result.text.indexOf('Second chapter text')).toBeLessThan(result.text.indexOf('First chapter text'));
  });

  /** An epub of one chapter, whose body is `chapter`. */
  function epubOf(name: string, chapter: string): string {
    const container = `${XML_HEAD}<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `${XML_HEAD}<package ${OPF_NS} version="3.0"><manifest><item id="ch" href="ch.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>`;
    return writeFile(
      name,
      buildZip([
        { name: 'META-INF/container.xml', data: container },
        { name: 'OEBPS/content.opf', data: opf },
        { name: 'OEBPS/ch.xhtml', data: chapter },
      ]),
    );
  }

  it('keeps the headings, the paragraphs and the cells of main, figure and a table with tbody', async () => {
    const chapter = xhtml(
      '<main><h1>Titel</h1><p>Pierwszy</p><p>Drugi</p></main><figure><img src="x.png" alt=""/><figcaption>Podpis</figcaption></figure>'
        + '<table><thead><tr><th>Nazwa</th><th>Wiek</th></tr></thead><tbody><tr><td>Anna</td><td>4</td></tr></tbody></table>',
    );
    const result = await readTool(epubOf('layout.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('# Titel');
    expect(result.text).toContain('Pierwszy\n\nDrugi');
    expect(result.text).toContain('Podpis');
    expect(result.text).toContain('| Nazwa | Wiek |\n| --- | --- |\n| Anna | 4 |');
  });

  it('keeps the line break of a body and the white space of a preformatted block', async () => {
    const result = await readTool(epubOf('code.epub', xhtml('pierwsza<br/>druga<pre>def f():\n    return 1</pre>')));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('pierwsza\ndruga');
    expect(result.text).toContain('def f():\n    return 1');
  });

  it('splits a long block into units, so that every part of it has an offset', async () => {
    const path = epubOf('long.epub', xhtml(`<p>${'word '.repeat(12000)}END</p>`));
    let text = '';
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      text += result.text;
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(text).toContain('END');
    expect(text).not.toContain('[unit cut');
  });

  it('reads the paragraphs of a layout table cell by cell, so that each has an offset', async () => {
    const paragraphs = Array.from({ length: 100 }, (_, n) => `<p>Akapit ${n} ${'x'.repeat(600)}</p>`).join('');
    const path = epubOf('layout-cells.epub', xhtml(`<table><tr><td>${paragraphs}</td></tr></table>`));
    const first = await readTool(path, { offset: 1 });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('Akapit 0 ');
    expect(first.text).toContain('\n\nAkapit 1 ');
    const seen: string[] = [];
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const result = await readTool(path, { offset });
      expect(result.isError).toBe(false);
      seen.push(...[...result.text.matchAll(/Akapit (\d+) /g)].map((match) => match[1]));
      const next = /next_offset: (\d+)/.exec(result.text);
      if (next === null) break;
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 100 }, (_, n) => String(n)));
  });

  it('keeps a data table whose cells hold a paragraph as a table, and an empty cell keeps its column', async () => {
    const chapter = xhtml('<table><tr><th>Dawka</th><th>Lek</th></tr><tr><td><p>200</p></td><td></td></tr><tr><td><p>5</p></td><td><p>Ibuprofen</p></td></tr></table>');
    const result = await readTool(epubOf('data-cells.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Dawka | Lek |\n| --- | --- |\n| 200 |  |\n| 5 | Ibuprofen |');
  });

  it('keeps a data table whose cell holds a div as a table, and an empty cell keeps its column', async () => {
    const chapter = xhtml('<table><tr><th>Dawka</th><th>Lek</th></tr><tr><td><div>200</div></td><td></td></tr></table>');
    const result = await readTool(epubOf('data-div.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Dawka | Lek |\n| --- | --- |\n| 200 |  |');
  });

  it('keeps a data table whose cell holds two paragraphs as a table, with both in one cell', async () => {
    const chapter = xhtml('<table><tr><th>Dawka</th><th>Lek</th></tr><tr><td><p>200</p><p>mg</p></td><td>Ibuprofen</td></tr></table>');
    const result = await readTool(epubOf('data-two-paragraphs.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Dawka | Lek |\n| --- | --- |\n| 200 mg | Ibuprofen |');
  });

  it('keeps a data table whose cell holds a list as a table, with the items in one cell', async () => {
    const chapter = xhtml('<table><tr><th>Dawka</th><th>Lek</th></tr><tr><td><ul><li>200</li><li>400</li></ul></td><td>Ibuprofen</td></tr></table>');
    const result = await readTool(epubOf('data-list.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Dawka | Lek |\n| --- | --- |\n| 200 400 | Ibuprofen |');
  });

  it('keeps the line breaks and indentation of preformatted blocks in the cells of a table, as a layout table', async () => {
    const chapter = xhtml('<table><tr><td><pre>1\n2</pre></td><td><pre>def f():\n    return 1</pre></td></tr></table>');
    const result = await readTool(epubOf('listing.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('1\n2');
    expect(result.text).toContain('def f():\n    return 1');
    expect(result.text).not.toContain('|');
  });

  it('places a cell that a rowspan covers in the next row as an empty cell, under its own column', async () => {
    const chapter = xhtml('<table><tr><th>Lek</th><th>Grupa</th><th>Dawka</th></tr><tr><td rowspan="2"><p>Ibuprofen</p><p>tabl.</p></td><td>dorośli</td><td>400</td></tr><tr><td>dzieci</td><td>200</td></tr></table>');
    const result = await readTool(epubOf('rowspan.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Lek | Grupa | Dawka |');
    expect(result.text).toContain('| dorośli | 400 |');
    expect(result.text).toContain('|  | dzieci | 200 |');
  });

  it('ends a rowspan of 0 at the end of its row group, and a rowspan does not go into the next group', async () => {
    const chapter = xhtml('<table><thead><tr><th>Lek</th><th>Dawka</th></tr></thead><tbody><tr><td rowspan="0">Ibuprofen</td><td>200</td></tr><tr><td>400</td></tr></tbody><tfoot><tr><td>Suma</td><td>600</td></tr></tfoot></table>');
    const result = await readTool(epubOf('rowspan-group.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Ibuprofen | 200 |\n|  | 400 |\n| Suma | 600 |');
  });

  it('lays a colspan in a header over the columns it spans, and the cells after it on the columns after that', async () => {
    const chapter = xhtml('<table><tr><th colspan="2">Dawka</th><th>Lek</th></tr><tr><td>200</td><td>mg</td><td>Ibuprofen</td></tr></table>');
    const result = await readTool(epubOf('colspan.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Dawka |  | Lek |\n| --- | --- | --- |\n| 200 | mg | Ibuprofen |');
  });

  it('reads a colspan or rowspan that is not a whole number from 1 as 1', async () => {
    const chapter = xhtml('<table><tr><th colspan="0">Lek</th><th colspan="2x">Dawka</th></tr><tr><td>Ibuprofen</td><td>200</td></tr></table>');
    const result = await readTool(epubOf('spans-invalid.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Lek | Dawka |\n| --- | --- |\n| Ibuprofen | 200 |');
  });

  it('cuts a colspan that is far too large at the grid limit, and keeps the cell after it', async () => {
    const chapter = xhtml('<table><tr><th colspan="100000">Lek</th><th>Dawka</th></tr><tr><td>Ibuprofen</td><td>200</td></tr></table>');
    const result = await readTool(epubOf('spans-huge.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('- column 1: Lek');
    expect(result.text).toContain('- column 1025: Dawka');
  });

  it('writes no field after the last cell with text of a row, and refuses the tables of a document over the field budget', async () => {
    const trailing = xhtml('<table><tr><th>Lek</th><th>Dawka</th></tr><tr><td colspan="1024">x</td></tr></table>');
    const padded = await readTool(epubOf('colspan-trailing.epub', trailing));
    expect(padded.isError).toBe(false);
    expect(padded.text).toContain('| Lek | Dawka |\n| --- | --- |\n| x |  |');

    const header = '<tr><th colspan="1024" rowspan="0">Lek</th><th>Dawka</th></tr>';
    const empty = await readTool(epubOf('grid-empty.epub', xhtml(`<table>${header}${'<tr><td></td></tr>'.repeat(1000)}</table>`)));
    expect(empty.isError).toBe(false);

    const filled = await readTool(epubOf('grid-filled.epub', xhtml(`<table>${header}${'<tr><td>x</td></tr>'.repeat(1000)}</table>`)));
    expect(filled.isError).toBe(true);
    expect(filled.text).toContain('more than 1000000 fields');
  });

  it('keeps a span that a later row overlaps from ending early, so that a cell after it stays in its column', async () => {
    const chapter = xhtml('<table><tr><th>H1</th><th>H2</th><th>H3</th></tr><tr><td>A</td><td rowspan="3">B</td><td>c</td></tr><tr><td colspan="3">X</td></tr><tr><td>a</td><td>c</td></tr></table>');
    const result = await readTool(epubOf('overlap.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| a |  | c |');
  });

  it('reads the rows of a row group nested in another row group', async () => {
    const chapter = xhtml('<table><tr><th>Lek</th><th>Dawka</th></tr><tbody><tbody><tr><td>Ibuprofen</td><td>200</td></tr></tbody></tbody></table>');
    const result = await readTool(epubOf('nested-groups.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| Lek | Dawka |\n| --- | --- |\n| Ibuprofen | 200 |');
  });

  it('reads the caption of a table before its rows', async () => {
    const chapter = xhtml('<table><caption>Tabela 1. Dawki w mg</caption><tr><th>Lek</th><th>Dawka</th></tr><tr><td>Ibuprofen</td><td>200</td></tr></table>');
    const result = await readTool(epubOf('caption.epub', chapter));
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Tabela 1. Dawki w mg\n\n| Lek | Dawka |\n| --- | --- |\n| Ibuprofen | 200 |');
  });
});

describe('document_read on rtf files', () => {
  it('decodes the bytes of the default code page, Windows-1250, into text', async () => {
    const path = writeFile('zazolc.rtf', Buffer.from("{\\rtf1 Za\\'bf\\'f3\\'b3\\'e6}", 'latin1'));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Zażółć');
  });

  it('decodes the bytes in the code page named by \\ansicpg', async () => {
    const path = writeFile('ansi.rtf', Buffer.from("{\\rtf1\\ansi\\ansicpg1252 Za\\'e6}", 'latin1'));
    const result = await readTool(path);
    expect(result.text).toContain('Zaæ');
  });

  it('separates the cells and the rows of a table', async () => {
    const path = writeFile('table.rtf', Buffer.from('{\\rtf1 \\trowd Imie\\cell Wiek\\cell\\row Anna\\cell 4\\cell\\row}', 'latin1'));
    const result = await readTool(path);
    expect(result.text).not.toContain('ImieWiek');
    expect(result.text).toContain('Imie');
    expect(result.text).toContain('Wiek');
  });

  it('reads the rest of the text when the code page of \\ansicpg is not known', async () => {
    const path = writeFile('dos.rtf', Buffer.from("{\\rtf1\\ansi\\ansicpg850 Zolw\\'e6 zolw}", 'latin1'));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('zolw');
  });

  it('drops control words, the font table and the fallback of a \\u escape', async () => {
    const rtf =
      "{\\rtf1\\ansi\\ansicpg1250{\\fonttbl{\\f0 Arial;}}{\\*\\generator Test;}\\pard\\b Tekst\\b0\\par Drugi \\u322?\\'f3d\\par Trzeci\\par}";
    const path = writeFile('styled.rtf', Buffer.from(rtf, 'latin1'));
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Tekst');
    expect(result.text).toContain('Drugi łód');
    expect(result.text).toContain('Trzeci');
    expect(result.text).not.toContain('Arial');
    expect(result.text).not.toContain('generator');
    expect(result.text).not.toContain('\\');
  });
});

describe('document_read pages xlsx and docx units', () => {
  it('returns rows 1 to 50 for limit 50, then rows from 51 for offset 50', async () => {
    const path = writeFile('rows.xlsx', xlsxWithRows(1000));
    const first = await readTool(path, { limit: 50 });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('| row-50 |');
    expect(first.text).not.toContain('| row-51 |');
    expect(first.text).toContain('next_offset: 50');
    const second = await readTool(path, { offset: 50, limit: 50 });
    expect(second.isError).toBe(false);
    expect(second.text).toContain('| row-51 |');
    expect(second.text).not.toContain('| row-50 |');
    expect(second.text).toContain('| row-1 |\n| --- |\n| row-51 |');
  });
});

describe('document_read on legacy Office files', () => {
  it('names LibreOffice when soffice is not on PATH', async () => {
    const path = writeFile('old.doc', Buffer.from('not a real doc'));
    const empty = mkdtempSync(join(sandbox, 'empty-path-'));
    const saved = process.env.PATH ?? '';
    process.env.PATH = empty;
    try {
      const result = await readTool(path);
      expect(result.isError).toBe(true);
      expect(result.text).toContain('LibreOffice');
    } finally {
      process.env.PATH = saved;
    }
  });

  it('reads a .doc through a soffice on PATH that converts it to docx', async () => {
    const prepared = writeFile(
      'prepared.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(docxPara('Stary dokument')) }]),
    );
    const bin = join(sandbox, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'soffice'), fakeSoffice(prepared), { mode: 0o755 });
    const path = writeFile('old.doc', Buffer.from('not a real doc'));
    const saved = process.env.PATH ?? '';
    process.env.PATH = `${bin}:${saved}`;
    try {
      const result = await readTool(path);
      expect(result.isError).toBe(false);
      expect(result.text).toContain('Stary dokument');
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('document_read is an opt-in group', () => {
  it('is not registered by default', () => {
    expect(buildOptInTools({}).map((tool) => tool.name)).not.toContain('document_read');
  });

  it('is registered when OMC_ENABLE_TOOLS names document, and hidden when OMC_DISABLE_TOOLS names it too', () => {
    const enabled = buildOptInTools({ OMC_ENABLE_TOOLS: 'document' }).map((tool) => tool.name);
    expect(enabled).toEqual(['document_read']);
    const disabled = buildOptInTools({ OMC_ENABLE_TOOLS: 'document', OMC_DISABLE_TOOLS: 'document' });
    expect(disabled).toEqual([]);
  });
});
