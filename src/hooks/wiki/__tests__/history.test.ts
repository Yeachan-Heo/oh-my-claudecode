/**
 * Tests for wiki page revisions and history snapshots (OMC_WIKI_HISTORY=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { deletePage, readPage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const FRONTMATTER = {
  title: 'Rolling',
  tags: ['history'],
  created: '2026-01-01T00:00:00.000Z',
  updated: '2026-01-01T00:00:00.000Z',
  sources: [],
  links: [],
  category: 'reference' as const,
  confidence: 'medium' as const,
  schemaVersion: WIKI_SCHEMA_VERSION,
};

describe('wiki page revisions (OMC_WIKI_HISTORY=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-history-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_HISTORY = '1';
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

  const historyDir = (slug: string) => path.join(tempDir, '.omc', 'wiki', '.history', slug);

  function readRows(slug: string): Array<Record<string, unknown>> {
    const raw = fs.readFileSync(path.join(historyDir(slug), 'index.jsonl'), 'utf-8');
    return raw.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  }

  function writeVersion(text: string): void {
    writePage(tempDir, {
      filename: 'rolling.md',
      frontmatter: { ...FRONTMATTER },
      content: `\n# Rolling\n\n${text}\n`,
    });
  }

  it('keeps the replaced version as a snapshot and numbers the page revision', () => {
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version A text.', tags: ['auth'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version B text.', tags: ['auth'], category: 'reference' });

    const snapshot = fs.readFileSync(path.join(historyDir('auth'), '1.md'), 'utf-8');
    expect(snapshot).toContain('Version A text.');
    expect(snapshot).not.toContain('Version B text.');
    expect(readPage(tempDir, 'auth.md')?.frontmatter.revision).toBe(2);
  });

  it('writes one index row per replaced revision with its time, operation, request and hash', () => {
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version A text.', tags: ['auth'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version B text.', tags: ['auth'], category: 'reference' });

    const rows = readRows('auth');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ revision: 1, op: 'ingest' });
    expect(typeof rows[0].recordedAt).toBe('string');
    expect(typeof rows[0].supersededAt).toBe('string');
    expect(rows[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('removes the history directory when the page is deleted', () => {
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version A text.', tags: ['auth'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version B text.', tags: ['auth'], category: 'reference' });
    expect(fs.existsSync(historyDir('auth'))).toBe(true);

    expect(deletePage(tempDir, 'auth.md')).toBe(true);

    expect(fs.existsSync(historyDir('auth'))).toBe(false);
  });

  it('keeps at most 50 snapshot files and folds the older ones into one range marker', () => {
    for (let i = 1; i <= 53; i++) writeVersion(`version ${i}`);

    const files = fs.readdirSync(historyDir('rolling')).filter(name => name.endsWith('.md'));
    expect(files).toHaveLength(50);
    const rows = readRows('rolling');
    expect(rows.filter(row => row.merged !== undefined)).toHaveLength(1);
    expect(rows.filter(row => row.merged === undefined)).toHaveLength(50);
    expect(readPage(tempDir, 'rolling.md')?.frontmatter.revision).toBe(53);
  });

  it('writes no history directory and no revision field with the switch off', () => {
    delete process.env.OMC_WIKI_HISTORY;

    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version A text.', tags: ['auth'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Auth', content: 'Version B text.', tags: ['auth'], category: 'reference' });

    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', '.history'))).toBe(false);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.revision).toBeUndefined();
  });
});
