/**
 * Tests for imported_from, the record of the source entry an imported wiki page was made from. It is one JSON line in the
 * frontmatter; a value this version cannot read stays a raw line.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runWikiLifecycle } from '../lifecycle.js';
import { parseFrontmatter, readAllPages, readPage, serializePage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION, type WikiImportedFrom, type WikiPage, type WikiPageFrontmatter } from '../types.js';

const T0 = '2026-11-02T09:30:00.000Z';
const BODY = '\n# Port rule\n\nReservations keep port 8080.\n';

const IMPORTED: WikiImportedFrom = {
  system: 'reverie',
  id: 'rev-0001',
  layer: 'l2',
  subtype: 'feedback',
  created_at: T0,
  valid_from: T0,
  source: 'notes/ports.md',
  confidence: 0.82,
  superseded_by: 'rev-0002',
  edges: [{ kind: 'evidence', to: 'rev-0003', weight: 0.5 }],
  source_digest: 'src-digest-0001',
  page_digest: 'page-digest-0001',
};

function frontmatter(overrides: Partial<WikiPageFrontmatter> = {}): WikiPageFrontmatter {
  return {
    title: 'Port rule',
    tags: ['ports'],
    created: T0,
    updated: T0,
    sources: [],
    links: [],
    category: 'decision',
    confidence: 'medium',
    schemaVersion: WIKI_SCHEMA_VERSION,
    ...overrides,
  };
}

function page(overrides: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return { filename: 'ports.md', frontmatter: frontmatter(overrides), content: BODY };
}

/** The text of a page with one extra frontmatter line after the schema version line. */
function withLine(line: string): string {
  return serializePage(page()).replace('schemaVersion: 1\n', `schemaVersion: 1\n${line}\n`);
}

function parseOrThrow(text: string): { frontmatter: WikiPageFrontmatter; content: string } {
  const parsed = parseFrontmatter(text);
  if (parsed === null) throw new Error('the page text has no readable frontmatter');
  return parsed;
}

function rewrite(text: string): string {
  const parsed = parseOrThrow(text);
  return serializePage({ filename: 'ports.md', frontmatter: parsed.frontmatter, content: parsed.content });
}

describe('imported_from in the page text', () => {
  it('writes the record as one JSON line and reads it back unchanged', () => {
    const text = serializePage(page({ imported_from: IMPORTED }));

    expect(text.split('\n')).toContain(`imported_from: ${JSON.stringify(IMPORTED)}`);
    const parsed = parseOrThrow(text);
    expect(parsed.frontmatter.imported_from).toEqual(IMPORTED);
    expect(parsed.frontmatter.extra).toBeUndefined();
    expect(rewrite(text)).toBe(text);
  });

  it('reads the record from a page saved with CRLF line endings', () => {
    const text = serializePage(page({ imported_from: IMPORTED })).replace(/\n/g, '\r\n');

    const parsed = parseOrThrow(text);
    expect(parsed.frontmatter.imported_from).toEqual(IMPORTED);
    expect(parsed.frontmatter.imported_from?.confidence).toBe(0.82);
    expect(parsed.frontmatter.extra).toBeUndefined();
  });

  it('writes a page without the field exactly as before', () => {
    expect(serializePage(page())).toBe([
      '---',
      'title: "Port rule"',
      'tags: ["ports"]',
      `created: ${T0}`,
      `updated: ${T0}`,
      'sources: []',
      'links: []',
      'category: decision',
      'confidence: medium',
      'schemaVersion: 1',
      '---',
      '',
      '# Port rule',
      '',
      'Reservations keep port 8080.',
      '',
    ].join('\n'));
  });

  it('keeps a field of the record this version does not name, and writes it back unchanged', () => {
    const line = `imported_from: ${JSON.stringify({ ...IMPORTED, reviewed_by: 'rev-team-1' })}`;
    const text = withLine(line);

    const parsed = parseOrThrow(text);
    expect(parsed.frontmatter.imported_from).toMatchObject({ reviewed_by: 'rev-team-1' });
    expect(rewrite(text)).toBe(text);
  });

  it.each([
    'imported_from: {"system": "reverie"',
    'imported_from: {"system":"reverie","id":7,"layer":"l2"}',
    'imported_from: {"system":"reverie","id":"rev-0001"}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","confidence":"sure"}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","confidence":"0.82"}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","confidence":null}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","confidence":1e400}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","edges":[{"kind":null}]}',
    'imported_from: {"system":"reverie","id":"rev-0001","layer":"l2","edges":[{"kind":true}]}',
    'imported_from: ["reverie"]',
  ])('keeps a value this version cannot read as a raw line: %s', line => {
    const text = withLine(line);

    const parsed = parseOrThrow(text);
    expect(parsed.frontmatter.imported_from).toBeUndefined();
    expect(parsed.frontmatter.extra).toEqual([line]);
    expect(rewrite(text)).toBe(text);
  });

  it('keeps every line of a repeated key raw, and reads no record from them', () => {
    const line = `imported_from: ${JSON.stringify(IMPORTED)}`;
    const text = withLine(`${line}\n${line}`);

    const parsed = parseOrThrow(text);
    expect(parsed.frontmatter.imported_from).toBeUndefined();
    expect(parsed.frontmatter.extra).toEqual([line, line]);
    expect(rewrite(text)).toBe(text);
  });

  it('drops a raw imported_from line when a write sets the field', () => {
    const text = withLine('imported_from: {"system": "reverie"');
    const parsed = parseOrThrow(text);

    const written = serializePage({
      filename: 'ports.md',
      frontmatter: { ...parsed.frontmatter, imported_from: IMPORTED },
      content: parsed.content,
    });

    expect(written.split('\n').filter(line => line.startsWith('imported_from:'))).toEqual([`imported_from: ${JSON.stringify(IMPORTED)}`]);
  });
});

