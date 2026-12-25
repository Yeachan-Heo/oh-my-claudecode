import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { reconcileEvidence } from '../../hooks/wiki/wiki-evidence.js';
import { makeRepo } from '../../operate/__tests__/helpers.js';

describe.skipIf(process.platform === 'win32')('[P02129] reconcile through a linked evidence folder', () => {
  let repo: string;
  let outside: string;

  beforeEach(() => {
    repo = makeRepo('repro-wiki-evidence');
    outside = mkdtempSync(join(tmpdir(), 'r2-wiki-outside-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('[P02129] reconcile without dryRun writes no copy into a folder outside the project', () => {
    const evidence = join(getWikiDir(repo), 'evidence');
    mkdirSync(join(evidence, 'files'), { recursive: true });
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.txt'), 'current\n');
    writeFileSync(join(outside, 'k.txt'), 'outside\n');
    // The repository links its own evidence folder to a directory outside the project.
    symlinkSync(outside, join(evidence, 'files', 'ev-x'), 'dir');
    // The stored hash does not match the project file, so reconcile wants to refresh the copy at files/ev-x/k.txt.
    writeFileSync(
      join(evidence, 'ev-x.json'),
      `${JSON.stringify({ id: 'ev-x', kind: 'file', path: 'src/a.txt', sha256: '0'.repeat(64), copied: 'files/ev-x/k.txt' }, null, 2)}\n`,
    );
    // Control: the descriptor is read and its file has drifted, so the run reaches the copy step.
    expect(reconcileEvidence(repo, true)).toEqual([{ id: 'ev-x', path: 'src/a.txt', state: 'drift', updated: false }]);
    try {
      reconcileEvidence(repo, false);
    } catch {
      // A refusal is allowed; what must hold is that the folder outside the project is unchanged.
    }
    expect(readFileSync(join(outside, 'k.txt'), 'utf8')).toBe('outside\n');
  });
});
