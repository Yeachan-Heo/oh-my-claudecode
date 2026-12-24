import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectPalaceData } from '../collect.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { appendInboxRows, withInboxLock, type InboxRow } from '../../../hooks/memory-capture/inbox.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { flagWikiPage } from '../../../lib/memory-guard/guard.js';

/** A repository with `count` commits on main, written by fast-import in one pass. */
function seedHistory(dir: string, count: number): void {
  let stream = '';
  for (let i = 0; i < count; i++) {
    const message = `commit ${i}`;
    const content = `line ${i}\n`;
    stream += `commit refs/heads/main\n`;
    stream += `committer Test Author <test@example.invalid> ${1700000000 + i} +0000\n`;
    stream += `data ${Buffer.byteLength(message)}\n${message}\n`;
    stream += `M 644 inline f${i % 3}.txt\n`;
    stream += `data ${Buffer.byteLength(content)}\n${content}\n`;
    stream += `M 644 inline shared.txt\n`;
    stream += `data ${Buffer.byteLength(content)}\n${content}\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream });
}

describe('collectPalaceData', () => {
  let tempDir: string;
  let savedCapture: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'palace-collect-'));
    // A repository keeps its state under the directory itself; a plain directory shares one state anchor.
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tempDir });
    savedCapture = process.env.OMC_MEMORY_CAPTURE;
    delete process.env.OMC_MEMORY_CAPTURE;
  });

  afterEach(() => {
    if (savedCapture === undefined) delete process.env.OMC_MEMORY_CAPTURE;
    else process.env.OMC_MEMORY_CAPTURE = savedCapture;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reads wiki pages with their content and leaves optional sources empty when absent', async () => {
    ingestKnowledge(tempDir, { title: 'Deploy', content: 'Deploy with the script.', tags: ['ops'], category: 'reference' });

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.pages.map(page => page.title)).toEqual(['Deploy']);
    expect(data.pages[0].content).toContain('Deploy with the script.');
    expect(data.projectMemory).toBeNull();
    expect(data.notepad).toBeNull();
    expect(data.candidates).toBeNull();
    expect(data.conflicts).toEqual([]);
    expect(data.utility).toEqual([]);
    expect(data.people).toBeNull();
    expect(data.history.available).toBe(false);
  });

  it('reads the notepad when the file exists', async () => {
    mkdirSync(join(tempDir, '.omc'), { recursive: true });
    writeFileSync(getNotepadPath(tempDir), '# Notes\n\nWorking note.\n');

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.notepad).toContain('Working note.');
  });

  it('lists the flagged conflict between two wiki pages once', async () => {
    ingestKnowledge(tempDir, { title: 'Alpha', content: 'Alpha value.', tags: [], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Beta', content: 'Beta value.', tags: [], category: 'reference' });
    flagWikiPage(tempDir, 'alpha.md', ['wiki:beta']);

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.conflicts).toEqual([{ a: 'wiki:alpha', b: 'wiki:beta' }]);
  });

  it('adds the inbox candidates only when OMC_MEMORY_CAPTURE is on', async () => {
    const row: InboxRow = {
      id: 'cand-000000000001',
      time: '2026-12-18T10:00:00.000Z',
      session: 'session-1',
      text: 'Always use pnpm here.',
      trigger: 'always',
      status: 'candidate',
    };
    await withInboxLock(tempDir, () => appendInboxRows(tempDir, [row]));

    const off = await collectPalaceData(tempDir, { people: false });
    expect(off.candidates).toBeNull();

    process.env.OMC_MEMORY_CAPTURE = '1';
    const on = await collectPalaceData(tempDir, { people: false });
    expect(on.candidates?.map(candidate => candidate.text)).toEqual(['Always use pnpm here.']);
  });

  it('keeps 500 commits and at most 50 diffs of a 600-commit repository, without authors when people is off', async () => {
    seedHistory(tempDir, 600);

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.history.available).toBe(true);
    expect(data.history.commits).toHaveLength(500);
    expect(data.history.diffs.length).toBeLessThanOrEqual(50);
    expect(data.history.diffs.length).toBeGreaterThan(0);
    expect(data.history.commits[0].subject).toBe('commit 599');
    expect(data.history.commits[0].files).toEqual(['f2.txt', 'shared.txt']);
    expect(data.history.commits[0]).not.toHaveProperty('author');
    expect(data.history.diffs[0].patch).toContain('+line 599');
  });

  it('builds the people graph from git names only, without e-mail addresses', async () => {
    seedHistory(tempDir, 6);
    ingestKnowledge(tempDir, { title: 'Alice', content: 'Alice owns billing.', tags: ['person'], category: 'reference' });

    const data = await collectPalaceData(tempDir, { people: true });

    expect(data.people).not.toBeNull();
    const persons = data.people?.persons ?? [];
    const author = persons.find(person => person.name === 'Test Author');
    expect(author?.commits).toBe(6);
    expect(author?.files.map(file => file.path)).toEqual(expect.arrayContaining(['f0.txt', 'f1.txt', 'f2.txt']));
    expect(persons.find(person => person.name === 'Alice')?.pages).toEqual(['alice.md']);
    expect(JSON.stringify(data.people)).not.toContain('@');
    expect(data.history.commits[0].author).toBe('Test Author');
    expect(data.people?.cochanges.length).toBeGreaterThan(0);
  });
});