describe('imported_from through lifecycle operations', () => {
  let root: string;
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_MEMORY', 'OMC_WIKI_HISTORY'] as const;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'imported-from-')));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_WIKI_HISTORY = '1';
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function seedImported(filename: string): void {
    writePage(root, { filename, frontmatter: frontmatter({ imported_from: IMPORTED }), content: BODY });
  }

  it('keeps the field on the page a supersede replaces, and leaves it off the page that replaces it', () => {
    seedImported('old.md');
    writePage(root, { filename: 'new.md', frontmatter: frontmatter({ title: 'New rule' }), content: '\n# New rule\n\nNew text.\n' });

    runWikiLifecycle(root, {
      action: 'supersede', page: 'new.md', replaces: ['old.md'], expectedRevision: 1, requestId: 'sup-imported', reason: 'replaced',
    });

    expect(readPage(root, 'old.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'new.md', imported_from: IMPORTED });
    expect(readPage(root, 'new.md')?.frontmatter.imported_from).toBeUndefined();
  });

  it('keeps the field through an edit, and through the undo of the edit', () => {
    seedImported('old.md');

    runWikiLifecycle(root, {
      action: 'edit', page: 'old.md', content: 'Edited text.', expectedRevision: 1, requestId: 'req-edit-imported', reason: 'typo',
    });
    expect(readPage(root, 'old.md')?.frontmatter.imported_from).toEqual(IMPORTED);
    expect(readPage(root, 'old.md')?.content).toContain('Edited text.');

    runWikiLifecycle(root, { action: 'undo', target: 'req-edit-imported', requestId: 'req-undo-imported', reason: 'wrong edit' });
    expect(readPage(root, 'old.md')?.frontmatter.imported_from).toEqual(IMPORTED);
    expect(readPage(root, 'old.md')?.content).toContain('Reservations keep port 8080.');
  });

  it('leaves the field off the page a correction writes in place of the imported one', () => {
    seedImported('old.md');

    runWikiLifecycle(root, {
      action: 'correct', page: 'old.md', title: 'Port rule v2', content: 'New text.', expectedRevision: 1, requestId: 'req-correct-imported', reason: 'fixed',
    });

    expect(readPage(root, 'old.md')?.frontmatter.imported_from).toEqual(IMPORTED);
    const replacement = readAllPages(root).find(item => item.frontmatter.title === 'Port rule v2');
    expect(replacement).toBeDefined();
    expect(replacement?.frontmatter.imported_from).toBeUndefined();
  });
});
