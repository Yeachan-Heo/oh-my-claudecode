import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { getWikiDir } from '../../../hooks/wiki/storage.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { type ImportItem, storeImported } from '../imported.js';

const items: ImportItem[] = [
  { key: 'ok-1', title: 'clean page', tags: ['imported'], content: 'clean text', source: 'import:watch:aaaaaaaaaaaa' },
  { key: 'bad-1', title: 'bad page', tags: ['imported'], content: 'this text has forbidden-phrase inside', source: 'import:watch:bbbbbbbbbbbb' },
];

describe('import refused by the memory blacklist', () => {
  let project: string;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    project = mkdtempSync(join(tmpdir(), 'omc-blacklist-import-'));
    addBlacklistEntry(project, { pattern: 'forbidden-phrase', kind: 'substring', reason: 'test' });
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
    else process.env.OMC_MEMORY_GUARD = previous;
    rmSync(project, { recursive: true, force: true });
  });

  it('refuses the whole watch import when one text is blacklisted, with no partial write', () => {
    expect(() => storeImported(project, 'watch', items)).toThrow(/^BLACKLISTED:bl-[0-9a-f]{8}$/);
    expect(existsSync(getWikiDir(project))).toBe(false);
    expect(existsSync(join(getOmcRoot(project), 'state', 'memory-import', 'watch.json'))).toBe(false);
  });

  it('stores the same items when the guard is off', () => {
    delete process.env.OMC_MEMORY_GUARD;
    expect(storeImported(project, 'watch', items).written).toBe(2);
  });
});
