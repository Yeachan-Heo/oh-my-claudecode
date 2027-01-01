import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { autoMemoryDir, autoMemoryEnabled, carryConsent, movedProjectName } from '../../scripts/lib/auto-memory-store.mjs';

describe('movedProjectName', () => {
  // A POSIX path: on Windows resolve() adds a drive letter, so the text that is hashed differs.
  it.skipIf(process.platform === 'win32')('keeps the store name of a path that does not exist', () => {
    // The path does not exist, so its real path is its resolved text. The expected name is the first 16 hex digits of the sha256 of that text.
    const digest = createHash('sha256').update('/omc-test/projekt-stary').digest('hex').slice(0, 16);
    expect(movedProjectName('/omc-test/projekt-stary')).toBe(`projekt-stary-${digest}`);
  });

  it('gives an existing project the store name autoMemoryDir uses', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'moved-name-')));
    try {
      const project = join(base, 'projekt');
      mkdirSync(project);
      expect(autoMemoryDir('/omc', project)).toBe(join('/omc', 'auto-memory', movedProjectName(project)));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('hashes the old path text, not the new folder it links to', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'moved-name-')));
    try {
      const target = join(base, 'nowy');
      const old = join(base, 'stary');
      mkdirSync(target);
      symlinkSync(target, old);
      expect(movedProjectName(old)).toMatch(/^stary-[0-9a-f]{16}$/);
      expect(movedProjectName(old)).not.toBe(basename(autoMemoryDir('/omc', old)));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('carryConsent', () => {
  let base: string;
  let previousConfigDir: string | undefined;
  let oldPath: string;
  let project: string;

  const consentPath = () => join(base, 'claude', '.omc', 'auto-memory-consent.json');
  const writeEntries = (entries: Record<string, boolean>) => {
    mkdirSync(join(base, 'claude', '.omc'), { recursive: true });
    writeFileSync(consentPath(), JSON.stringify(entries, null, 2));
  };
  const readEntries = (): Record<string, boolean> => JSON.parse(readFileSync(consentPath(), 'utf8'));
  const nameOf = (path: string) => basename(autoMemoryDir('/omc', path));

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'carry-consent-')));
    previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
    // The old path does not exist any more; the project is the folder it was moved to.
    oldPath = join(base, 'stary');
    project = join(base, 'nowy');
    mkdirSync(project);
  });

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    rmSync(base, { recursive: true, force: true });
  });

  it('gives the consent of the old name to the new name', () => {
    writeEntries({ [movedProjectName(oldPath)]: true });
    expect(autoMemoryEnabled({}, project)).toBe(false);

    expect(carryConsent(oldPath, project)).toBe(true);

    expect(autoMemoryEnabled({}, project)).toBe(true);
  });

  it('keeps a refusal the new name already has', () => {
    writeEntries({ [movedProjectName(oldPath)]: true, [nameOf(project)]: false });

    expect(carryConsent(oldPath, project)).toBe(false);

    expect(readEntries()[nameOf(project)]).toBe(false);
    expect(autoMemoryEnabled({}, project)).toBe(false);
  });

  it('keeps the old entry when it carries the consent', () => {
    writeEntries({ [movedProjectName(oldPath)]: true });

    carryConsent(oldPath, project);

    expect(readEntries()).toEqual({ [movedProjectName(oldPath)]: true, [nameOf(project)]: true });
  });

  it('writes nothing with dryRun, though it answers as the real call would', () => {
    writeEntries({ [movedProjectName(oldPath)]: true });
    const before = readFileSync(consentPath(), 'utf8');

    expect(carryConsent(oldPath, project, { dryRun: true })).toBe(true);

    expect(readFileSync(consentPath(), 'utf8')).toBe(before);
    expect(autoMemoryEnabled({}, project)).toBe(false);
  });

  it('carries nothing and writes nothing when the old name had no consent', () => {
    expect(carryConsent(oldPath, project)).toBe(false);

    expect(existsSync(consentPath())).toBe(false);
  });
});
