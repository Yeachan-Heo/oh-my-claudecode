import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { wikiQueryIndexTool } from '../../../tools/wiki-tools.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { appendObservation } from '../../../lib/memory-utility/observations.js';
import { OBSERVATION_SCHEMA } from '../../../lib/memory-utility/types.js';
import { recordFeedback } from '../../memory-utility/record.js';
import { runRecall } from '../../memory-recall/recall.js';
import { searchMemoryWiki } from '../memory-index.js';
import { lintWiki } from '../lint.js';
import { readPage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../types.js';

const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const ENV_KEYS = ['OMC_MEMORY_INDEX', 'OMC_MEMORY_UTILITY', 'OMC_MEMORY_RECALL', 'OMC_MEMORY_SCOPE', 'OMC_HOME'] as const;

function deployPage(filename: string): WikiPage {
  return {
    filename,
    content: '\nDeploy notes in full.\n',
    frontmatter: {
      title: 'Deploy',
      tags: [],
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: WIKI_SCHEMA_VERSION,
      recall: true,
      recall_summary: 'Deploy tylko w czwartek po 14:00',
    },
  };
}

describe('memory utility in wiki_query, wiki_lint and recall', () => {
  let root: string;
  let originalCwd: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.OMC_MEMORY_INDEX = '1';
    process.env.OMC_MEMORY_UTILITY = '1';
    root = realpathSync(mkdtempSync(join(tmpdir(), 'utility-rank-')));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    clearWorktreeCache();
    writePage(root, deployPage('a.md'));
    writePage(root, deployPage('b.md'));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const files = (text: string) => [...text.matchAll(/\*\*File:\*\* (\S+)/g)].map(match => match[1]);

  it('ranks a page the owner marked harmful below an equal page, and recalls only the other', async () => {
    recordFeedback(root, { id: 'wiki:a', verdict: 'harmful' });

    const result = await wikiQueryIndexTool.handler({ query: 'deploy', workingDirectory: root });
    expect(files(result.content[0].text)).toEqual(['b.md', 'a.md']);

    const recall = await runRecall({
      cwd: root,
      root,
      utilityRoot: root,
      sessionId: 'session-utility-rank-1',
      prompt: PAST_PROMPT,
      env: { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_UTILITY: '1' },
      now: Date.now(),
    });
    expect(recall.context).toContain('wiki:b');
    expect(recall.context).not.toContain('wiki:a');
  });

  it('keeps the order and reports no low-utility page when the switch is off', async () => {
    delete process.env.OMC_MEMORY_UTILITY;
    const query = () => wikiQueryIndexTool.handler({ query: 'deploy', workingDirectory: root });
    const before = files((await query()).content[0].text);
    recordFeedback(root, { id: 'wiki:a', verdict: 'harmful' });

    const after = files((await query()).content[0].text);

    expect(before).toHaveLength(2);
    expect(after).toEqual(before);
    expect(lintWiki(root).issues.filter(issue => issue.type === 'low-utility')).toEqual([]);
    const recall = await runRecall({
      cwd: root,
      root,
      utilityRoot: root,
      sessionId: 'session-utility-rank-2',
      prompt: PAST_PROMPT,
      env: { OMC_MEMORY_RECALL: 'on' },
      now: Date.now(),
    });
    expect(recall.context).toContain('wiki:a');
    expect(recall.context).toContain('wiki:b');
  });

  it('leaves an attenuated search hit out of the recall pointers, and shows it while the switch is off', async () => {
    // Not an approved candidate (recall false), so only the search of the free hits can offer it.
    writePage(root, { ...deployPage('c.md'), content: '\nRollback steps in full.\n', frontmatter: { ...deployPage('c.md').frontmatter, title: 'Rollback', recall: false } });
    recordFeedback(root, { id: 'wiki:c', verdict: 'harmful' });
    const prompt = 'jak ustaliliśmy wcześniej, kiedy robimy rollback?';

    const on = await runRecall({
      cwd: root, root, utilityRoot: root, sessionId: 'session-utility-rank-3', prompt, env: { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_UTILITY: '1' }, now: Date.now(),
    });
    expect(on.context ?? '').not.toContain('[wiki:c]');

    const off = await runRecall({
      cwd: root, root, utilityRoot: root, sessionId: 'session-utility-rank-4', prompt, env: { OMC_MEMORY_RECALL: 'on' }, now: Date.now(),
    });
    expect(off.context).toContain('[wiki:c]');
  });

  it('reports the attenuated page as low-utility in wiki_lint, and keeps the page', () => {
    recordFeedback(root, { id: 'wiki:a', verdict: 'harmful' });

    const issues = lintWiki(root).issues.filter(issue => issue.type === 'low-utility');

    expect(issues.map(issue => issue.page)).toEqual(['a.md']);
    expect(readPage(root, 'a.md')).not.toBeNull();
  });

  describe('from a subdirectory of the git root', () => {
    let sub: string;

    beforeEach(() => {
      // The subdirectory keeps its own wiki pages; the owner's verdict is stored at the git root.
      sub = join(root, 'src');
      mkdirSync(sub);
      writePage(sub, deployPage('a.md'));
      writePage(sub, deployPage('b.md'));
      appendObservation(root, {
        schema: OBSERVATION_SCHEMA,
        observation_id: 'o-sub-harmful',
        scope: 'item',
        memory_ids: ['wiki:a'],
        label: 'harmful',
        evidence: 'owner_correction',
        created_at: '2026-12-18T10:00:00.000Z',
      });
    });

    it('ranks the search of the subdirectory with the verdict stored at the git root', async () => {
      const result = await searchMemoryWiki(sub, 'deploy', { limit: 5 });

      expect(result?.matches.map(match => match.doc.id)).toEqual(['wiki:b', 'wiki:a']);
    });

    it('reports the page of the subdirectory the verdict attenuated as low-utility', () => {
      const issues = lintWiki(sub).issues.filter(issue => issue.type === 'low-utility');

      expect(issues.map(issue => issue.page)).toEqual(['a.md']);
    });
  });
});
