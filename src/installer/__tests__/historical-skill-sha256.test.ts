import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isHistoricalSkillSha256, normalizedSkillSha256 } from '../skill-file-sha256.js';

const SKILLS_DIR = fileURLToPath(new URL('../../../skills', import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/historical-skills', import.meta.url));

function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((relativePath) => join(dir, relativePath))
    .filter((path) => lstatSync(path).isFile());
}

describe('historical skill digests', () => {
  it('recognizes every file under the current skills/ directory as OMC\'s, by the bundled copy or the historical list', () => {
    // The installer owns the bundled files by their digests in the package (ownedSkillSums); the historical list covers
    // only earlier releases, so it need not be regenerated for each change to skills/.
    const files = filesUnder(SKILLS_DIR);
    const bundled = new Set(files.map((file) => normalizedSkillSha256(readFileSync(file))));
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      const sha256 = normalizedSkillSha256(readFileSync(file));
      expect(bundled.has(sha256) || isHistoricalSkillSha256(sha256), file).toBe(true);
    }
  });

  it.each(readdirSync(FIXTURES_DIR))('covers the historical copy in fixture %s', (name) => {
    expect(isHistoricalSkillSha256(normalizedSkillSha256(readFileSync(join(FIXTURES_DIR, name))))).toBe(true);
  });

  it('does not cover a historical copy the user edited', () => {
    const edited = Buffer.concat([readFileSync(join(FIXTURES_DIR, 'analyze.SKILL.md')), Buffer.from('my note\n')]);
    expect(isHistoricalSkillSha256(normalizedSkillSha256(edited))).toBe(false);
  });

  it('digests a CRLF copy like its LF copy', () => {
    const lf = readFileSync(join(FIXTURES_DIR, 'analyze.SKILL.md'));
    const crlf = Buffer.from(lf.toString('latin1').replace(/\n/g, '\r\n'), 'latin1');
    expect(normalizedSkillSha256(crlf)).toBe(normalizedSkillSha256(lf));
  });
});
