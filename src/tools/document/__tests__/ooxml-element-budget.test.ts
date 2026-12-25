import { describe, expect, it } from 'vitest';
import type { ArchiveEntry, OpenArchive } from '../../archive-reader.js';
import { readOoxml } from '../ooxml.js';
import { renderUnits } from '../units.js';
import { parseXml } from '../xml.js';

/** A zip-like package of the given parts, as readOoxml sees it: entries by path, with their sizes and bytes. */
function packageOf(parts: Record<string, string>): OpenArchive {
  const entries = new Map<string, ArchiveEntry>();
  for (const [path, text] of Object.entries(parts)) {
    const data = Buffer.from(text, 'utf8');
    entries.set(path, { path, isDirectory: false, size: data.length, read: async () => data });
  }
  return { format: 'zip', entries, close: async () => {} };
}

/**
 * A word/document.xml with `paragraphs` paragraphs of text. It holds 2 + 3 * paragraphs elements: the document and the body,
 * then a paragraph, a run and a text element for each paragraph.
 */
function documentPart(paragraphs: number): string {
  return `<w:document xmlns:w="urn:w"><w:body>${'<w:p><w:r><w:t>x</w:t></w:r></w:p>'.repeat(paragraphs)}</w:body></w:document>`;
}

/** A word/styles.xml with `styles` empty style elements: 1 + styles elements in all. */
function stylesPart(styles: number): string {
  return `<w:styles>${'<w:style/>'.repeat(styles)}</w:styles>`;
}

/** The Markdown of the whole document. */
async function textOfPackage(archive: OpenArchive, elementLimit: number): Promise<string> {
  const doc = await readOoxml(archive, 'docx', elementLimit);
  return renderUnits(doc, 0, doc.units.length);
}

describe('OOXML element budget of a package', () => {
  it('reads a worksheet of 1.05 million elements, as a normal worksheet is read', () => {
    // A 16 MB worksheet holds about this many cells, so a part this size must not be refused.
    const xml = `<root>${'<c/>'.repeat(1_050_000)}</root>`;

    expect(() => parseXml(xml, 'xl/worksheets/sheet1.xml')).not.toThrow();
  }, 60000);

  it('refuses one part with more elements than the package budget, as too large and not as malformed', async () => {
    // The document of 4 paragraphs holds 14 elements, more than the budget of 10.
    const archive = packageOf({ 'word/document.xml': documentPart(4) });

    await expect(textOfPackage(archive, 10)).rejects.toThrow(/too large/);
  });

  it('reads one part of exactly the budget, so the budget itself is not refused', async () => {
    // The document of 3 paragraphs holds 11 elements: exactly the budget.
    const archive = packageOf({ 'word/document.xml': documentPart(3) });

    await expect(textOfPackage(archive, 11)).resolves.toContain('x');
  });

  it('refuses two parts that are each within the budget but together exceed it', async () => {
    // The document holds 8 elements and the styles part 5: each is within 10, together they are 13.
    const archive = packageOf({
      'word/document.xml': documentPart(2),
      'word/styles.xml': stylesPart(4),
    });

    await expect(textOfPackage(archive, 10)).rejects.toThrow(/too large/);
  });

  it('reads two parts whose elements add up to exactly the budget', async () => {
    // The document holds 8 elements and the styles part 2: 10 in all.
    const archive = packageOf({
      'word/document.xml': documentPart(2),
      'word/styles.xml': stylesPart(1),
    });

    await expect(textOfPackage(archive, 10)).resolves.toContain('x');
  });
});
