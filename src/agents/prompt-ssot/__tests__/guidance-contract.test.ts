/**
 * Guidance contract for the autonomy and verification loop.
 *
 * The autonomy block in docs/CLAUDE.md and the SSOT policy/autonomy section
 * carry the same clauses. Policy sections state their rules in plain words so
 * that no clause reads as an absolute prohibition or command.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composeAll } from '../compose.js';
import { PROMPT_SSOT_MANIFEST } from '../manifest.js';
import { PROMPT_SECTIONS } from '../sections.js';

const root = join(__dirname, '..', '..', '..', '..');
const LOOP_SENTENCE = 'Loop: claim and criteria, smallest validation that proves it, read the output, report with evidence; run dependent tasks in order.';

function section(id: string): string {
  const found = PROMPT_SECTIONS.find((s) => s.id === id);
  if (!found) throw new Error(`missing section: ${id}`);
  return found.body;
}

describe('guidance contract', () => {
  it('declares policy/autonomy as a required policy section', () => {
    const autonomy = PROMPT_SECTIONS.find((s) => s.id === 'policy/autonomy');
    expect(autonomy?.kind).toBe('policy');
    expect(PROMPT_SSOT_MANIFEST.requiredSections).toContain('policy/autonomy');
  });

  it('keeps policy sections free of ALWAYS, NEVER and MUST', () => {
    for (const s of PROMPT_SECTIONS.filter((x) => x.kind === 'policy')) {
      expect(s.body, s.id).not.toMatch(/\b(ALWAYS|NEVER|MUST)\b/);
    }
  });

  it('puts every required section into every projection', () => {
    const composed = composeAll(PROMPT_SSOT_MANIFEST, PROMPT_SECTIONS);
    for (const projection of composed) {
      const ids = projection.metadata.sectionDigests;
      for (const required of PROMPT_SSOT_MANIFEST.requiredSections) {
        expect(Object.keys(ids), `${projection.id} requires ${required}`).toContain(required);
      }
    }
  });

  it('carries the verification loop sentence in the SSOT verification section', () => {
    expect(section('task-contract/verification')).toContain(LOOP_SENTENCE);
  });

  it('keeps the autonomy and verification blocks in docs/CLAUDE.md', () => {
    const docs = readFileSync(join(root, 'docs', 'CLAUDE.md'), 'utf8');
    const autonomy = docs.slice(docs.indexOf('<autonomy>'), docs.indexOf('</autonomy>'));
    expect(autonomy).toContain('Outcome first:');
    const verification = docs.slice(docs.indexOf('<verification>'), docs.indexOf('</verification>'));
    expect(verification).toContain(LOOP_SENTENCE);
  });
});
