/**
 * The memory context of a session start: the block limits, the omission line, and the consent filter the start shares with the
 * recall. The real stores run: wiki pages, the approvals file, project memory and the notepad, all under a temporary home.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import { mkdirSync, realpathSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { approvalStorePath, approveEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { setTunerMode } from '../../../features/tuner/state.js';
import { writePage } from '../../wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../wiki/types.js';
import { loadApprovedCandidates } from '../../memory-recall/candidates.js';
import { runRecall } from '../../memory-recall/recall.js';
import { readState } from '../../memory-recall/state.js';
import { composeMemoryContext } from '../index.js';
import { charsOf, selectBlock, type BlockItem } from '../select.js';

const OLD = '2000-01-01T00:00:00.000Z';
const OMIT_LINE = 'memory items omitted; use recall_search';
const SESSION = 'session-memory-context';
const MEMORY_ON = { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'on' };

let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'memctx-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'memctx-home-')));
  savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    OMC_MEMORY: process.env.OMC_MEMORY,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  delete process.env.OMC_MEMORY;
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
});

afterEach(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

function pageOf(filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: OLD,
      updated: OLD,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      ...extra,
    },
  };
}

/** Approves a page as memory_save and `omc memory approve` do: with the sha256 of the whole file. */
function approve(filename: string): void {
  const entry = readEntry(root, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(root, filename, entry.sha256);
}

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

function setMemory(on: boolean): void {
  if (on) process.env.OMC_MEMORY = '1';
  else delete process.env.OMC_MEMORY;
}

function writeNotepad(priority: string): void {
  mkdirSync(path.join(root, '.omc'), { recursive: true });
  writeFileSync(path.join(root, '.omc', 'notepad.md'), `## Priority Context\n\n${priority}\n\n## Working Memory\n`);
}

/** The text of the blocks of a start, in order. */
function textOf(start: { blocks: Array<{ text: string }> }): string {
  return start.blocks.map(block => block.text).join('\n');
}

describe('selectBlock', () => {
  it('keeps whole items within the limit and ends with the count of the ones left out', () => {
    const items: BlockItem[] = Array.from({ length: 10 }, () => ({ line: 'x'.repeat(20) }));
    const block = selectBlock(items, 120);
    const lines = block.text.split('\n');
    expect(lines[lines.length - 1]).toMatch(/^\d+ memory items omitted; use recall_search$/);
    expect(block.omitted).toBe(10 - (lines.length - 1));
    expect(block.omitted).toBeGreaterThan(0);
    expect(charsOf(block.text)).toBeLessThanOrEqual(120);
    for (const line of lines.slice(0, -1)) expect(line).toBe('x'.repeat(20));
  });

  it('counts CJK characters as characters, not bytes', () => {
    // 400 CJK characters are 1200 bytes: two lines fit in 900 characters, and a third does not.
    const items: BlockItem[] = [{ line: '漢'.repeat(400) }, { line: '漢'.repeat(400) }, { line: '漢'.repeat(400) }];
    const block = selectBlock(items, 900);
    expect(block.omitted).toBe(1);
    expect(block.text.split('\n').slice(0, 2)).toEqual(['漢'.repeat(400), '漢'.repeat(400)]);
    expect(charsOf(block.text)).toBeLessThanOrEqual(900);
  });

  it('keeps a rule by its id line when the whole line does not fit', () => {
    const rule: BlockItem = { line: `- ${'x'.repeat(800)} [directive:1]`, idLine: '- [directive:1]' };
    const block = selectBlock([rule], 700);
    expect(block).toEqual({ text: '- [directive:1]', omitted: 0 });
  });

  it('returns no text when the limit cannot hold even the count line', () => {
    const items: BlockItem[] = [{ line: 'a'.repeat(10) }, { line: 'a'.repeat(10) }, { line: 'a'.repeat(10) }];
    expect(selectBlock(items, 12)).toEqual({ text: '', omitted: 3 });
  });
});

describe('composeMemoryContext at the start, with OMC_MEMORY=1', () => {
  beforeEach(() => setMemory(true));

  it('shows an approved page with its id', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).toContain('Deploy (wiki:deploy): Deploy only on Thursday');
    expect(start.waiting).toBe(0);
  });

  it('leaves out a page without approval and counts it as waiting', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy only on Thursday' }));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).not.toContain('wiki:deploy');
    expect(start.waiting).toBe(1);
  });

  it('leaves out a page whose text changed after its approval, until it is approved again', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full, changed.', { recall_summary: 'Deploy on Friday' }));
    const changed = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(changed)).not.toContain('wiki:deploy');
    expect(changed.waiting).toBe(1);

    approve('deploy.md');
    const again = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(again)).toContain('(wiki:deploy): Deploy on Friday');
  });

  it('approves nothing when the approvals file is damaged, as the recall does', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    await fsp.writeFile(approvalStorePath(), '{not json');
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).not.toContain('wiki:deploy');
    expect(start.waiting).toBe(1);
  });

  it('shows the same approved pages as the recall does', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    writePage(root, pageOf('release.md', 'Release', 'Release notes in full.', { recall_summary: 'Release on Monday' }));
    approve('deploy.md');
    const recalled = (await loadApprovedCandidates(root, Date.now(), { OMC_MEMORY: '1' })).map(candidate => candidate.id);
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(recalled).toEqual(['wiki:deploy']);
    const text = textOf(start);
    for (const id of recalled) expect(text).toContain(`(${id})`);
    expect(text).not.toContain('(wiki:release)');
  });

  it('shows a waiting correction of a rule, marked, only while the tuner is on', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{
        id: 'd1',
        timestamp: 1,
        directive: 'Use tabs',
        source: 'explicit',
        priority: 'high',
        provisional: { id: 'prv-00000001', text: 'Use spaces', evidence: 'we use spaces now', proposedAt: 2 },
      }],
    }));
    setTunerMode(root, 'on');
    const on = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(on)).toContain('- critical (provisional): Use spaces [directive:1]');
    expect(textOf(on)).not.toContain('Use tabs');

    setTunerMode(root, 'off');
    const off = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(off)).toContain('- Use tabs [directive:1]');
    expect(textOf(off)).not.toContain('(provisional)');
    expect(textOf(off)).toContain('1 corrections await review (used only while the tuner is on)');
  });

  it('marks the correction of each directive by its own id when two directives have the same text', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [
        {
          id: 'd1',
          timestamp: 1,
          directive: 'Use tabs',
          source: 'explicit',
          priority: 'high',
          provisional: { id: 'prv-00000001', text: 'Use spaces', evidence: 'we use spaces now', proposedAt: 2 },
        },
        { id: 'd2', timestamp: 2, directive: 'Use tabs', source: 'explicit', priority: 'normal' },
      ],
    }));
    setTunerMode(root, 'on');
    const on = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(on)).toContain('- critical (provisional): Use spaces [directive:1]');
    expect(textOf(on)).toContain('- Use tabs [directive:2]');
    expect(textOf(on)).not.toContain('(provisional): Use spaces [directive:2]');
  });

  it('shows a rule by its id when its text does not fit the rules block', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'x'.repeat(800), source: 'explicit', priority: 'high' }],
    }));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).toMatch(/^- \[directive:\d+\]$/m);
    expect(textOf(start)).not.toContain('x'.repeat(50));
  });
});

