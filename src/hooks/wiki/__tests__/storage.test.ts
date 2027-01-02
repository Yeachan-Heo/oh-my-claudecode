/**
 * Tests for Wiki Storage
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import {
  getWikiDir,
  ensureWikiDir,
  isActivePage,
  resolvePageFilenameInDir,
  parseFrontmatter,
  serializePage,
  readPage,
  listPages,
  readAllPages,
  readIndex,
  readLog,
  writePage,
  deletePage,
  appendLog,
  titleToSlug,
  withWikiLock,
  renderIndex,
  updateIndexUnsafe,
} from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import type { WikiPage } from '../types.js';

// The yaml package is loaded with createRequire. The flag makes that load fail as it does in a plugin copy without node_modules.
const yamlMissing = vi.hoisted(() => ({ value: false }));
vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (filename: string | URL) => {
      const load = actual.createRequire(filename);
      const guarded = (id: string) => {
        if (yamlMissing.value && id === 'yaml') {
          throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
        }
        return load(id);
      };
      return guarded as unknown as ReturnType<typeof actual.createRequire>;
    },
  };
});

function makePage(overrides: Partial<WikiPage> = {}): WikiPage {
  return {
    filename: 'test-page.md',
    frontmatter: {
      title: 'Test Page',
      tags: ['test'],
      created: '2025-01-01T00:00:00.000Z',
      updated: '2025-01-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'reference',
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: '\n# Test Page\n\nSome content here.\n',
    ...overrides,
  };
}

describe('Wiki Storage', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-storage-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  describe('getWikiDir', () => {
    it('should return .omc/wiki path', () => {
      const dir = getWikiDir(tempDir);
      expect(dir).toBe(path.join(tempDir, '.omc', 'wiki'));
    });
  });

  describe('ensureWikiDir', () => {
    it('should create wiki directory', () => {
      const dir = ensureWikiDir(tempDir);
      expect(fs.existsSync(dir)).toBe(true);
    });

    it('should create .gitignore with wiki/ entry', () => {
      ensureWikiDir(tempDir);
      const gitignorePath = path.join(tempDir, '.omc', '.gitignore');
      expect(fs.existsSync(gitignorePath)).toBe(true);
      expect(fs.readFileSync(gitignorePath, 'utf-8')).toContain('wiki/');
    });

    it('should append to existing .gitignore', () => {
      const omcDir = path.join(tempDir, '.omc');
      fs.mkdirSync(omcDir, { recursive: true });
      fs.writeFileSync(path.join(omcDir, '.gitignore'), 'state/\n');

      ensureWikiDir(tempDir);
      const content = fs.readFileSync(path.join(omcDir, '.gitignore'), 'utf-8');
      expect(content).toContain('state/');
      expect(content).toContain('wiki/');
    });

    it('should not duplicate wiki/ in .gitignore', () => {
      const omcDir = path.join(tempDir, '.omc');
      fs.mkdirSync(omcDir, { recursive: true });
      fs.writeFileSync(path.join(omcDir, '.gitignore'), 'wiki/\n');

      ensureWikiDir(tempDir);
      const content = fs.readFileSync(path.join(omcDir, '.gitignore'), 'utf-8');
      const matches = content.match(/wiki\//g);
      expect(matches?.length).toBe(1);
    });
  });

  describe('memory location (OMC_MEMORY=1)', () => {
    let previousMemory: string | undefined;
    let previousHistory: string | undefined;

    beforeEach(() => {
      previousMemory = process.env.OMC_MEMORY;
      previousHistory = process.env.OMC_WIKI_HISTORY;
      process.env.OMC_MEMORY = '1';
      delete process.env.OMC_WIKI_HISTORY;
    });

    afterEach(() => {
      if (previousMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = previousMemory;
      if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
      else process.env.OMC_WIKI_HISTORY = previousHistory;
    });

    it('puts the wiki of a folder outside git under that folder', () => {
      const project = path.join(tempDir, 'project');
      fs.mkdirSync(project);
      expect(getWikiDir(project)).toBe(path.join(fs.realpathSync(project), '.omc', 'wiki'));
    });

    it('keeps the pages of two folders outside git apart', () => {
      const a = path.join(tempDir, 'a');
      const b = path.join(tempDir, 'b');
      fs.mkdirSync(a);
      fs.mkdirSync(b);

      writePage(a, makePage({ filename: 'only-a.md' }));

      expect(listPages(a)).toEqual(['only-a.md']);
      expect(listPages(b)).toEqual([]);
    });

    it('refuses the home directory as the project', () => {
      expect(() => getWikiDir(tempDir)).toThrow(/Memory location refused/);
    });

    it('ignores wiki/ in the .omc of the folder', () => {
      const project = path.join(tempDir, 'project');
      fs.mkdirSync(project);

      ensureWikiDir(project);

      expect(fs.readFileSync(path.join(project, '.omc', '.gitignore'), 'utf-8')).toContain('wiki/');
    });
  });

  describe('isActivePage', () => {
    let previousMemory: string | undefined;
    let previousHistory: string | undefined;

    beforeEach(() => {
      previousMemory = process.env.OMC_MEMORY;
      previousHistory = process.env.OMC_WIKI_HISTORY;
      delete process.env.OMC_MEMORY;
      delete process.env.OMC_WIKI_HISTORY;
    });

    afterEach(() => {
      if (previousMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = previousMemory;
      if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
      else process.env.OMC_WIKI_HISTORY = previousHistory;
    });

    it('does not serve a superseded or withdrawn page while the history switch is off', () => {
      const frontmatter = makePage().frontmatter;
      expect(isActivePage(makePage({ frontmatter: { ...frontmatter, lifecycle: 'superseded' as const, superseded_by: 'new.md' } }))).toBe(false);
      expect(isActivePage(makePage({ frontmatter: { ...frontmatter, lifecycle: 'withdrawn' as const } }))).toBe(false);
      expect(isActivePage(makePage())).toBe(true);
    });
  });

  describe('resolvePageFilenameInDir', () => {
    it('finds a page saved under the name an older version gave it', () => {
      const title = 'JWT 만료 정책';
      writePage(tempDir, makePage({ filename: 'jwt.md', frontmatter: { ...makePage().frontmatter, title } }));

      expect(resolvePageFilenameInDir(path.join(tempDir, '.omc', 'wiki'), title)).toBe('jwt.md');
    });

    it('gives the current name for a title with no page yet', () => {
      const title = 'JWT 만료 정책';

      expect(resolvePageFilenameInDir(path.join(tempDir, '.omc', 'wiki'), title)).toBe(titleToSlug(title));
    });
  });

  describe('frontmatter lines the serializer does not write', () => {
    it('keeps a block-scalar evidence and a nested title under about as raw lines, and writes them back', () => {
      const raw = `---
title: "Right"
tags: ["test"]
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
sources: []
links: []
category: reference
confidence: medium
schemaVersion: 1
evidence: |
  a quoted line
about:
  title: Wrong
---
body`;

      const parsed = parseFrontmatter(raw);
      if (parsed === null) throw new Error('frontmatter did not parse');
      expect(parsed.frontmatter.title).toBe('Right');
      expect(parsed.frontmatter.evidence).toBeUndefined();
      expect(parsed.frontmatter.about).toEqual([]);
      expect(parsed.frontmatter.extra).toEqual(['evidence: |', '  a quoted line', 'about:', '  title: Wrong']);
      const written = serializePage({ filename: 'test-page.md', frontmatter: parsed.frontmatter, content: parsed.content });
      expect(written.endsWith('evidence: |\n  a quoted line\nabout:\n  title: Wrong\n---\nbody')).toBe(true);
      expect(parseFrontmatter(written)!.frontmatter.extra).toEqual(parsed.frontmatter.extra);
    });

    it('reads a block list under about as the list', () => {
      const raw = '---\ntitle: "Right"\nabout:\n  - "Deploy"\n---\nbody\n';

      const parsed = parseFrontmatter(raw);
      if (parsed === null) throw new Error('frontmatter did not parse');
      expect(parsed.frontmatter.title).toBe('Right');
      expect(parsed.frontmatter.about).toEqual(['Deploy']);
      expect(serializePage({ filename: 'test-page.md', frontmatter: parsed.frontmatter, content: parsed.content })).toContain('about: ["Deploy"]');
    });

    it('keeps a scalar about through a parse and a write', () => {
      const raw = '---\ntitle: "Right"\nabout: Billing service\ncreated: 2025-01-01T00:00:00.000Z\nupdated: 2025-01-01T00:00:00.000Z\n---\nbody';

      const parsed = parseFrontmatter(raw);
      if (parsed === null) throw new Error('frontmatter did not parse');
      expect(parsed.frontmatter.extra).toEqual(['about: Billing service']);
      const written = serializePage({ filename: 'test-page.md', frontmatter: parsed.frontmatter, content: parsed.content });
      expect(written).toContain('\nabout: Billing service\n');
      expect(written.match(/^about:/gm)).toHaveLength(1);
      expect(parseFrontmatter(written)!.frontmatter.extra).toEqual(['about: Billing service']);
    });

    it('keeps a block-scalar about through a parse and a write', () => {
      const raw = '---\ntitle: "Right"\nabout: |\n  Billing service\n  owns invoices\ncreated: 2025-01-01T00:00:00.000Z\nupdated: 2025-01-01T00:00:00.000Z\n---\nbody';

      const parsed = parseFrontmatter(raw);
      if (parsed === null) throw new Error('frontmatter did not parse');
      expect(parsed.frontmatter.extra).toEqual(['about: |', '  Billing service', '  owns invoices']);
      const written = serializePage({ filename: 'test-page.md', frontmatter: parsed.frontmatter, content: parsed.content });
      expect(written).toContain('\nabout: |\n  Billing service\n  owns invoices\n');
      expect(parseFrontmatter(written)!.frontmatter.extra).toEqual(['about: |', '  Billing service', '  owns invoices']);
    });

    it('replaces a scalar about when the caller sets or clears the list', () => {
      const raw = '---\ntitle: "Right"\nabout: Billing service\ncreated: 2025-01-01T00:00:00.000Z\nupdated: 2025-01-01T00:00:00.000Z\n---\nbody';

      const set = parseFrontmatter(raw);
      if (set === null) throw new Error('frontmatter did not parse');
      set.frontmatter.about = ['Deploy'];
      const written = serializePage({ filename: 'test-page.md', frontmatter: set.frontmatter, content: set.content });
      expect(written).toContain('about: ["Deploy"]');
      expect(written).not.toContain('Billing service');

      const cleared = parseFrontmatter(raw);
      if (cleared === null) throw new Error('frontmatter did not parse');
      cleared.frontmatter.about = [];
      const clearedWritten = serializePage({ filename: 'test-page.md', frontmatter: cleared.frontmatter, content: cleared.content });
      expect(clearedWritten).not.toContain('about');
      expect(clearedWritten).not.toContain('Billing service');
    });
  });

  describe('titleToSlug', () => {
    it('should convert title to lowercase slug with .md', () => {
      expect(titleToSlug('Auth Architecture')).toBe('auth-architecture.md');
    });

    it('should strip special characters', () => {
      expect(titleToSlug('Hello, World!')).toBe('hello-world.md');
    });

    it('should truncate long slugs', () => {
      const longTitle = 'a'.repeat(100);
      const slug = titleToSlug(longTitle);
      // 64 chars + .md = 67
      expect(slug.length).toBeLessThanOrEqual(67);
    });

    it('should strip leading/trailing hyphens', () => {
      expect(titleToSlug('---test---')).toBe('test.md');
    });
  });

  describe('parseFrontmatter', () => {
    it('should parse valid frontmatter', () => {
      const raw = `---
title: "Test Page"
tags: ["tag1", "tag2"]
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
sources: []
links: []
category: reference
confidence: medium
schemaVersion: 1
---
# Content here`;

      const result = parseFrontmatter(raw);
      expect(result).not.toBeNull();
      expect(result!.frontmatter.title).toBe('Test Page');
      expect(result!.frontmatter.tags).toEqual(['tag1', 'tag2']);
      expect(result!.frontmatter.category).toBe('reference');
      expect(result!.content).toBe('# Content here');
    });

    it('should return null for invalid frontmatter', () => {
      expect(parseFrontmatter('no frontmatter here')).toBeNull();
    });

    it('reads lists written as "- item" lines under their key, indented or not', () => {
      const parsed = parseFrontmatter(`---
title: T
tags:
  - t1
  - t2
sources:
  - a.md
  - b.md
supersedes:
- old.md
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.tags).toEqual(['t1', 't2']);
      expect(parsed!.frontmatter.sources).toEqual(['a.md', 'b.md']);
      expect(parsed!.frontmatter.supersedes).toEqual(['old.md']);
      expect(parsed!.frontmatter.extra).toBeUndefined();
      expect(parsed!.content).toBe('body');
    });

    it('reads a list whose key line holds only a comment as the list under that key', () => {
      const parsed = parseFrontmatter(`---
title: T
tags: # my tags
  - t1
  - t2
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.tags).toEqual(['t1', 't2']);
      expect(parsed!.frontmatter.extra).toBeUndefined();
    });

    it('reads 007, 1.10 and true in a block list as the text written', () => {
      const parsed = parseFrontmatter(`---
title: T
sources:
  - 007
  - 1.10
  - true
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.sources).toEqual(['007', '1.10', 'true']);
      const again = parseFrontmatter(serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content }));
      expect(again!.frontmatter.sources).toEqual(['007', '1.10', 'true']);
    });

    it('keeps a non-item line under a block list through a read and a write', () => {
      const raw = `---
title: T
supersedes:
  - old.md
date created: 2025-01-01
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`;
      const parsed = parseFrontmatter(raw);

      expect(parsed!.frontmatter.supersedes).toEqual(['old.md']);
      expect(parsed!.frontmatter.extra).toEqual(['date created: 2025-01-01']);
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });
      expect(written.match(/^supersedes: \["old\.md"\]$/gm)).toHaveLength(1);
      expect(written.match(/^date created: 2025-01-01$/gm)).toHaveLength(1);
    });

    it('reads the items of a block list with a comment line under it', () => {
      const raw = `---
title: T
supersedes:
  - old.md
  # note
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`;
      const parsed = parseFrontmatter(raw);

      expect(parsed!.frontmatter.supersedes).toEqual(['old.md']);
      expect(parsed!.frontmatter.extra).toBeUndefined();
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });
      expect(written.match(/^supersedes: \["old\.md"\]$/gm)).toHaveLength(1);
    });

    it('keeps the block lists as raw lines when the yaml package cannot be loaded', () => {
      yamlMissing.value = true;
      try {
        const parsed = parseFrontmatter(`---
title: T
tags:
  - t1
sources:
  - a.md
supersedes:
  - old.md
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

        expect(parsed).not.toBeNull();
        expect(parsed!.frontmatter.title).toBe('T');
        expect(parsed!.frontmatter.tags).toEqual([]);
        expect(parsed!.frontmatter.sources).toEqual([]);
        expect(parsed!.frontmatter.supersedes).toEqual([]);
        expect(parsed!.frontmatter.extra).toEqual(['tags:', '  - t1', 'sources:', '  - a.md', 'supersedes:', '  - old.md']);
        expect(parsed!.content).toBe('body');
      } finally {
        yamlMissing.value = false;
      }
    });

    it('writes each item of a block list once', () => {
      const parsed = parseFrontmatter(`---
title: T
sources:
  - a.md
supersedes:
  - old.md
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });

      expect(written.match(/a\.md/g)).toHaveLength(1);
      expect(written.match(/old\.md/g)).toHaveLength(1);
      const again = parseFrontmatter(written);
      expect(again!.frontmatter.sources).toEqual(['a.md']);
      expect(again!.frontmatter.supersedes).toEqual(['old.md']);
      expect(again!.frontmatter.extra).toBeUndefined();
    });

    it('reads a page whose list under sources is invalid YAML as before', () => {
      const parsed = parseFrontmatter(`---
title: T
tags: [t]
sources:
  - a: [
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed).not.toBeNull();
      expect(parsed!.frontmatter.title).toBe('T');
      expect(parsed!.frontmatter.tags).toEqual(['t']);
      expect(parsed!.frontmatter.sources).toEqual([]);
      expect(parsed!.content).toBe('body');
      expect(parseFrontmatter(serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content }))).not.toBeNull();
    });

    it('keeps the lines of a supersedes list that is invalid YAML as raw extra lines', () => {
      const parsed = parseFrontmatter(`---
title: T
supersedes:
  - a: [
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.supersedes).toEqual([]);
      expect(parsed!.frontmatter.extra).toEqual(['supersedes:', '  - a: [']);
    });

    it('reads an empty aliases, links or merged_from key as an empty list, and keeps no raw line of it', () => {
      const parsed = parseFrontmatter(`---
title: T
aliases:
links:
merged_from:
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.aliases ?? []).toEqual([]);
      expect(parsed!.frontmatter.links).toEqual([]);
      expect(parsed!.frontmatter.merged_from ?? []).toEqual([]);
      expect(parsed!.frontmatter.extra).toBeUndefined();
    });

    it('reads an empty key in a CRLF page as an empty list, and writes no empty key line back', () => {
      const raw = ['---', 'title: T', 'aliases:', 'links:', 'created: 2025-01-01T00:00:00.000Z', 'updated: 2025-01-01T00:00:00.000Z', '---', 'body'].join('\r\n');
      const parsed = parseFrontmatter(raw);

      expect(parsed!.frontmatter.links).toEqual([]);
      expect(parsed!.frontmatter.extra).toBeUndefined();
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });
      expect(written).not.toMatch(/^(aliases|links|merged_from):$/m);
      expect(parseFrontmatter(written)!.frontmatter.extra).toBeUndefined();
    });

    it('reads a quoted " #" item and a comment line in a block list, and writes the items', () => {
      const parsed = parseFrontmatter(`---
title: T
sources:
  # the sources
  - "Issue #12"
  - a.md
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);

      expect(parsed!.frontmatter.sources).toEqual(['Issue #12', 'a.md']);
      expect(parsed!.frontmatter.extra).toBeUndefined();
      const again = parseFrontmatter(serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content }));
      expect(again!.frontmatter.sources).toEqual(['Issue #12', 'a.md']);
    });

    it('keeps an unreadable tags list through a write, with no empty tags line beside it', () => {
      const parsed = parseFrontmatter(`---
title: T
tags:
  - a: [
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });

      expect(written.match(/^tags:$/gm)).toHaveLength(1);
      expect(written.match(/^  - a: \[$/gm)).toHaveLength(1);
      expect(written).not.toContain('tags: []');
      expect(parseFrontmatter(written)!.frontmatter.extra).toEqual(['tags:', '  - a: [']);
    });

    it('writes the list the caller sets in place of an unreadable one', () => {
      const parsed = parseFrontmatter(`---
title: T
sources:
  - a: [
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);
      parsed!.frontmatter.sources = ['b.md'];
      const written = serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content });

      expect(written).toContain('sources: ["b.md"]');
      expect(written).not.toContain('  - a: [');
    });

    it('does not bring back an unreadable list the caller cleared or replaced', () => {
      const parsed = parseFrontmatter(`---
title: T
supersedes:
  - a: [
tags:
  - a: [
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
body`);
      const cleared = { ...parsed!.frontmatter, supersedes: undefined, tags: [] as string[] };
      const written = serializePage({ filename: 'x.md', frontmatter: cleared, content: parsed!.content });

      expect(written).not.toContain('supersedes');
      expect(written).not.toContain('  - a: [');
      expect(written.match(/^tags: \[\]$/gm)).toHaveLength(1);
    });

    it('writes a page with inline lists and unknown keys back unchanged', () => {
      const raw = `---
title: "Plain"
tags: ["a", "b"]
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-02T00:00:00.000Z
sources: ["s1"]
links: []
category: reference
confidence: medium
schemaVersion: 1
custom_key: keep me
custom_list:
  - x
---
Body`;
      const parsed = parseFrontmatter(raw);
      const written = serializePage({ filename: 'plain.md', frontmatter: parsed!.frontmatter, content: parsed!.content });

      expect(written).toBe(raw);
      expect(parseFrontmatter(written)!.frontmatter).toEqual(parsed!.frontmatter);
    });

    it('reads recall and conflicted written as True or yes, and does not read no as true', () => {
      const parsed = parseFrontmatter(`---
title: T
recall: True
conflicted: yes
---
body`);

      expect(parsed!.frontmatter.recall).toBe(true);
      expect(parsed!.frontmatter.conflicted).toBe(true);
      expect(parseFrontmatter(`---
title: T
recall: no
---
body`)!.frontmatter.recall).toBeUndefined();
    });

    it('reads a page with a key after tags and a relation whose evidence holds " #", and keeps tags and the relation through a write', () => {
      const parsed = parseFrontmatter(`---
title: "Issue page"
tags: [a]
date created: 2025-01-01
relations: [{"rel":"fixes","to":"billing.md","source":"s1","evidence":"Alice fixed issue #12 in Billing."}]
created: 2025-01-01T00:00:00.000Z
updated: 2025-01-01T00:00:00.000Z
---
# Content here`);

      expect(parsed).not.toBeNull();
      expect(parsed!.frontmatter.tags).toEqual(['a']);
      expect(parsed!.frontmatter.relations).toEqual([{ rel: 'fixes', to: 'billing.md', source: 's1', evidence: 'Alice fixed issue #12 in Billing.' }]);
      const again = parseFrontmatter(serializePage({ filename: 'x.md', frontmatter: parsed!.frontmatter, content: parsed!.content }));
      expect(again!.frontmatter.tags).toEqual(['a']);
      expect(again!.frontmatter.relations).toEqual(parsed!.frontmatter.relations);
    });

    it('keeps an unreadable relations line through a write when a readable relations line follows it', () => {
      const raw = [
        '---',
        'title: "Alice"',
        'tags: [a]',
        'relations: [not json',
        'relations: [{"rel":"fixes","to":"billing.md","source":"s1","evidence":"Alice fixed billing."}]',
        'created: 2025-01-01T00:00:00.000Z',
        'updated: 2025-01-01T00:00:00.000Z',
        '---',
        '# Alice',
      ].join('\n');

      const parsed = parseFrontmatter(raw);
      expect(parsed).not.toBeNull();
      expect(parsed!.frontmatter.relations).toBeUndefined();
      expect(parsed!.frontmatter.extra).toEqual([
        'relations: [not json',
        'relations: [{"rel":"fixes","to":"billing.md","source":"s1","evidence":"Alice fixed billing."}]',
      ]);

      const written = serializePage({ filename: 'alice.md', frontmatter: parsed!.frontmatter, content: parsed!.content });
      expect(written.match(/^relations:/gm)).toHaveLength(2);
      expect(written).toContain('\nrelations: [not json\n');
      expect(parseFrontmatter(written)!.frontmatter.extra).toEqual(parsed!.frontmatter.extra);
    });

    it('should return null for missing --- delimiters', () => {
      expect(parseFrontmatter('---\ntitle: test')).toBeNull();
    });
  });

  describe('serializePage + parseFrontmatter roundtrip', () => {
    it('should roundtrip a page', () => {
      const page = makePage();
      const serialized = serializePage(page);
      const parsed = parseFrontmatter(serialized);

      expect(parsed).not.toBeNull();
      expect(parsed!.frontmatter.category).toBe(page.frontmatter.category);
      expect(parsed!.frontmatter.confidence).toBe(page.frontmatter.confidence);
      expect(parsed!.content).toBe(page.content);
    });

    it('should handle titles with quotes', () => {
      const page = makePage({
        frontmatter: {
          ...makePage().frontmatter,
          title: 'My "Special" Page',
        },
      });
      const serialized = serializePage(page);
      const parsed = parseFrontmatter(serialized);

      expect(parsed).not.toBeNull();
      expect(parsed!.frontmatter.title).toBe('My "Special" Page');
    });
  });

  describe('writePage + readPage', () => {
    it('should write and read a page', () => {
      const page = makePage();
      writePage(tempDir, page);

      const read = readPage(tempDir, 'test-page.md');
      expect(read).not.toBeNull();
      expect(read!.frontmatter.category).toBe('reference');
      expect(read!.content).toContain('Some content here');
    });

    it('should return null for non-existent page', () => {
      ensureWikiDir(tempDir);
      expect(readPage(tempDir, 'non-existent.md')).toBeNull();
    });

    it('should reject path traversal in readPage', () => {
      ensureWikiDir(tempDir);
      expect(readPage(tempDir, '../../etc/passwd')).toBeNull();
      expect(readPage(tempDir, '../.env')).toBeNull();
      expect(readPage(tempDir, 'foo/../../bar.md')).toBeNull();
    });

    it('should reject path traversal in deletePage', () => {
      ensureWikiDir(tempDir);
      expect(deletePage(tempDir, '../../etc/passwd')).toBe(false);
      expect(deletePage(tempDir, '../important.txt')).toBe(false);
    });

    it('should reject path traversal in writePage', () => {
      expect(() => {
        writePage(tempDir, makePage({ filename: '../../evil.md' }));
      }).toThrow('Invalid wiki page filename');
    });
  });

  describe('listPages', () => {
    it('should list page files excluding index.md and log.md', () => {
      ensureWikiDir(tempDir);
      const wikiDir = getWikiDir(tempDir);

      fs.writeFileSync(path.join(wikiDir, 'page-a.md'), '---\ntitle: A\n---\ncontent');
      fs.writeFileSync(path.join(wikiDir, 'page-b.md'), '---\ntitle: B\n---\ncontent');
      fs.writeFileSync(path.join(wikiDir, 'index.md'), '# Index');
      fs.writeFileSync(path.join(wikiDir, 'log.md'), '# Log');

      const pages = listPages(tempDir);
      expect(pages).toEqual(['page-a.md', 'page-b.md']);
    });

    it('should return empty for non-existent wiki dir', () => {
      expect(listPages(tempDir)).toEqual([]);
    });
  });

  describe('readAllPages', () => {
    it('should read all valid pages', () => {
      writePage(tempDir, makePage({ filename: 'page-1.md' }));
      writePage(tempDir, makePage({
        filename: 'page-2.md',
        frontmatter: {
          ...makePage().frontmatter,
          title: 'Page 2',
          category: 'architecture',
        },
      }));

      const pages = readAllPages(tempDir);
      expect(pages.length).toBe(2);
    });
  });

  describe('deletePage', () => {
    it('should delete an existing page', () => {
      writePage(tempDir, makePage());
      const result = deletePage(tempDir, 'test-page.md');
      expect(result).toBe(true);
      expect(readPage(tempDir, 'test-page.md')).toBeNull();
    });

    it('should return false for non-existent page', () => {
      ensureWikiDir(tempDir);
      expect(deletePage(tempDir, 'non-existent.md')).toBe(false);
    });
  });

  describe('appendLog', () => {
    it('should create log file on first append', () => {
      ensureWikiDir(tempDir);
      appendLog(tempDir, {
        timestamp: '2025-01-01T00:00:00.000Z',
        operation: 'add',
        pagesAffected: ['test.md'],
        summary: 'Added test page',
      });

      const log = readLog(tempDir);
      expect(log).not.toBeNull();
      expect(log).toContain('Added test page');
      expect(log).toContain('# Wiki Log');
    });

    it('should append to existing log', () => {
      ensureWikiDir(tempDir);
      appendLog(tempDir, {
        timestamp: '2025-01-01T00:00:00.000Z',
        operation: 'add',
        pagesAffected: ['a.md'],
        summary: 'First entry',
      });
      appendLog(tempDir, {
        timestamp: '2025-01-02T00:00:00.000Z',
        operation: 'delete',
        pagesAffected: ['b.md'],
        summary: 'Second entry',
      });

      const log = readLog(tempDir);
      expect(log).toContain('First entry');
      expect(log).toContain('Second entry');
    });
  });

  describe('updateIndexUnsafe', () => {
    it('should generate index grouped by category', () => {
      writePage(tempDir, makePage({
        filename: 'arch.md',
        frontmatter: { ...makePage().frontmatter, title: 'Arch', category: 'architecture' },
      }));
      writePage(tempDir, makePage({
        filename: 'ref.md',
        frontmatter: { ...makePage().frontmatter, title: 'Ref', category: 'reference' },
      }));

      withWikiLock(tempDir, () => { updateIndexUnsafe(tempDir); });

      const index = readIndex(tempDir);
      expect(index).not.toBeNull();
      expect(index).toContain('## architecture');
      expect(index).toContain('## reference');
      expect(index).toContain('[Arch](arch.md)');
      expect(index).toContain('[Ref](ref.md)');
    });
  });

  describe('renderIndex', () => {
    it('marks a page whose lifecycle this version does not know, and leaves the other pages as they are', () => {
      const known = makePage({
        filename: 'known.md',
        frontmatter: { ...makePage().frontmatter, title: 'Known', category: 'reference' },
        content: 'Known summary.\n',
      });
      const unknown = makePage({
        filename: 'unknown.md',
        frontmatter: { ...makePage().frontmatter, title: 'Unknown', category: 'reference', extra: ['lifecycle: parked'] },
        content: 'Unknown summary.\n',
      });

      const text = renderIndex([known, unknown], '2025-01-02T00:00:00.000Z');

      expect(text).toContain('- [Known](known.md) — Known summary.\n');
      expect(text).toContain('- [Unknown](unknown.md) — Unknown summary. (lifecycle this version does not know)\n');
    });

    it('renders a plain page exactly as before', () => {
      const known = makePage({
        filename: 'known.md',
        frontmatter: { ...makePage().frontmatter, title: 'Known', category: 'reference' },
        content: 'Known summary.\n',
      });

      expect(renderIndex([known], '2025-01-02T00:00:00.000Z')).toBe(
        '# Wiki Index\n\n> 1 pages | Last updated: 2025-01-02T00:00:00.000Z\n\n## reference\n\n- [Known](known.md) — Known summary.\n',
      );
    });
  });

  describe('withWikiLock', () => {
    it('should return value from callback', () => {
      const result = withWikiLock(tempDir, () => 42);
      expect(result).toBe(42);
    });

    it('should propagate errors from callback', () => {
      expect(() => {
        withWikiLock(tempDir, () => { throw new Error('test error'); });
      }).toThrow('test error');
    });
  });
});
