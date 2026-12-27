/**
 * The test-failures skill walks the model through the testreport group (test_report_import and test_report_query).
 * It must name both tools and the nextOffset paging, treat report text as untrusted, never name a view tool, stay
 * manual-only, and stay small.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_PATH = join(import.meta.dirname, '../../skills/test-failures/SKILL.md');
const MAX_BYTES = 4000;

describe('test-failures skill', () => {
  const text = readFileSync(SKILL_PATH, 'utf8');

  it('names the import and query tools and the nextOffset paging', () => {
    for (const term of ['test_report_import', 'test_report_query', 'nextOffset']) {
      expect(text, term).toContain(term);
    }
  });

  it('states that report text is untrusted', () => {
    expect(text).toContain('untrusted');
  });

  it('does not name a view tool', () => {
    expect(text).not.toContain('test_report_show');
  });

  it('is manual-only', () => {
    expect(text).toMatch(/^disable-model-invocation:\s*true$/m);
  });

  it('stays below the byte budget', () => {
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(MAX_BYTES);
  });

  it('gives the Vitest command that writes the JSON report', () => {
    expect(text).toContain('npx vitest run --reporter=default --reporter=json --outputFile.json=');
  });

  it('enables the testreport group when the tools are missing', () => {
    expect(text).toContain('OMC_ENABLE_TOOLS=testreport');
  });
});
