/**
 * Tests for the lifecycle lint checks: links to superseded pages and expired validity.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { lintWiki } from '../lint.js';
import { writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

describe('lifecycle lint checks', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-lifecycle-lint-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.OMC_WIKI_HISTORY = '1';
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  function page(filename: string, title: string, content: string, extra: Record<string, unknown> = {}): void {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title,
        tags: ['auth'],
        created: '2026-01-01T00:00:00.000Z',
        updated: '2026-01-01T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...extra,
      },
      content: `\n# ${title}\n\n${content}\n`,
    });
  }

  it('reports one superseded-link for a page that links to a superseded page, naming the replacement', () => {
    page('old-auth.md', 'Old Auth', 'old body', { lifecycle: 'superseded', superseded_by: 'new-auth.md' });
    page('new-auth.md', 'New Auth', 'new body');
    page('guide.md', 'Guide', 'See [[Old Auth]] for details.', { links: ['old-auth.md'] });

    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'superseded-link');

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ page: 'guide.md', severity: 'warning' });
    expect(issues[0].message).toContain('new-auth.md');
  });

  it('reports validity-expired for an active page whose valid_until has passed', () => {
    page('rate.md', 'Rate', 'body', { valid_until: '2020-01-01T00:00:00.000Z' });
    page('fresh.md', 'Fresh', 'body', { valid_until: '2999-01-01T00:00:00.000Z' });

    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'validity-expired');

    expect(issues.map(issue => issue.page)).toEqual(['rate.md']);
  });

  it('reports neither lifecycle check while the switch is off', () => {
    delete process.env.OMC_WIKI_HISTORY;
    page('old-auth.md', 'Old Auth', 'old body', { lifecycle: 'superseded', superseded_by: 'new-auth.md' });
    page('new-auth.md', 'New Auth', 'new body');
    page('guide.md', 'Guide', 'See [[Old Auth]] for details.', { links: ['old-auth.md'] });
    page('rate.md', 'Rate', 'body', { valid_until: '2020-01-01T00:00:00.000Z' });

    const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'superseded-link' || issue.type === 'validity-expired');

    expect(issues).toEqual([]);
  });
});