describe('composeMemoryContext at the start, without OMC_MEMORY', () => {
  beforeEach(() => setMemory(false));

  it('labels each block by its kind, in order', async () => {
    writeNotepad('Keep the release freeze.');
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    writePage(root, pageOf('environment.md', 'Project Environment', 'Node 22 on Linux.', { category: 'environment' }));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION, summary: 'Session summary line' });
    expect(start.blocks.map(block => block.kind)).toEqual(['priority', 'rules', 'pages', 'environment', 'summary']);
    expect(start.blocks[0].text).toBe('Keep the release freeze.');
  });

  it('writes the blocks in order: Priority Context, rules, pages, environment, summary', async () => {
    writeNotepad('Keep the release freeze.');
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    writePage(root, pageOf('environment.md', 'Project Environment', 'Node 22 on Linux.', { category: 'environment' }));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION, summary: 'Session summary line' });
    const text = textOf(start);
    const at = [
      text.indexOf('Keep the release freeze.'),
      text.indexOf('Deploy only on Thursdays'),
      text.indexOf('Deploy on Thursday'),
      text.indexOf('Node 22 on Linux.'),
      text.indexOf('Session summary line'),
    ];
    for (const position of at) expect(position).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('passes the room a block does not use on to the next block', async () => {
    // Nothing else is stored, so the summary block takes the room of every block before it, beyond its own limit.
    const summary = 'y'.repeat(1500);
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION, summary });
    expect(start.blocks).toEqual([{ kind: 'summary', text: summary }]);
    expect(start.omitted).toBe(0);
  });

  it('shows a page with the recall flag, and counts nothing as waiting', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    writePage(root, pageOf('release.md', 'Release', 'Release notes in full.'));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).toContain('(wiki:deploy)');
    expect(textOf(start)).not.toContain('(wiki:release)');
    expect(start.waiting).toBe(0);
  });

  it('ends a block that left items out with the count line', async () => {
    const summary = Array.from({ length: 60 }, (_, index) => `line ${index} ${'s'.repeat(120)}`).join('\n');
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION, summary });
    expect(start.omitted).toBeGreaterThan(0);
    const lines = textOf(start).split('\n');
    expect(lines[lines.length - 1]).toBe(`${start.omitted} ${OMIT_LINE}`);
  });
});

