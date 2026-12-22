import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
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

async function readTool(path: string): Promise<{ text: string; isError: boolean }> {
  const result = await documentRead.handler({ path });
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

  it('refuses a .docx file that has no word/document.xml part', async () => {
    const path = writeFile(
      'not-word.docx',
      buildZip([{ name: 'xl/workbook.xml', data: `${XML_HEAD}<workbook/>` }]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('word/document.xml');
  });

  it('caps the text at 32 KB and says how many bytes were cut', async () => {
    const paragraphs = Array.from({ length: 2000 }, (_, index) => docxPara(`Line ${index} ${'x'.repeat(40)}`));
    const path = writeFile(
      'long.docx',
      buildZip([{ name: 'word/document.xml', data: docxDocument(paragraphs.join('')) }]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('bytes cut');
    expect(Buffer.byteLength(result.text)).toBeLessThan(40 * 1024);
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

  it('keeps the gaps between cells, so every value sits under its column', async () => {
    const workbook = `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const sheet = `${XML_HEAD}<worksheet ${SS_NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row><row r="2"><c r="B2"><v>2</v></c></row></sheetData></worksheet>`;
    const path = writeFile(
      'gaps.xlsx',
      buildZip([
        { name: 'xl/workbook.xml', data: workbook },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
        },
        { name: 'xl/worksheets/sheet1.xml', data: sheet },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('| a |  | c |');
    expect(result.text).toContain('|  | 2 |  |');
  });

  it('opens a large sheet whose table is within the cell limit', async () => {
    const columns = 'ABCDEFGHIJ';
    const rowsXml = Array.from({ length: 200 }, (_, r) =>
      `<row r="${r + 1}">${[...columns].map((col) => `<c r="${col}${r + 1}"><v>${r + 1}</v></c>`).join('')}</row>`,
    ).join('');
    const workbook = `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const sheet = `${XML_HEAD}<worksheet ${SS_NS}><sheetData>${rowsXml}</sheetData></worksheet>`;
    const path = writeFile(
      'large.xlsx',
      buildZip([
        { name: 'xl/workbook.xml', data: workbook },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
        },
        { name: 'xl/worksheets/sheet1.xml', data: sheet },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(false);
    expect(result.text).toContain('## Data');
    expect(result.text).toContain('| 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |');
    expect(result.text).toContain('| 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 | 200 |');
  });

  it('refuses a sheet whose padded table is over the cell limit, before the table is built', async () => {
    // Each row holds one value in column XFD, so every row is padded to 16384 cells.
    const rowsXml = Array.from({ length: 200 }, (_, r) => `<row r="${r + 1}"><c r="XFD${r + 1}"><v>1</v></c></row>`).join('');
    const workbook = `${XML_HEAD}<workbook ${SS_NS} ${REL_NS}><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`;
    const sheet = `${XML_HEAD}<worksheet ${SS_NS}><sheetData>${rowsXml}</sheetData></worksheet>`;
    const path = writeFile(
      'wide.xlsx',
      buildZip([
        { name: 'xl/workbook.xml', data: workbook },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: rels([{ id: 'rId1', type: `${REL_TYPE}/worksheet`, target: 'worksheets/sheet1.xml' }]),
        },
        { name: 'xl/worksheets/sheet1.xml', data: sheet },
      ]),
    );
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Sheet Data is too large');
    expect(result.text).toContain('the limit is 2000000');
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

  it('refuses a file whose extension is not docx, xlsx or pptx', async () => {
    const path = writeFile('notes.odt', buildZip([{ name: 'content.xml', data: '<x/>' }]));
    const result = await readTool(path);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Unsupported document format');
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
