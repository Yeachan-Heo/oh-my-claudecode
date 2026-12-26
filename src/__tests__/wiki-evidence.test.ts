import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getWikiDir } from '../hooks/wiki/storage.js';
import { reconcileEvidence } from '../hooks/wiki/wiki-evidence.js';
import { makeRepo } from '../operate/__tests__/helpers.js';

function writeDescriptor(evidence: string, id: string, path: string, copied: string): void {
  writeFileSync(
    join(evidence, `${id}.json`),
    `${JSON.stringify({ id, kind: 'file', path, sha256: '0'.repeat(64), copied }, null, 2)}\n`,
  );
}

describe('reconcile with a linked evidence copy folder', () => {
  let repo: string;
  let outside: string;

  beforeEach(() => {
    repo = makeRepo('wiki-evidence');
    outside = mkdtempSync(join(tmpdir(), 'wiki-outside-'));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'reconcile without dryRun refuses the linked copy folder, updates the other evidence, and leaves the outside file unchanged',
    () => {
      const evidence = join(getWikiDir(repo), 'evidence');
      mkdirSync(join(evidence, 'files'), { recursive: true });
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'a.txt'), 'current a\n');
      writeFileSync(join(repo, 'src', 'b.txt'), 'current b\n');
      writeFileSync(join(outside, 'k.txt'), 'outside\n');
      // The copy folder of the first evidence is a link to a directory outside the wiki.
      symlinkSync(outside, join(evidence, 'files', 'ev-a'), 'dir');
      writeDescriptor(evidence, 'ev-a', 'src/a.txt', 'files/ev-a/k.txt');
      writeDescriptor(evidence, 'ev-b', 'src/b.txt', 'files/ev-b/k.txt');

      // Control: both descriptors are read and both files have drifted, so both reach the copy step.
      expect(reconcileEvidence(repo, true)).toEqual([
        { id: 'ev-a', path: 'src/a.txt', state: 'drift', updated: false },
        { id: 'ev-b', path: 'src/b.txt', state: 'drift', updated: false },
      ]);

      // Entries are sorted by id: the first is refused, the second is refreshed.
      expect(reconcileEvidence(repo, false)).toEqual([
        { id: 'ev-a', path: 'src/a.txt', state: 'drift', updated: false },
        { id: 'ev-b', path: 'src/b.txt', state: 'drift', updated: true },
      ]);
      expect(readFileSync(join(evidence, 'files', 'ev-b', 'k.txt'), 'utf8')).toBe('current b\n');
      expect(readFileSync(join(outside, 'k.txt'), 'utf8')).toBe('outside\n');
    },
  );
});
