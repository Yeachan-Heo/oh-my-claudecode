import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(REPO_ROOT, 'skills', 'tracker-triage');
const SKILL_FILE = join(SKILL_DIR, 'SKILL.md');
const SKILL_MAX_BYTES = 4096;
const REFERENCE_MAX_BYTES = 2600;

describe('tracker-triage skill', () => {
  it('is registered in plugin.json and listed in skills/AGENTS.md', () => {
    const plugin = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };
    expect(plugin.skills).toContain('./skills/tracker-triage/');
    expect(readFileSync(join(REPO_ROOT, 'skills', 'AGENTS.md'), 'utf8')).toContain('`tracker-triage/SKILL.md`');
  });

  it('has frontmatter named tracker-triage and a body that names both commands and the switch', () => {
    const text = readFileSync(SKILL_FILE, 'utf8');
    const { metadata } = parseFrontmatter(text);

    expect(metadata.name).toBe('tracker-triage');
    expect(text).toContain('omc tracker dupcheck --title "$(cat "$title_file")"');
    expect(text).toContain('omc tracker bisect --good <ref> --bad <ref>');
    expect(text).not.toContain('OMC_TRACKER=1 omc');
    expect(text).not.toContain('--title "<title>"');
    expect(text).toContain("<<'ISSUE_TITLE'");
    expect(text).toContain('ranking of candidates, not a reproduction');
  });

  it('checks the switch itself, and says that bisect needs git only', () => {
    const text = readFileSync(SKILL_FILE, 'utf8');

    expect(text).toContain('echo "$OMC_TRACKER"');
    expect(text).toContain('bisect reads only git');
  });

  it('describes fix_in_flight, the error codes and the calibration as the code computes them', () => {
    const text = readFileSync(SKILL_FILE, 'utf8');
    const reference = readFileSync(join(SKILL_DIR, 'references', 'dupcheck.md'), 'utf8');

    expect(text).toContain('closes the duplicate');
    expect(text).not.toContain('closes the issue or mentions the path');
    expect(reference).toContain('leaves the verdict as it is');
    expect(reference).toContain('an errno name or `ERR_*`');
    expect(reference).not.toContain('E[A-Z]{3,}');
    expect(reference).toContain('does not name the same original');
    expect(reference).not.toContain('first referenced issue');
  });

  it('keeps SKILL.md small and every referenced file present and small', () => {
    const text = readFileSync(SKILL_FILE, 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThan(SKILL_MAX_BYTES);

    const references = [...text.matchAll(/references\/[\w.-]+\.md/g)].map((match) => match[0]);
    expect(references.length).toBeGreaterThan(0);
    for (const reference of new Set(references)) {
      const file = join(SKILL_DIR, reference);
      expect(existsSync(file), reference).toBe(true);
      expect(statSync(file).size, reference).toBeLessThan(REFERENCE_MAX_BYTES);
    }
  });
});

describe('issue-create duplicate step', () => {
  it('runs omc tracker dupcheck with OMC_TRACKER=1 and keeps the gh issue search', () => {
    const text = readFileSync(join(REPO_ROOT, 'skills', 'issue-create', 'SKILL.md'), 'utf8');

    expect(text).toContain('OMC_TRACKER=1');
    expect(text).toContain('echo "$OMC_TRACKER"');
    expect(text).toContain('omc tracker dupcheck');
    expect(text).toContain('--title "$(cat <title file>)" --body-file <draft file> --json');
    expect(text).toContain('only when the user gave `--repo`');
    expect(text).not.toContain('--body-file <draft file> --repo "<repo>" --json');
    expect(text).toContain('gh issue list --repo <repo>');
  });
});
