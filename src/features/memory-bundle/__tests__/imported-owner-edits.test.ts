/**
 * A page of an import that its owner edited: a `## Update` block added by wiki ingest, an added tag, and a recall approval. A new version
 * of the source replaces the source text and keeps those; a repeat import of the same version adds nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { readAllPages, withWikiLock, writePageUnsafe } from '../../../hooks/wiki/storage.js';
import { globalWikiOf } from '../../memory/global.js';
import { storeImported } from '../imported.js';
import { tempDir } from './test-helpers.js';

describe('an imported page that its owner edited', () => {
  let project: string;

  beforeEach(() => {
    const home = tempDir('omc-imported-home-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    project = tempDir('omc-imported-project-');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the owner tags, sources, recall and Update blocks when the source changes, and repeats none of them on a third import', () => {
    const v1 = { key: 'v1', title: 'deploy rule', tags: ['imported'], content: 'Deploy on Fridays', source: 'import:other:deploy' };
    expect(storeImported(project, 'other', [v1]).written).toBe(1);

    ingestKnowledge(project, {
      title: 'deploy rule',
      content: 'Freeze deploys before the holidays.',
      tags: ['review'],
      category: 'reference',
      sources: ['session-2'],
    });
    const [owned] = readAllPages(project);
    withWikiLock(project, () => writePageUnsafe(project, {
      ...owned,
      frontmatter: { ...owned.frontmatter, recall: true, recall_summary: 'Freeze deploys' },
    }));

    const v2 = { ...v1, key: 'v2', content: 'Deploy on Mondays' };
    expect(storeImported(project, 'other', [v2]).written).toBe(1);
    const [after] = readAllPages(project);
    expect(after.content).toContain('Deploy on Mondays');
    expect(after.content).not.toContain('Deploy on Fridays');
    expect(after.content).toContain('Freeze deploys before the holidays.');
    expect(after.content.split('## Update')).toHaveLength(2);
    expect(after.frontmatter.tags).toEqual(expect.arrayContaining(['imported', 'review']));
    expect(after.frontmatter.sources).toEqual(expect.arrayContaining(['import:other:deploy', 'session-2']));
    expect(after.frontmatter).toMatchObject({ recall: true, recall_summary: 'Freeze deploys' });

    expect(storeImported(project, 'other', [v2])).toEqual({ written: 0, unchanged: 1 });
    const [again] = readAllPages(project);
    expect(again.content.split('## Update')).toHaveLength(2);
    expect(again.content).toBe(after.content);
  });

  it('keeps the owner edits of a library page the same way, and a repeat import stores nothing', () => {
    const library = globalWikiOf(project);
    const v1 = { key: 'v1', title: 'deploy rule', tags: ['imported'], content: 'Deploy on Fridays', source: 'import:claude-auto:deploy' };
    expect(storeImported(library, 'claude-auto', [v1]).written).toBe(1);
    const [owned] = readAllPages(library);
    withWikiLock(library, () => writePageUnsafe(library, {
      ...owned,
      frontmatter: { ...owned.frontmatter, tags: [...owned.frontmatter.tags, 'review'], recall: true, recall_summary: 'Freeze deploys' },
      content: `${owned.content}\n\n---\n\n## Update (2027-01-02)\n\nFreeze deploys before the holidays.\n`,
    }));

    const v2 = { ...v1, key: 'v2', content: 'Deploy on Mondays' };
    expect(storeImported(library, 'claude-auto', [v2]).written).toBe(1);
    const [after] = readAllPages(library);
    expect(after.content).toContain('Deploy on Mondays');
    expect(after.content).not.toContain('Deploy on Fridays');
    expect(after.content).toContain('Freeze deploys before the holidays.');
    expect(after.content.split('## Update')).toHaveLength(2);
    expect(after.frontmatter.tags).toEqual(expect.arrayContaining(['imported', 'review']));
    expect(after.frontmatter).toMatchObject({ recall: true, recall_summary: 'Freeze deploys' });

    expect(storeImported(library, 'claude-auto', [v2])).toEqual({ written: 0, unchanged: 1 });
  });
});
