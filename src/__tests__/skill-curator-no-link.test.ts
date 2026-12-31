/**
 * Restoring an archived skill where hard links are refused (another device, or a filesystem without hard links). The copy
 * path never replaces an existing destination, and it removes the archived source only after the copy succeeds.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreSkill, skillCuratorPaths } from '../hooks/learner/curator.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const SAVED_OMC_HOME = process.env.OMC_HOME;

const refusal = vi.hoisted(() => ({
  linkCode: undefined as string | undefined,
  beforeLinkRefusal: undefined as ((to: string) => void) | undefined,
  copyCode: undefined as string | undefined,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    linkSync: (from: string, to: string) => {
      if (refusal.linkCode === undefined) return actual.linkSync(from, to);
      refusal.beforeLinkRefusal?.(to);
      throw Object.assign(new Error(`${refusal.linkCode}: hard links refused`), { code: refusal.linkCode });
    },
    copyFileSync: (from: string, to: string) => {
      if (refusal.copyCode !== undefined) {
        throw Object.assign(new Error(`${refusal.copyCode}: copy failed`), { code: refusal.copyCode });
      }
      return actual.copyFileSync(from, to);
    },
  };
});

let tmp = '';
let archive = '';
let target = '';

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-curator-no-link-'));
  process.env.OMC_HOME = join(tmp, 'omc-home');
  const { archiveDir } = skillCuratorPaths();
  mkdirSync(archiveDir, { recursive: true });
  archive = join(archiveDir, '2026-12-01T00-00-00-000Z_alpha.md');
  writeFileSync(archive, 'archived body');
  target = join(tmp, 'skills', 'alpha.md');
});

afterEach(() => {
  refusal.linkCode = undefined;
  refusal.beforeLinkRefusal = undefined;
  refusal.copyCode = undefined;
  if (SAVED_OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = SAVED_OMC_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

describe('restore where hard links are refused', () => {
  it.each(['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EISDIR'])('moves the archived copy when linkSync fails with %s', (code) => {
    refusal.linkCode = code;

    restoreSkill(archive, target, NOW);

    expect(readFileSync(target, 'utf8')).toBe('archived body');
    expect(existsSync(archive)).toBe(false);
  });

  it('does not replace a destination that appears while the link is refused', () => {
    refusal.linkCode = 'EPERM';
    refusal.beforeLinkRefusal = (to) => writeFileSync(to, 'written meanwhile');

    expect(() => restoreSkill(archive, target, NOW)).toThrow('EEXIST');

    expect(readFileSync(target, 'utf8')).toBe('written meanwhile');
    expect(readFileSync(archive, 'utf8')).toBe('archived body');
  });

  it('keeps the archived source and leaves no destination when the copy fails', () => {
    refusal.linkCode = 'EPERM';
    refusal.copyCode = 'EIO';

    expect(() => restoreSkill(archive, target, NOW)).toThrow('EIO');

    expect(existsSync(target)).toBe(false);
    expect(readFileSync(archive, 'utf8')).toBe('archived body');
  });
});
