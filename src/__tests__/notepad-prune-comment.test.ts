import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  initNotepad,
  getWorkingMemory,
  pruneOldEntries,
  getNotepadPath,
} from '../hooks/notepad/index.js';

// An HTML comment opened in an old note and never closed must not hide the
// newer entries after it from pruning. Those entries are new and must survive.
describe('pruneOldEntries with a comment marker inside an old note', () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    testDir = mkdtempSync(join(tmpdir(), 'notepad-prune-comment-test-'));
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

  it('keeps new entries that follow an unclosed comment in an old entry', () => {
    expect(initNotepad(testDir)).toBe(true);
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const notepad = [
      '# Notepad',
      '',
      '## Priority Context',
      '',
      '## Working Memory',
      '### 2020-01-01 00:00',
      'old note with <!-- opening tag',
      `### ${now}`,
      'kept note',
      `### ${now}`,
      'closing --> marker in a new note',
      '',
      '## MANUAL',
      '',
    ].join('\n');
    writeFileSync(getNotepadPath(testDir), notepad);

    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 1, remaining: 2 });
    const memory = getWorkingMemory(testDir) ?? '';
    expect(memory).toContain('kept note');
    expect(memory).toContain('closing --> marker in a new note');
    expect(memory).not.toContain('old note with');
  });

  it('keeps recent text after a comment that spans an old heading', () => {
    expect(initNotepad(testDir)).toBe(true);
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const notepad = [
      '# Notepad',
      '',
      '## Priority Context',
      '',
      '## Working Memory',
      '### 2020-01-01 00:00',
      'old note with <!-- opening tag',
      `### ${now}`,
      'kept note with <!-- inline',
      '### 2020-01-01 00:00',
      'hidden in a comment of the new note',
      '-->',
      'keep this text',
      '',
      '## MANUAL',
      '',
    ].join('\n');
    writeFileSync(getNotepadPath(testDir), notepad);

    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 1, remaining: 1 });
    const memory = getWorkingMemory(testDir) ?? '';
    expect(memory).toContain('kept note with');
    expect(memory).toContain('keep this text');
    expect(memory).not.toContain('old note with');
  });

  it('keeps text after a comment that opens in a recent entry and spans a recent and an old heading', () => {
    expect(initNotepad(testDir)).toBe(true);
    const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 16)
      .replace('T', ' ');
    const notepad = [
      '# Notepad',
      '',
      '## Priority Context',
      '',
      '## Working Memory',
      `### ${now}`,
      'note <!--',
      `### ${twoDaysAgo}`,
      '### 2020-01-01 00:00',
      '-->',
      'keep this text',
      '',
      '## MANUAL',
      '',
    ].join('\n');
    writeFileSync(getNotepadPath(testDir), notepad);

    expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 0, remaining: 1 });
    expect(readFileSync(getNotepadPath(testDir), 'utf-8')).toBe(notepad);
  });
});