describe('the pages the start shows, for the prompts of the session, with OMC_MEMORY=1', () => {
  beforeEach(() => setMemory(true));

  function ask(prompt: string, sessionId = SESSION) {
    return runRecall({ root, cwd: root, utilityRoot: root, sessionId, prompt, env: MEMORY_ON, now: Date.now() });
  }

  it('is not shown again by the prompts of the session, and a resumed session keeps the window', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy schedule', 'Schedule notes in full.', { recall_summary: 'Deploy ships on Thursday after 14:00' }));
    approve('deploy.md');
    const question = 'What is the deploy schedule on Thursday?';
    expect((await ask(question, `${SESSION}-control`)).context).toContain('- wiki:deploy: Deploy ships on Thursday after 14:00');

    const first = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(first)).toContain('(wiki:deploy)');
    first.commit();
    expect((await ask(question)).context ?? '').not.toContain('- wiki:deploy:');

    // The same session, resumed: the window still holds the page, so the start leaves it out.
    const resumed = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(resumed)).not.toContain('(wiki:deploy)');
    const other = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: `${SESSION}-other` });
    expect(textOf(other)).toContain('(wiki:deploy)');
  });

  it('does not record as shown a page that the block limit left out', async () => {
    const words = ['alphaword', 'bravoword', 'charlieword'];
    for (const word of words) {
      writePage(root, pageOf(`${word}.md`, `Page ${word}`, 'Body.', { recall_summary: `${word} rule ${'x'.repeat(480)}` }));
      approve(`${word}.md`);
    }
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    const text = textOf(start);
    const shown = words.filter(word => text.includes(`(wiki:${word})`));
    const left = words.filter(word => !shown.includes(word));
    expect(shown.length).toBeGreaterThan(0);
    expect(left.length).toBeGreaterThan(0);
    start.commit();
    for (const word of shown) expect((await ask(`What is the ${word} rule?`)).context ?? '').not.toContain(`- wiki:${word}:`);
    for (const word of left) expect((await ask(`What is the ${word} rule?`)).context).toContain(`- wiki:${word}:`);
  });
});

describe('the start without OMC_MEMORY=1 records nothing', () => {
  beforeEach(() => setMemory(false));

  it('leaves the session state without shown items after commit()', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    const start = await composeMemoryContext({ moment: 'start', cwd: root, sessionId: SESSION });
    expect(textOf(start)).toContain('(wiki:deploy)');
    start.commit();
    expect(readState(root, SESSION).injected).toEqual({});
  });
});
