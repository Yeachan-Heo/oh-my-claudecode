import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// D05536: cleanupStaleSkills removes a stale OMC skill only while its SKILL.md is the file OMC installed.
// The .omc-managed marker records that file's sha256. A user copy of an OMC skill carries the marker along,
// so the marker alone does not prove ownership once the copy has been edited.

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalHome = process.env.HOME;

let root: string;
let skillsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-d05536-'));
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

function skillMdHash(dir: string): string {
  return createHash('sha256').update(readFileSync(join(dir, 'SKILL.md'))).digest('hex');
}

// Writes the marker the way the installer does: the OMC line plus the digest of the SKILL.md it installed.
function markInstalled(dir: string): void {
  writeFileSync(join(dir, '.omc-managed'), `omc-managed\n${skillMdHash(dir)}  SKILL.md\n`);
}

function writeOmcSkill(name: string): string {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: skill OMC\n---\nTreść OMC.\n`);
  markInstalled(dir);
  return dir;
}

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

describe('[D05536] cleanupStaleSkills removes only unedited OMC skills', () => {
  it('keeps a user skill without the OMC marker (control)', async () => {
    const userDir = writeUserSkill('moj-wlasny-skill-d05536', false);
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).not.toContain('moj-wlasny-skill-d05536');
    expect(existsSync(join(userDir, 'SKILL.md'))).toBe(true);
  });

  it('removes an untouched stale OMC skill that the package no longer ships', async () => {
    const omcDir = writeOmcSkill('stary-skill-d05536');
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).toContain('stary-skill-d05536');
    expect(existsSync(omcDir)).toBe(false);
  });

  it('keeps an edited stale OMC skill whose marker records the installed hash', async () => {
    const omcDir = writeOmcSkill('przerobiony-skill-d05536');
    writeFileSync(join(omcDir, 'SKILL.md'), '---\nname: przerobiony\n---\nMoja zmiana.\n');
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).not.toContain('przerobiony-skill-d05536');
    expect(readFileSync(join(omcDir, 'SKILL.md'), 'utf8')).toContain('Moja zmiana.');
  });

  it('keeps an edited copy of an OMC skill under another name, and removes the untouched original', async () => {
    const originalDir = writeOmcSkill('oryginal-skill-d05536');
    const copyDir = join(skillsDir, 'moj-wariant-skill-d05536');
    cpSync(originalDir, copyDir, { recursive: true });
    writeFileSync(join(copyDir, 'SKILL.md'), '---\nname: moj-wariant\n---\nPrzerobiony przez użytkownika.\n');
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).toContain('oryginal-skill-d05536');
    expect(existsSync(originalDir)).toBe(false);
    expect(removed).not.toContain('moj-wariant-skill-d05536');
    expect(readFileSync(join(copyDir, 'SKILL.md'), 'utf8')).toContain('Przerobiony przez użytkownika.');
  });

  it('keeps a user skill copied from an OMC skill that still carries an empty .omc-managed marker', async () => {
    const userDir = writeUserSkill('moj-wariant-pusty-znacznik-d05536', true);
    const { cleanupStaleSkills } = await import('../../installer/index.js');

    const removed = cleanupStaleSkills(() => {});

    expect(removed).not.toContain('moj-wariant-pusty-znacznik-d05536');
    expect(existsSync(join(userDir, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(userDir, 'SKILL.md'), 'utf8')).toContain('Treść użytkownika.');
  });
});
