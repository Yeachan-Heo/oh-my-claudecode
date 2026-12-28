import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ownedSkillSums } from '../index.js';
import { isHistoricalSkillSha256, normalizedSkillSha256 } from '../skill-file-sha256.js';

const SKILLS_DIR = fileURLToPath(new URL('../../../skills', import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/historical-skills', import.meta.url));

function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((relativePath) => join(dir, relativePath))
    .filter((path) => lstatSync(path).isFile());
}

describe('historical skill digests', () => {
  it('recognizes every file under the current skills/ directory as OMC\'s, by the installer\'s digests of the bundled copy or the historical list', () => {
    // ownedSkillSums is the installer's ownership check (src/installer/index.ts). The skill directory is empty, so only the bundled
    // source under skills/ supplies the owned digests; the historical list covers only earlier releases.
    const emptySkillDir = mkdtempSync(join(tmpdir(), 'omc-owned-skill-'));
    try {
      const owned = ownedSkillSums(emptySkillDir, SKILLS_DIR);
      const files = filesUnder(SKILLS_DIR);
      expect(files.length).toBeGreaterThan(100);
      for (const file of files) {
        const sha256 = normalizedSkillSha256(readFileSync(file));
        expect(owned.has(sha256) || isHistoricalSkillSha256(sha256), file).toBe(true);
      }
    } finally {
      rmSync(emptySkillDir, { recursive: true, force: true });
    }
  });

  // Normalized digests of skill files as the v3.9.9 release shipped them; HEAD has changed each of them since, so the historical list
  // is what covers them.
  it.each([
    ['skills/autopilot/SKILL.md', '0e95cffa521223f170074353fa322ec6bf66bb8ea96a844bef9dececd18d48a9'],
    ['skills/cancel/SKILL.md', '55a6b951eb319abcb0049c4a99d263e8ea2f8e5592aad7b6fccf1cc4bbea713d'],
    ['skills/deepinit/SKILL.md', 'f94f1e8db37262598e0d518fcac93299981f4d822b4d4134075a335b67a9274c'],
    ['skills/hud/SKILL.md', '4bb09bdaf42fb0059e1d367b2cbf771cee251d4750647518f4794a37d28234f0'],
  ])('covers the v3.9.9 copy of %s', (_file, sha256) => {
    expect(isHistoricalSkillSha256(sha256)).toBe(true);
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
