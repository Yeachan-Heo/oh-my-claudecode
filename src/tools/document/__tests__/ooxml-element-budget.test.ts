import { describe, expect, it } from 'vitest';
import { MAX_XML_ELEMENTS, parseXml } from '../ooxml.js';

describe('OOXML part element budget', () => {
  it('reads a part of 1.1 million elements, more than the former budget, as a normal worksheet is read', () => {
    // A 16 MB worksheet can hold this many elements; it must not be refused.
    const xml = `<root>${'<c/>'.repeat(1_100_000)}</root>`;

    expect(() => parseXml(xml, 'xl/worksheets/sheet1.xml')).not.toThrow();
  }, 60000);

  it('refuses a part with more elements than the budget as too large, not as malformed', () => {
    // Empty elements add no nesting depth, so only the element budget stops this part.
    const xml = `<root>${'<c/>'.repeat(MAX_XML_ELEMENTS)}</root>`;

    expect(() => parseXml(xml, 'word/document.xml')).toThrow(/too large/);
  }, 60000);
});
