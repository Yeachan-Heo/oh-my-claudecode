import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  getPriorityContext,
  getWorkingMemory,
  addWorkingMemoryEntry,
  setPriorityContext,
  addManualEntry,
  pruneOldEntries,
  getNotepadStats,
  initNotepad,
  DEFAULT_CONFIG,
  WORKING_MEMORY_HEADER,
  MANUAL_HEADER,
  getManualSection,
  getNotepadPath
} from '../hooks/notepad/index.js';

// A note is free text. Its headings must not end the section, stand in for
// one of the three sections or start a Working Memory entry.
describe('Notepad headings inside a note', () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    testDir = mkdtempSync(join(tmpdir(), 'notepad-headings-test-'));
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    process.env.OMC_STATE_DIR = join(testDir, 'centralized-state');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  const readFile = (): string => readFileSync(getNotepadPath(testDir), 'utf-8');
  // Headings that would be read as structure are stored with a tab after the `#`s.
  const withSpaces = (text: string | null): string => (text ?? '').replace(/\t/g, ' ');

  const NOTES: Array<[string, string]> = [
    ['a heading on the first line', '## Rules\n- never run the migration on main'],
    ['a heading on the last line', 'Intro\n## Last'],
    ['a heading without text at the end', 'Intro\n## '],
    ['several headings', 'Intro\n\n## Findings\n- one\n\n## Next\n- two'],
    ['a Korean heading', '요약\n## 규칙\n- 마이그레이션 금지'],
    ['## in a code block', '```sh\n## run this first\nnpm test\n```'],
    ['CRLF line ends', 'Intro\r\n## Findings\r\n- one'],
    ['the name of a section', 'Intro\n## MANUAL\n- one\n## Working Memory\n- two\n## Priority Context\n- three'],
    ['the name of a section at another level', 'Intro\n### MANUAL\n- one\n#### Working Memory\n- two'],
    ['the name of a section at the end of a line', 'Moved the list to ## MANUAL\nand the rest to ## Working Memory'],
    ['replacement patterns', "## $& $1 $` $'\n- $$"],
  ];

  it.each(NOTES)('reads back and replaces a priority note with %s', (_label, note) => {
    addWorkingMemoryEntry(testDir, 'working note');
    addManualEntry(testDir, 'manual note');
    setPriorityContext(testDir, 'plain');
    const before = readFile();

    setPriorityContext(testDir, note);
    expect(withSpaces(getPriorityContext(testDir))).toBe(note.trim());
    expect(getWorkingMemory(testDir)).toMatch(/^### [\d-]+ [\d:]+\nworking note$/);
    expect(getManualSection(testDir)).toMatch(/^### [\d-]+ [\d:]+\nmanual note$/);

    setPriorityContext(testDir, 'plain');
    expect(readFile()).toBe(before);
  });

  it.each(NOTES)('keeps working and manual notes with %s', (_label, note) => {
    addWorkingMemoryEntry(testDir, note);
    addWorkingMemoryEntry(testDir, 'second working note');
    addManualEntry(testDir, note);
    addManualEntry(testDir, 'second manual note');

    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 0, remaining: 2 });
    // A second prune reads what the first one wrote.
    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 0, remaining: 2 });
    expect(getNotepadStats(testDir).workingMemoryEntries).toBe(2);

    for (const [section, last] of [
      [getWorkingMemory(testDir), 'second working note'],
      [getManualSection(testDir), 'second manual note'],
    ]) {
      expect(withSpaces(section)).toContain(`\n${note.trim()}`);
      expect(section?.endsWith(`\n${last}`)).toBe(true);
    }
  });

  it.each(['\n', '\r\n'])('keeps code blocks intact when pruning with %j line endings', (eol) => {
    const note = ['    if ready:', '        run()'].join(eol);
    addWorkingMemoryEntry(testDir, 'expired');
    addWorkingMemoryEntry(testDir, note);
    const path = getNotepadPath(testDir);
    const before = readFile().replace(/^### .*$/m, '### 2000-01-01 00:00').replace(/\r?\n/g, eol);
    writeFileSync(path, before);

    expect(pruneOldEntries(testDir)).toEqual({ pruned: 1, remaining: 1 });
    expect(readFile()).toBe(before.replace(['### 2000-01-01 00:00', 'expired', ''].join(eol), ''));
  });

  it('preserves the indentation of a heading when nothing expires', () => {
    addWorkingMemoryEntry(testDir, '  ## Findings\n- one');
    addWorkingMemoryEntry(testDir, 'second note');

    pruneOldEntries(testDir, 7);

    const memory = withSpaces(getWorkingMemory(testDir));
    expect(memory).toContain('\n  ## Findings\n- one');
    expect(memory).toContain('\nsecond note');
  });

  it.each([
    '### 2020-01-01 10:00',
    '  ### 2020-01-01 10:00',
    '### 2020-01-01 10:00 standup',
  ])('does not take the line %j in a note for an entry', (line) => {
    const note = `${line}\nquoted from an old notepad`;
    addWorkingMemoryEntry(testDir, note);

    expect(getNotepadStats(testDir).workingMemoryEntries).toBe(1);
    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 0, remaining: 1 });
    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 0, remaining: 1 });
    expect(withSpaces(getWorkingMemory(testDir))).toContain(note.trim());
  });

  it('does not change the length that the limit is checked against', () => {
    const note = `## Rules\n${'a'.repeat(DEFAULT_CONFIG.priorityMaxChars - 9)}`;

    expect(setPriorityContext(testDir, note)).toEqual({ success: true, warning: undefined });
    expect(getPriorityContext(testDir)).toHaveLength(DEFAULT_CONFIG.priorityMaxChars);
  });

  it.each([
    'Use ## for headings',
    '### Findings\n#### Notes\n- one',
    '##\n##Rules\n## # not a boundary',
    '# Title\n\ttabs\tstay\n  indented',
    'C## and 2026-12-10 09:30',
  ])('stores %j as it is', (note) => {
    setPriorityContext(testDir, note);
    addWorkingMemoryEntry(testDir, note);
    addManualEntry(testDir, note);

    expect(readFile().split(note)).toHaveLength(4);
  });

  it('does not touch a section the user added', () => {
    initNotepad(testDir);
    const custom = '## My list\n- keep me\n### 2020-01-01 10:00\n- me too\n';
    writeFileSync(
      getNotepadPath(testDir),
      readFile()
        .replace(WORKING_MEMORY_HEADER, `${custom}\n${WORKING_MEMORY_HEADER}`)
        .replace(MANUAL_HEADER, `${custom}\n${MANUAL_HEADER}`),
    );

    setPriorityContext(testDir, '## Rules\n- one');
    setPriorityContext(testDir, 'two');
    addWorkingMemoryEntry(testDir, '## Findings\n- one');
    addManualEntry(testDir, '## Manual\n- one');
    pruneOldEntries(testDir, 7);

    expect(readFile().split(custom)).toHaveLength(3);
  });
});
