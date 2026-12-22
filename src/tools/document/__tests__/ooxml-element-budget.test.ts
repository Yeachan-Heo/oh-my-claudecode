import { describe, expect, it } from 'vitest';
import { MAX_XML_ELEMENTS, parseXml } from '../ooxml.js';

describe('OOXML part element budget', () => {
  it('rejects a part with more elements than the budget even though its nesting is shallow', () => {
    // Empty elements add no nesting depth, so only the element budget stops this part.
    const xml = `<root>${'<c/>'.repeat(MAX_XML_ELEMENTS)}</root>`;

    expect(() => parseXml(xml, 'word/document.xml')).toThrow();
  }, 60000);
});
