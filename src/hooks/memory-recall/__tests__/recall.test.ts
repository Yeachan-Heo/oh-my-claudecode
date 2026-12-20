/**
 * Recall hook (OMC_MEMORY_RECALL): gate, candidates, dedupe, reminders, shadow, pre/post compaction.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { deletePage, writePage } from '../../wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../wiki/types.js';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { isPastQuestion, isUserPrompt, sanitizeQuery } from '../gate.js';
import { capLabelIndex, recalledBlock, pointerBlock, changesBlock, precompactBlock } from '../format.js';
import { runRecall, preCompactText, postCompactClear } from '../recall.js';
import { readShadowTail, shadowPath } from '../log.js';

const SESSION = 'session-recall-1';
const ON = { OMC_MEMORY_RECALL: 'on' };

let root: string;
let home: string;
let savedHome: string | undefined;
let savedConfig: string | undefined;

function wikiPage(filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      ...extra,
    },
  };
}

function deployPage(): WikiPage {
  return wikiPage('deploy.md', 'Deploy', 'Deploy notes in full.', {
    recall: true,
    recall_summary: 'Deploy tylko w czwartek po 14:00',
  });
}

const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'recall-root-'));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'recall-home-'));
  savedHome = process.env.HOME;
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

describe('gate and query', () => {
  it('detects past-tense questions in Polish and English and ignores plain requests', () => {
    expect(isPastQuestion(PAST_PROMPT)).toBe(true);
    expect(isPastQuestion('we decided on the port, remember?')).toBe(true);
    expect(isPastQuestion('last time we used pnpm, why was that?')).toBe(true);
    expect(isPastQuestion('napisz funkcję sortującą')).toBe(false);
  });

  it('skips slash commands, short prompts and prompts that are not the user words', () => {
    expect(isUserPrompt('/help me with the build please')).toBe(false);
    expect(isUserPrompt('too short')).toBe(false);
    expect(isUserPrompt('<task-notification> ' + PAST_PROMPT)).toBe(false);
    expect(isUserPrompt('Another Claude session sent a message: ' + PAST_PROMPT)).toBe(false);
    expect(isUserPrompt(PAST_PROMPT)).toBe(true);
  });

  it('removes code blocks and secrets and caps the query at 512 code points', () => {
    const query = sanitizeQuery('```\nconst x = 1\n```\napi_key=sk-abc123 and Bearer abcdef123456 ' + 'a'.repeat(900));
    expect(query).not.toContain('const x');
    expect(query).not.toContain('sk-abc123');
    expect(query).not.toContain('abcdef123456');
    expect([...query].length).toBeLessThanOrEqual(512);
  });
});

describe('injection through runRecall', () => {
  it('injects an approved page for a past question, inside the untrusted envelope', async () => {
    writePage(root, deployPage());
    const result = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(result.mode).toBe('on');
    expect(result.context).toContain('<recalled-memory>');
    expect(result.context).toContain('czwartek');
    expect(result.context).toContain('wiki:deploy');
  });

  it('injects nothing for a request that does not ask about the past', async () => {
    writePage(root, deployPage());
    const result = await runRecall({ root, sessionId: SESSION, prompt: 'napisz funkcję sortującą', env: ON, now: Date.now() });
    expect(result.context).toBeNull();
  });

  it('is off by default and when the turn is no-recall', async () => {
    writePage(root, deployPage());
    expect((await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: {}, now: Date.now() })).context).toBeNull();
    const noRecall = await runRecall({ root, sessionId: SESSION, prompt: `omc: no-recall ${PAST_PROMPT}`, env: { ...ON, OMC_OFF_RECORD: '1' }, now: Date.now() });
    expect(noRecall.context).toBeNull();
  });

  it('excludes conflicted and withdrawn pages', async () => {
    writePage(root, wikiPage('a.md', 'Conflicted', 'x', { recall: true, recall_summary: 'Deploy w piątek', conflicted: true }));
    writePage(root, wikiPage('b.md', 'Withdrawn', 'x', { recall: true, recall_summary: 'Deploy w sobotę', lifecycle: 'withdrawn' }));
    const result = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(result.context).toBeNull();
  });

  it('does not call the judge when the wiki search finds nothing', async () => {
    const savedIndex = process.env.OMC_MEMORY_INDEX;
    process.env.OMC_MEMORY_INDEX = '1';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    try {
      const result = await runRecall({
        root,
        sessionId: SESSION,
        prompt: PAST_PROMPT,
        env: { ...ON, OMC_MEMORY_JUDGE_URL: 'http://127.0.0.1:9/judge' },
        now: Date.now(),
      });
      expect(result.context).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (savedIndex === undefined) delete process.env.OMC_MEMORY_INDEX;
      else process.env.OMC_MEMORY_INDEX = savedIndex;
    }
  });

  it('injects approved directives and notes from the project memory', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
      customNotes: [],
    }));
    const result = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(result.context).toContain('Deploy only on Thursdays');
  });

  it('does not inject the same item twice within the dedupe window', async () => {
    writePage(root, deployPage());
    const first = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    const second = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(first.context).not.toBeNull();
    expect(second.context).toBeNull();
  });

  it('adds one reminder when an injected page is deleted, then no more', async () => {
    writePage(root, deployPage());
    await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    deletePage(root, 'deploy.md');
    const reminded = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(reminded.context?.match(/No longer in memory/g)?.length).toBe(1);
    expect(reminded.context).toContain('wiki:deploy');
    const after = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(after.context ?? '').not.toContain('No longer in memory');
  });

  it('writes a shadow row and injects nothing in shadow mode', async () => {
    writePage(root, deployPage());
    const result = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: { OMC_MEMORY_RECALL: 'shadow' }, now: Date.now() });
    expect(result.mode).toBe('shadow');
    expect(result.context).toBeNull();
    const rows = readShadowTail(root, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0].candidates).toContain('wiki:deploy');
    expect(existsSync(shadowPath(root))).toBe(true);
  });

  it('lists the injected items for the pre-compaction summary and clears dedupe after compaction', async () => {
    writePage(root, deployPage());
    await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    const summary = preCompactText(root, SESSION);
    expect(summary).toContain('wiki:deploy');
    expect(summary.length).toBeLessThanOrEqual(1500);
    postCompactClear(root, SESSION);
    const again = await runRecall({ root, sessionId: SESSION, prompt: PAST_PROMPT, env: ON, now: Date.now() });
    expect(again.context).toContain('czwartek');
    expect(preCompactText(root, 'session-without-items')).toBe('');
  });
});

describe('bounded blocks', () => {
  it('keeps the recalled block within 1200 bytes, 3 items and 220 characters each', () => {
    const items = Array.from({ length: 5 }, (_, i) => ({ id: `wiki:p${i}`, text: 'z'.repeat(1000) }));
    const block = recalledBlock(items);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(1200);
    expect(block.match(/wiki:p\d/g)?.length).toBe(3);
    for (const line of block.split('\n').filter(l => l.includes('wiki:p'))) {
      expect([...line].length).toBeLessThanOrEqual(220);
    }
  });

  it('keeps the pointer, change and label blocks within their limits', () => {
    const titles = Array.from({ length: 40 }, (_, i) => ({ id: `wiki:t${i}`, title: 'T'.repeat(80) }));
    expect(Buffer.byteLength(pointerBlock(titles), 'utf8')).toBeLessThanOrEqual(300);
    const changes = Array.from({ length: 20 }, (_, i) => ({ id: `wiki:c${i}`, removed: true }));
    expect(Buffer.byteLength(changesBlock(changes), 'utf8')).toBeLessThanOrEqual(600);
    expect(precompactBlock([{ id: 'wiki:x', preview: 'y'.repeat(400) }]).length).toBeLessThanOrEqual(1500);
    expect(capLabelIndex('a'.repeat(5000)).length).toBeLessThanOrEqual(4000);
  });
});

function projectMemory(overrides: Record<string, unknown>) {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  } as never;
}
