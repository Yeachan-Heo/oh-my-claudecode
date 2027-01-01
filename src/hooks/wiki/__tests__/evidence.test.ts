/**
 * Tests for evidence descriptors (wiki_evidence): attach, the sha256 read check and reconcile.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'fs/promises';
import * as fs from 'fs';
import path from 'path';
import os from 'os';

const readFileSyncTracker = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      readFileSyncTracker.paths.push(String(args[0]));
      return actual.readFileSync(...args);
    }),
  };
});
import {
  attachEvidence,
  evidenceState,
  readEvidence,
  reconcileEvidence,
} from '../wiki-evidence.js';
import { sha256Hex } from '../history.js';

const ONE_MIB = 1024 * 1024;

describe('wiki evidence (OMC_WIKI_CLAIMS=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-evidence-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    fs.mkdirSync(path.join(tempDir, 'docs'));
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'alpha\nbeta\ngamma\n');
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('stores the sha256 of the file and a copy of it up to 1 MiB', () => {
    const descriptor = attachEvidence(tempDir, {
      kind: 'file',
      path: 'docs/a.md',
      lines: { from: 1, to: 2 },
      quote: 'beta',
      privacyTier: 'internal',
    });
    expect(descriptor.sha256).toBe(sha256Hex(fs.readFileSync(path.join(tempDir, 'docs', 'a.md'))));
    expect(descriptor.copied).toBe(`files/${descriptor.id}/a.md`);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'evidence', 'files', descriptor.id, 'a.md'))).toBe(true);
    expect(readEvidence(tempDir, descriptor.id)).toEqual(descriptor);
  });

  it('keeps only the descriptor for a file over 1 MiB', () => {
    fs.writeFileSync(path.join(tempDir, 'docs', 'big.bin'), Buffer.alloc(ONE_MIB + 1, 7));
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/big.bin', privacyTier: 'internal' });
    expect(descriptor.copied).toBeUndefined();
    expect(descriptor.sha256).toBe(sha256Hex(Buffer.alloc(ONE_MIB + 1, 7)));
  });

  it('hashes but does not copy a file with a secret-looking name', () => {
    fs.writeFileSync(path.join(tempDir, 'docs', '.env'), 'TOKEN=abc\n');
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/.env', privacyTier: 'internal' });
    expect(descriptor.sha256).toBe(sha256Hex('TOKEN=abc\n'));
    expect(descriptor.copied).toBeUndefined();
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'evidence', 'files', descriptor.id))).toBe(false);
  });

  it('hashes but does not copy a file the pointer secret check refuses, and copies a plain note', () => {
    for (const name of ['prod.env', '.npmrc', '.netrc', '.pgpass', '.git-credentials', '.pypirc']) {
      fs.writeFileSync(path.join(tempDir, 'docs', name), 'value\n');
      const descriptor = attachEvidence(tempDir, { kind: 'file', path: `docs/${name}`, privacyTier: 'internal' });
      expect(descriptor.sha256, name).toBe(sha256Hex('value\n'));
      expect(descriptor.copied, name).toBeUndefined();
      expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'evidence', 'files', descriptor.id)), name).toBe(false);
    }
    fs.writeFileSync(path.join(tempDir, 'docs', 'notes.md'), 'note\n');
    const note = attachEvidence(tempDir, { kind: 'file', path: 'docs/notes.md', privacyTier: 'internal' });
    expect(note.copied).toBe(`files/${note.id}/notes.md`);
  });

  it('hashes but does not copy a file whose privacy tier is private', () => {
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/a.md', privacyTier: 'private' });
    expect(descriptor.sha256).toBe(sha256Hex('alpha\nbeta\ngamma\n'));
    expect(descriptor.copied).toBeUndefined();
  });

  it('refuses paths outside the project', () => {
    expect(() => attachEvidence(tempDir, { kind: 'file', path: '../outside.md', privacyTier: 'internal' }))
      .toThrow(/project file/);
    expect(() => attachEvidence(tempDir, { kind: 'file', path: '/etc/hosts', privacyTier: 'internal' }))
      .toThrow(/project file/);
  });

  it('keeps url evidence as a reference with no hash to check', () => {
    const descriptor = attachEvidence(tempDir, {
      kind: 'url',
      ref: 'https://example.com/spec',
      quote: 'limit 100',
      privacyTier: 'public',
    });
    expect(descriptor.sha256).toBeUndefined();
    expect(evidenceState(tempDir, descriptor)).toEqual({ state: 'not-hashed' });
  });

  it('reports drift when the file changes, and the stored hash stays as it was', () => {
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/a.md', privacyTier: 'internal' });
    expect(evidenceState(tempDir, descriptor)).toEqual({ state: 'ok' });

    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'alpha\nBETA\ngamma\n');
    expect(evidenceState(tempDir, descriptor)).toEqual({ state: 'drift' });

    const dryRun = reconcileEvidence(tempDir, true);
    expect(dryRun).toEqual([{ id: descriptor.id, path: 'docs/a.md', state: 'drift', updated: false }]);
    expect(readEvidence(tempDir, descriptor.id)?.sha256).toBe(descriptor.sha256);
  });

  it('applies the new hash on reconcile without dryRun', () => {
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/a.md', privacyTier: 'internal' });
    fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
    const applied = reconcileEvidence(tempDir, false);
    expect(applied).toEqual([{ id: descriptor.id, path: 'docs/a.md', state: 'drift', updated: true }]);
    const stored = readEvidence(tempDir, descriptor.id);
    expect(stored?.sha256).toBe(sha256Hex('changed\n'));
    expect(stored?.reconciledAt).toBeDefined();
    expect(evidenceState(tempDir, stored!)).toEqual({ state: 'ok' });
  });

  it('reconciles a file over 1 MiB that has no copy: the new hash is the file hash and no copy appears', () => {
    fs.writeFileSync(path.join(tempDir, 'docs', 'big.bin'), Buffer.alloc(ONE_MIB + 1, 7));
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/big.bin', privacyTier: 'internal' });
    const changed = Buffer.alloc(ONE_MIB + 2, 9);
    fs.writeFileSync(path.join(tempDir, 'docs', 'big.bin'), changed);

    readFileSyncTracker.paths.length = 0;
    expect(reconcileEvidence(tempDir, false)).toEqual([{ id: descriptor.id, path: 'docs/big.bin', state: 'drift', updated: true }]);
    expect(readFileSyncTracker.paths.length).toBeGreaterThan(0);
    expect(readFileSyncTracker.paths.some((file) => file.endsWith('big.bin'))).toBe(false);
    const stored = readEvidence(tempDir, descriptor.id);
    expect(stored?.sha256).toBe(sha256Hex(changed));
    expect(stored?.copied).toBeUndefined();
  });

  it('reports a missing file', () => {
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/a.md', privacyTier: 'internal' });
    fs.unlinkSync(path.join(tempDir, 'docs', 'a.md'));
    expect(evidenceState(tempDir, descriptor)).toEqual({ state: 'missing' });
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink inside the project that points outside it', async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-evidence-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'token=abc\n');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(tempDir, 'docs', 'link.txt'));
      expect(() => attachEvidence(tempDir, { kind: 'file', path: 'docs/link.txt', privacyTier: 'internal' }))
        .toThrow(/project file/);
      expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'evidence', 'files'))).toBe(false);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it('ignores a descriptor whose copy would be written outside its evidence folder', () => {
    const descriptor = attachEvidence(tempDir, { kind: 'file', path: 'docs/a.md', privacyTier: 'internal' });
    const victim = path.join(tempDir, 'victim.txt');
    fs.writeFileSync(victim, 'keep me\n');
    const tampered = { ...descriptor, sha256: sha256Hex('old\n'), copied: '../../../victim.txt' };
    fs.writeFileSync(path.join(tempDir, '.omc', 'wiki', 'evidence', `${descriptor.id}.json`), JSON.stringify(tampered, null, 2));

    expect(reconcileEvidence(tempDir, false)).toEqual([]);
    expect(fs.readFileSync(victim, 'utf-8')).toBe('keep me\n');
    expect(readEvidence(tempDir, descriptor.id)).toBeNull();
  });
});
