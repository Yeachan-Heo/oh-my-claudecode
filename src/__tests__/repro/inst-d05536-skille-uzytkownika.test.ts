import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Reproduces D05536 on origin/dev. Each `it` asserts the correct behaviour.
// cleanupStaleSkills is exported and install() calls it on every run.
// Ownership is decided by the `.omc-managed` marker file (isOmcManagedSkillDir).
// A user skill copied from an OMC skill carries that marker along, so the
// stale-skill sweep deletes it even though the package does not ship its name.

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalHome = process.env.HOME;

let root: string;
let skillsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-repro-d05536-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  skillsDir = join(root, 'claude', 'skills');
  mkdirSync(skillsDir, { recursive: true });
  vi.resetModules();
});

afterEach(() => {
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(root, { recursive: true, force: true });
});

function writeUserSkill(name: string, withOmcMarker: boolean): string {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: skill napisany przez użytkownika\n---\nTreść użytkownika.\n`,
  );
  if (withOmcMarker) writeFileSync(join(dir, '.omc-managed'), '');
  return dir;
}

describe('[D05536] cleanupStaleSkills keeps user-authored skills the package does not ship', () => {
  it('keeps a user skill without the OMC marker (control)', async () => {
    const userDir = writeUserSkill('moj-wlasny-skill-d05536', false);
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).not.toContain('moj-wlasny-skill-d05536');
    expect(existsSync(join(userDir, 'SKILL.md'))).toBe(true);
  });

  it('keeps a user skill copied from an OMC skill that still carries .omc-managed', async () => {
    const userDir = writeUserSkill('moj-wariant-skill-d05536', true);
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).not.toContain('moj-wariant-skill-d05536');
    expect(existsSync(join(userDir, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(userDir, 'SKILL.md'), 'utf8')).toContain('Treść użytkownika.');
  });
});
