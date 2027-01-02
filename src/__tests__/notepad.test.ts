import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import {
  notepadReadTool,
  notepadStatsTool,
  notepadWriteManualTool,
  notepadWritePriorityTool,
  notepadWriteWorkingTool,
} from '../tools/notepad-tools.js';
import { projectMemoryReadTool } from '../tools/memory-tools.js';
import {
  initNotepad,
  readNotepad,
  getPriorityContext,
  getWorkingMemory,
  addWorkingMemoryEntry,
  addPriorityNote,
  setPriorityContext,
  addManualEntry,
  pruneOldEntries,
  getNotepadStats,
  formatNotepadContext,
  DEFAULT_CONFIG,
  PRIORITY_HEADER,
  WORKING_MEMORY_HEADER,
  MANUAL_HEADER,
  getManualSection,
  getNotepadPath,
  sessionWorkingMemory
} from '../hooks/notepad/index.js';

describe('Notepad Module', () => {
  let testDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    testDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'notepad-test-')));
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

  describe('memory location under OMC_MEMORY=1', () => {
    let previousMemory: string | undefined;

    beforeEach(() => {
      previousMemory = process.env.OMC_MEMORY;
      process.env.OMC_MEMORY = '1';
    });

    afterEach(() => {
      if (previousMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = previousMemory;
    });

    it('keeps the notepad of a folder that is no repository in that folder, not in the shared .omc', () => {
      const folder = join(testDir, 'project');
      mkdirSync(folder);

      expect(addWorkingMemoryEntry(folder, 'Deploy note.')).toBe(true);

      expect(getNotepadPath(folder)).toBe(join(folder, '.omc', 'notepad.md'));
      expect(readNotepad(folder)).toContain('Deploy note.');
    });

    it('refuses a home directory: writes fail by their return value, getNotepadPath throws the reason, and the notepad reads as empty', () => {
      expect(addWorkingMemoryEntry(testDir, 'Deploy note.')).toBe(false);
      expect(addManualEntry(testDir, 'Deploy note.')).toBe(false);
      expect(setPriorityContext(testDir, 'Deploy note.').success).toBe(false);
      expect(addPriorityNote(testDir, 'Deploy note.')).toBe(false);
      expect(() => getNotepadPath(testDir)).toThrow('Memory location refused');
      expect(readNotepad(testDir)).toBeNull();
      expect(getNotepadStats(testDir).exists).toBe(false);
    });

    it('makes the notepad tools use the notepad of a folder under a home repository, as the hooks do', async () => {
      execFileSync('git', ['init', '-q', testDir]);
      const folder = join(testDir, 'project');
      mkdirSync(folder);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(folder);
      try {
        const written = await notepadWriteWorkingTool.handler({ content: 'Repo note.', workingDirectory: folder });
        expect(written.isError).toBeUndefined();

        const notepadPath = getNotepadPath(folder);
        expect(notepadPath).toBe(join(folder, '.omc', 'notepad.md'));
        expect(readFileSync(notepadPath, 'utf-8')).toContain('Repo note.');

        const read = await notepadReadTool.handler({ workingDirectory: folder });
        expect(read.isError).toBeUndefined();
        expect(read.content[0].text).toContain('Repo note.');
      } finally {
        cwd.mockRestore();
      }
    });

    it('reports a refused memory location as an error with its reason, in the notepad and project memory tools', async () => {
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(testDir);
      try {
        const results = [
          await notepadWriteWorkingTool.handler({ content: 'Deploy note.' }),
          await notepadReadTool.handler({}),
          await projectMemoryReadTool.handler({}),
        ];
        for (const result of results) {
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('Memory location refused');
        }
      } finally {
        cwd.mockRestore();
      }
    });

    it('without OMC_MEMORY the notepad stays where getOmcRoot puts it', () => {
      delete process.env.OMC_MEMORY;

      expect(addWorkingMemoryEntry(testDir, 'Home note.')).toBe(true);

      expect(getNotepadPath(testDir)).toBe(join(getOmcRoot(testDir), 'notepad.md'));
      expect(readNotepad(testDir)).toContain('Home note.');
    });

    it('makes the notepad tools show and write the file getNotepadPath names, in a folder that is no repository', async () => {
      const folder = join(testDir, 'project');
      mkdirSync(folder);
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(folder);
      try {
        const written = await notepadWriteWorkingTool.handler({ content: 'Tool note.' });
        expect(written.isError).toBeUndefined();

        const notepadPath = getNotepadPath(folder);
        expect(notepadPath).toBe(join(folder, '.omc', 'notepad.md'));
        expect(readFileSync(notepadPath, 'utf-8')).toContain('Tool note.');

        const read = await notepadReadTool.handler({});
        expect(read.content[0].text).toContain(`Path: ${notepadPath}`);
        const stats = await notepadStatsTool.handler({});
        expect(stats.content[0].text).toContain(`**Path:** ${notepadPath}`);

        // The tools create no empty .omc in the shared state directory: the notepad is not there.
        expect(existsSync(getOmcRoot(folder))).toBe(false);
      } finally {
        cwd.mockRestore();
      }
    });
  });

  describe('initNotepad', () => {
    it('should create notepad.md with correct structure', () => {
      const result = initNotepad(testDir);
      expect(result).toBe(true);

      const notepadPath = getNotepadPath(testDir);
      expect(existsSync(notepadPath)).toBe(true);

      const content = readFileSync(notepadPath, 'utf-8');
      expect(content).toContain('# Notepad');
      expect(content).toContain(PRIORITY_HEADER);
      expect(content).toContain(WORKING_MEMORY_HEADER);
      expect(content).toContain(MANUAL_HEADER);
      expect(content).toContain('Auto-managed by OMC');
    });

    it('should create .omc directory if not exists', () => {
      const omcDir = getOmcRoot(testDir);
      expect(existsSync(omcDir)).toBe(false);

      initNotepad(testDir);

      expect(existsSync(omcDir)).toBe(true);
    });

    it('should not overwrite existing notepad', () => {
      const omcDir = getOmcRoot(testDir);
      mkdirSync(omcDir, { recursive: true });
      const notepadPath = getNotepadPath(testDir);
      const existingContent = '# Existing content\nTest data';
      writeFileSync(notepadPath, existingContent);

      const result = initNotepad(testDir);
      expect(result).toBe(true);

      const content = readFileSync(notepadPath, 'utf-8');
      expect(content).toBe(existingContent);
    });
  });

  describe('readNotepad', () => {
    it('should return null if notepad does not exist', () => {
      const result = readNotepad(testDir);
      expect(result).toBeNull();
    });

    it('should return content if notepad exists', () => {
      initNotepad(testDir);
      const result = readNotepad(testDir);

      expect(result).not.toBeNull();
      expect(result).toContain('# Notepad');
      expect(result).toContain(PRIORITY_HEADER);
    });
  });

  describe('getPriorityContext', () => {
    it('should return null if no notepad', () => {
      const result = getPriorityContext(testDir);
      expect(result).toBeNull();
    });

    it('should extract Priority Context section', () => {
      initNotepad(testDir);
      setPriorityContext(testDir, 'Critical info about the project');

      const result = getPriorityContext(testDir);
      expect(result).toBe('Critical info about the project');
    });

    it('should return null if section is empty/comments only', () => {
      initNotepad(testDir);

      const result = getPriorityContext(testDir);
      expect(result).toBeNull();
    });

    it('should return consistent priority context across repeated reads', () => {
      initNotepad(testDir);
      setPriorityContext(testDir, 'Repeated content');

      expect(getPriorityContext(testDir)).toBe('Repeated content');
      expect(getPriorityContext(testDir)).toBe('Repeated content');
      expect(getPriorityContext(testDir)).toBe('Repeated content');
    });

    it('should exclude HTML comments from content', () => {
      initNotepad(testDir);
      const notepadPath = getNotepadPath(testDir);
      let content = readFileSync(notepadPath, 'utf-8');

      // Manually add content with comment
      content = content.replace(
        `${PRIORITY_HEADER}\n<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->`,
        `${PRIORITY_HEADER}\n<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->\nActual content`
      );
      writeFileSync(notepadPath, content);

      const result = getPriorityContext(testDir);
      expect(result).toBe('Actual content');
      expect(result).not.toContain('<!--');
    });
  });

  describe('setPriorityContext', () => {
    it('should set priority context', () => {
      const result = setPriorityContext(testDir, 'Important discovery');

      expect(result.success).toBe(true);
      expect(result.warning).toBeUndefined();

      const context = getPriorityContext(testDir);
      expect(context).toBe('Important discovery');
    });

    it('should warn if over 500 chars', () => {
      const longContent = 'a'.repeat(501);
      const result = setPriorityContext(testDir, longContent);

      expect(result.success).toBe(true);
      expect(result.warning).toBeDefined();
      expect(result.warning).toContain('exceeds');
      expect(result.warning).toContain('500 chars');
      expect(result.warning).toContain('501 chars');
    });

    it('should initialize notepad if not exists', () => {
      const notepadPath = getNotepadPath(testDir);
      expect(existsSync(notepadPath)).toBe(false);

      setPriorityContext(testDir, 'Test content');

      expect(existsSync(notepadPath)).toBe(true);
    });

    it('should replace existing priority context', () => {
      setPriorityContext(testDir, 'First content');
      setPriorityContext(testDir, 'Second content');

      const context = getPriorityContext(testDir);
      expect(context).toBe('Second content');
      expect(context).not.toContain('First content');
    });

    it('should preserve section boundaries across repeated updates to known headers', () => {
      setPriorityContext(testDir, 'Priority content');
      addWorkingMemoryEntry(testDir, 'Working note');
      addManualEntry(testDir, 'Manual note');

      setPriorityContext(testDir, 'Updated priority');
      addWorkingMemoryEntry(testDir, 'Second working note');
      addManualEntry(testDir, 'Second manual note');

      expect(getPriorityContext(testDir)).toBe('Updated priority');
      expect(getWorkingMemory(testDir)).toContain('Working note');
      expect(getWorkingMemory(testDir)).toContain('Second working note');
      expect(getManualSection(testDir)).toContain('Manual note');
      expect(getManualSection(testDir)).toContain('Second manual note');
    });

    it('should use custom config for max chars', () => {
      const customConfig = { ...DEFAULT_CONFIG, priorityMaxChars: 100 };
      const longContent = 'a'.repeat(101);

      const result = setPriorityContext(testDir, longContent, customConfig);

      expect(result.success).toBe(true);
      expect(result.warning).toBeDefined();
      expect(result.warning).toContain('100 chars');
    });
  });

  describe('addWorkingMemoryEntry', () => {
    it('should add timestamped entry', () => {
      const result = addWorkingMemoryEntry(testDir, 'First note');

      expect(result).toBe(true);

      const memory = getWorkingMemory(testDir);
      expect(memory).not.toBeNull();
      expect(memory).toContain('First note');
      expect(memory).toMatch(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    });

    it('should initialize notepad if not exists', () => {
      const notepadPath = getNotepadPath(testDir);
      expect(existsSync(notepadPath)).toBe(false);

      addWorkingMemoryEntry(testDir, 'Test entry');

      expect(existsSync(notepadPath)).toBe(true);
    });

    it('should append to existing entries', () => {
      addWorkingMemoryEntry(testDir, 'First entry');
      addWorkingMemoryEntry(testDir, 'Second entry');
      addWorkingMemoryEntry(testDir, 'Third entry');

      const memory = getWorkingMemory(testDir);
      expect(memory).toContain('First entry');
      expect(memory).toContain('Second entry');
      expect(memory).toContain('Third entry');

      // Count timestamps
      const matches = memory?.match(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/g);
      expect(matches?.length).toBe(3);
    });
  });

  describe('addManualEntry', () => {
    it('should add to MANUAL section', () => {
      const result = addManualEntry(testDir, 'User note');

      expect(result).toBe(true);

      const manual = getManualSection(testDir);
      expect(manual).not.toBeNull();
      expect(manual).toContain('User note');
      expect(manual).toMatch(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    });

    it('should initialize notepad if not exists', () => {
      const notepadPath = getNotepadPath(testDir);
      expect(existsSync(notepadPath)).toBe(false);

      addManualEntry(testDir, 'Test manual entry');

      expect(existsSync(notepadPath)).toBe(true);
    });

    it('should append multiple manual entries', () => {
      addManualEntry(testDir, 'Manual entry 1');
      addManualEntry(testDir, 'Manual entry 2');

      const manual = getManualSection(testDir);
      expect(manual).toContain('Manual entry 1');
      expect(manual).toContain('Manual entry 2');
    });
  });

  it.each([
    ['LF', '\n', '\n'],
    ['CRLF', '\r\n', '\r\n'],
    ['mixed body', '\n', '\r\n'],
  ])('updates and prunes a %s notepad without rewriting other sections', (_label, eol, bodyEol) => {
    expect(initNotepad(testDir)).toBe(true);
    expect(setPriorityContext(testDir, 'old priority').success).toBe(true);
    expect(addWorkingMemoryEntry(testDir, 'old working')).toBe(true);
    expect(addManualEntry(testDir, 'old manual')).toBe(true);

    const path = getNotepadPath(testDir);
    const read = () => readFileSync(path, 'utf8');
    const custom = ['## Custom', '  personal notes  ', '<!-- keep -->', ''].join(eol);
    const original = read()
      .replace(/### \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, '### 2000-01-01 00:00')
      .replace(/\n/g, eol)
      .replace('old manual', 'old manual' + bodyEol + '<!-- user edit -->') + custom;
    writeFileSync(path, original);

    expect(getPriorityContext(testDir)).toBe('old priority');
    expect(getWorkingMemory(testDir)).toBe('### 2000-01-01 00:00' + eol + 'old working');
    expect(getManualSection(testDir)).toContain('old manual');
    expect(setPriorityContext(testDir, 'new priority').success).toBe(true);
    expect(read()).toBe(original.replace('old priority', 'new priority'));
    expect(setPriorityContext(testDir, 'new priority').success).toBe(true);

    const recent = 'new working' + bodyEol + '### Findings' + eol + 'keep this';
    expect(addWorkingMemoryEntry(testDir, recent)).toBe(true);
    expect(addManualEntry(testDir, 'new manual')).toBe(true);
    const updated = read();
    expect(updated.split('new working')).toHaveLength(2);
    expect(updated.split('new manual')).toHaveLength(2);
    expect(updated).toContain('old manual' + bodyEol + '<!-- user edit -->');
    expect(updated.endsWith(custom)).toBe(true);
    expect(getWorkingMemory(testDir)).toContain('old working');
    expect(getManualSection(testDir)).toContain('new manual');

    expect(pruneOldEntries(testDir)).toEqual({ pruned: 1, remaining: 1 });
    const pruned = read();
    expect(pruned).not.toContain('old working');
    expect(pruned.slice(pruned.indexOf(MANUAL_HEADER))).toBe(updated.slice(updated.indexOf(MANUAL_HEADER)));
    expect(getPriorityContext(testDir)).toBe('new priority');
    expect(getWorkingMemory(testDir)).toContain(eol + recent);
    if (eol === '\r\n') expect(updated + pruned).not.toMatch(/(?<!\r)\n|\r(?!\n)/);
  });

  it('reports missing sections without writing over lookalike headings', () => {
    initNotepad(testDir);
    const path = getNotepadPath(testDir);
    const original = Buffer.from('# Notepad\r\n## Custom\r\n### Priority Context\r\nUse ## Working Memory\r\n### MANUAL\r\nkeep\r\n');
    writeFileSync(path, original);

    expect(setPriorityContext(testDir, 'ignored').success).toBe(false);
    expect(addWorkingMemoryEntry(testDir, 'ignored')).toBe(false);
    expect(addManualEntry(testDir, 'ignored')).toBe(false);
    expect(readFileSync(path)).toEqual(original);
  });

  it('returns tool errors when the requested headings are missing', async () => {
    const root = validateWorkingDirectory();
    const path = getNotepadPath(root);
    expect(path.startsWith(testDir)).toBe(true);
    initNotepad(root);
    const original = Buffer.from('# Notepad\r\n## Custom\r\nkeep\r\n');
    writeFileSync(path, original);

    for (const tool of [notepadWritePriorityTool, notepadWriteWorkingTool, notepadWriteManualTool]) {
      const result = await tool.handler({ content: 'ignored' });
      expect(result.isError).toBe(true);
      expect(readFileSync(path)).toEqual(original);
    }
  });

  it('fills an empty priority section without consuming the adjacent heading', () => {
    initNotepad(testDir);
    const path = getNotepadPath(testDir);
    const working = '## Working Memory\r\nkeep this\r\n';
    writeFileSync(path, '## Priority Context\r\n' + working);

    expect(getPriorityContext(testDir)).toBeNull();
    expect(setPriorityContext(testDir, 'updated').success).toBe(true);
    expect(getPriorityContext(testDir)).toBe('updated');
    expect(readFileSync(path, 'utf8').endsWith(working)).toBe(true);
  });

  describe('pruneOldEntries', () => {
    it('should remove entries older than N days', () => {
      initNotepad(testDir);
      const notepadPath = getNotepadPath(testDir);

      // Manually create old and new entries
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 10);
      const oldTimestamp = oldDate.toISOString().slice(0, 16).replace('T', ' ');

      const recentDate = new Date();
      const recentTimestamp = recentDate.toISOString().slice(0, 16).replace('T', ' ');

      let content = readFileSync(notepadPath, 'utf-8');
      const workingMemoryContent = `### ${oldTimestamp}\nOld entry\n\n### ${recentTimestamp}\nRecent entry`;

      content = content.replace(
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->`,
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->\n${workingMemoryContent}`
      );
      writeFileSync(notepadPath, content);

      // Prune entries older than 7 days
      const result = pruneOldEntries(testDir, 7);

      expect(result.pruned).toBe(1);
      expect(result.remaining).toBe(1);

      const memory = getWorkingMemory(testDir);
      expect(memory).not.toContain('Old entry');
      expect(memory).toContain('Recent entry');
    });

    it('should keep recent entries', () => {
      addWorkingMemoryEntry(testDir, 'Recent entry 1');
      addWorkingMemoryEntry(testDir, 'Recent entry 2');

      const result = pruneOldEntries(testDir, 7);

      expect(result.pruned).toBe(0);
      expect(result.remaining).toBe(2);

      const memory = getWorkingMemory(testDir);
      expect(memory).toContain('Recent entry 1');
      expect(memory).toContain('Recent entry 2');
    });

    it('should not affect Priority Context or MANUAL', () => {
      setPriorityContext(testDir, 'Important info');
      addManualEntry(testDir, 'User note');

      initNotepad(testDir);
      const notepadPath = getNotepadPath(testDir);

      // Add old working memory entry
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 10);
      const oldTimestamp = oldDate.toISOString().slice(0, 16).replace('T', ' ');

      let content = readFileSync(notepadPath, 'utf-8');
      content = content.replace(
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->`,
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->\n### ${oldTimestamp}\nOld working memory`
      );
      writeFileSync(notepadPath, content);

      pruneOldEntries(testDir, 7);

      // Priority Context and MANUAL should be unchanged
      const priority = getPriorityContext(testDir);
      const manual = getManualSection(testDir);

      expect(priority).toBe('Important info');
      expect(manual).toContain('User note');
    });

    it('keeps a notepad with the older Working Memory comment writable and prunable', () => {
      initNotepad(testDir);
      const notepadPath = getNotepadPath(testDir);

      const timestampDaysAgo = (days: number): string => {
        const date = new Date();
        date.setDate(date.getDate() - days);
        return date.toISOString().slice(0, 16).replace('T', ' ');
      };

      // A file written before the comment changed keeps its own comment.
      writeFileSync(
        notepadPath,
        [
          '# Notepad',
          '<!-- Auto-managed by OMC. Manual edits preserved in MANUAL section. -->',
          '',
          PRIORITY_HEADER,
          '<!-- ALWAYS loaded. Keep under 500 chars. Critical discoveries only. -->',
          '',
          WORKING_MEMORY_HEADER,
          '<!-- Session notes. Auto-pruned after 7 days. -->',
          `### ${timestampDaysAgo(10)}`,
          'Old entry',
          '',
          `### ${timestampDaysAgo(0)}`,
          'Recent entry',
          '',
          MANUAL_HEADER,
          '<!-- User content. Never auto-pruned. -->',
          'User note',
          '',
        ].join('\n'),
      );

      expect(addWorkingMemoryEntry(testDir, 'Added after the write')).toBe(true);
      expect(pruneOldEntries(testDir, 7)).toEqual({ pruned: 1, remaining: 2 });

      const content = readFileSync(notepadPath, 'utf-8');
      expect(content).toContain('<!-- Session notes. Auto-pruned after 7 days. -->');
      const memory = getWorkingMemory(testDir);
      expect(memory).not.toContain('Old entry');
      expect(memory).toContain('Recent entry');
      expect(memory).toContain('Added after the write');
      expect(getManualSection(testDir)).toContain('User note');
    });

    it('should return zeros if no notepad exists', () => {
      const result = pruneOldEntries(testDir, 7);

      expect(result.pruned).toBe(0);
      expect(result.remaining).toBe(0);
    });

    // Only a whole `### YYYY-MM-DD HH:MM` line starts an entry: `###`
    // subheadings and `###` inside a line belong to the entry they are in.
    describe('entry boundaries', () => {
      const timestampDaysAgo = (days: number): string => {
        const date = new Date();
        date.setDate(date.getDate() - days);
        return date.toISOString().slice(0, 16).replace('T', ' ');
      };

      const writeWorkingMemory = (text: string): void => {
        initNotepad(testDir);
        const notepadPath = getNotepadPath(testDir);
        const heading = `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->`;
        writeFileSync(notepadPath, readFileSync(notepadPath, 'utf-8').replace(heading, `${heading}\n${text}`));
      };

      it('keeps ### subheadings and ### inside a line in recent entries', () => {
        addWorkingMemoryEntry(testDir, 'Investigated the auth bug.\n### Findings\n- token expires 5 minutes early');
        addWorkingMemoryEntry(testDir, 'Use ### for headings in the changelog');

        const result = pruneOldEntries(testDir, 7);

        expect(result).toEqual({ pruned: 0, remaining: 2 });
        const memory = getWorkingMemory(testDir);
        expect(memory).toContain('Investigated the auth bug.\n### Findings\n- token expires 5 minutes early');
        expect(memory).toContain('Use ### for headings in the changelog');
      });

      it('drops an old entry with its subheadings and keeps the #### lines of a recent one', () => {
        writeWorkingMemory([
          `### ${timestampDaysAgo(10)}`,
          'Old entry',
          '### Old findings',
          '- stale detail',
          '',
          `### ${timestampDaysAgo(0)}`,
          'Recent entry',
          '#### Notes',
          '- keep me',
        ].join('\n'));

        const result = pruneOldEntries(testDir, 7);

        expect(result).toEqual({ pruned: 1, remaining: 1 });
        const memory = getWorkingMemory(testDir);
        expect(memory).not.toContain('Old entry');
        expect(memory).not.toContain('Old findings');
        expect(memory).not.toContain('stale detail');
        expect(memory).toContain('Recent entry\n#### Notes\n- keep me');
      });

      it('keeps text that comes before the first dated entry', () => {
        writeWorkingMemory([
          'Notes typed by hand, without a date',
          '',
          `### ${timestampDaysAgo(10)}`,
          'Old entry',
          '',
          `### ${timestampDaysAgo(0)}`,
          'Recent entry',
        ].join('\n'));

        const result = pruneOldEntries(testDir, 7);

        expect(result).toEqual({ pruned: 1, remaining: 1 });
        const memory = getWorkingMemory(testDir);
        expect(memory).toContain('Notes typed by hand, without a date');
        expect(memory).not.toContain('Old entry');
        expect(memory).toContain('Recent entry');
      });

      it.each(['\n', '\r\n'])('keeps timestamps inside user comments with %j line endings', (eol) => {
        const recent = [
          '### ' + timestampDaysAgo(0), 'keep first',
          '<!-- revision:', '### 2000-01-01 00:00', '-->', 'keep last',
        ].join(eol);
        initNotepad(testDir);
        const path = getNotepadPath(testDir);
        writeFileSync(path, [WORKING_MEMORY_HEADER, '### 2000-01-01 00:00', 'expired', recent].join(eol));

        expect(pruneOldEntries(testDir)).toEqual({ pruned: 1, remaining: 1 });
        expect(readFileSync(path, 'utf8')).toContain(recent);
        expect(getWorkingMemory(testDir)).toContain('keep last');
      });

      it.each(['\n', '\r\n'])('prunes by visible timestamp lines and keeps inline comments with %j endings', (eol) => {
        const heading = '### ' + timestampDaysAgo(0);
        const first = heading + '<!-- annotation -->';
        const second = '<!-- header -->' + heading;
        const suffix = '### 2000-01-01 00:00<!-- annotation -->more text';
        initNotepad(testDir);
        const path = getNotepadPath(testDir);
        writeFileSync(path, [
          WORKING_MEMORY_HEADER, '### 2000-01-01 00:00', 'expired',
          first, 'recent', second, 'also recent', suffix, 'keep this',
        ].join(eol));

        expect(pruneOldEntries(testDir)).toEqual({ pruned: 1, remaining: 2 });
        const pruned = readFileSync(path, 'utf8');
        expect(pruned).not.toContain('expired');
        expect(pruned).toContain(first + eol + 'recent');
        expect(pruned).toContain([second, 'also recent', suffix, 'keep this'].join(eol));
      });

      it('leaves a section without dated entries as it is', () => {
        writeWorkingMemory('Notes typed by hand, without a date');

        const result = pruneOldEntries(testDir, 7);

        expect(result).toEqual({ pruned: 0, remaining: 0 });
        expect(getWorkingMemory(testDir)).toBe('Notes typed by hand, without a date');
      });
    });
  });

  describe('getNotepadStats', () => {
    it('should return exists: false when no notepad', () => {
      const stats = getNotepadStats(testDir);

      expect(stats.exists).toBe(false);
      expect(stats.totalSize).toBe(0);
      expect(stats.prioritySize).toBe(0);
      expect(stats.workingMemoryEntries).toBe(0);
      expect(stats.oldestEntry).toBeNull();
    });

    it('should return correct stats', () => {
      setPriorityContext(testDir, 'Priority content');
      addWorkingMemoryEntry(testDir, 'Entry 1');
      addWorkingMemoryEntry(testDir, 'Entry 2');
      addManualEntry(testDir, 'Manual note');

      const stats = getNotepadStats(testDir);

      expect(stats.exists).toBe(true);
      expect(stats.totalSize).toBeGreaterThan(0);
      expect(stats.prioritySize).toBeGreaterThan(0);
      expect(stats.workingMemoryEntries).toBe(2);
      expect(stats.oldestEntry).not.toBeNull();
      expect(stats.oldestEntry).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    });

    it('should correctly count multiple working memory entries', () => {
      addWorkingMemoryEntry(testDir, 'Entry 1');
      addWorkingMemoryEntry(testDir, 'Entry 2');
      addWorkingMemoryEntry(testDir, 'Entry 3');
      addWorkingMemoryEntry(testDir, 'Entry 4');

      const stats = getNotepadStats(testDir);

      expect(stats.workingMemoryEntries).toBe(4);
    });

    it('should identify oldest entry correctly', () => {
      initNotepad(testDir);
      const notepadPath = getNotepadPath(testDir);

      // Create entries with specific timestamps
      const date1 = new Date('2025-01-01T10:00:00Z');
      const date2 = new Date('2025-01-02T10:00:00Z');
      const date3 = new Date('2025-01-03T10:00:00Z');

      const timestamp1 = date1.toISOString().slice(0, 16).replace('T', ' ');
      const timestamp2 = date2.toISOString().slice(0, 16).replace('T', ' ');
      const timestamp3 = date3.toISOString().slice(0, 16).replace('T', ' ');

      let content = readFileSync(notepadPath, 'utf-8');
      const workingMemoryContent = `### ${timestamp2}\nMiddle\n\n### ${timestamp1}\nOldest\n\n### ${timestamp3}\nNewest`;

      content = content.replace(
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->`,
        `${WORKING_MEMORY_HEADER}\n<!-- Session notes. Removed only by notepad_prune. -->\n${workingMemoryContent}`
      );
      writeFileSync(notepadPath, content);

      const stats = getNotepadStats(testDir);

      expect(stats.oldestEntry).toBe(timestamp1);
    });
  });

  describe('formatNotepadContext', () => {
    it('should return null if no priority context', () => {
      initNotepad(testDir);
      const result = formatNotepadContext(testDir);

      expect(result).toBeNull();
    });

    it('should format context for injection', () => {
      setPriorityContext(testDir, 'Critical information');

      const result = formatNotepadContext(testDir);

      expect(result).not.toBeNull();
      expect(result).toContain('<notepad-priority>');
      expect(result).toContain('</notepad-priority>');
      expect(result).toContain('## Priority Context');
      expect(result).toContain('Critical information');
    });

    it('should return null if notepad does not exist', () => {
      const result = formatNotepadContext(testDir);

      expect(result).toBeNull();
    });
  });

  describe('getWorkingMemory', () => {
    it('should return null if no notepad', () => {
      const result = getWorkingMemory(testDir);
      expect(result).toBeNull();
    });

    it('should extract working memory section', () => {
      addWorkingMemoryEntry(testDir, 'Work note');

      const result = getWorkingMemory(testDir);
      expect(result).not.toBeNull();
      expect(result).toContain('Work note');
    });

    it('should return null if section is empty', () => {
      initNotepad(testDir);

      const result = getWorkingMemory(testDir);
      expect(result).toBeNull();
    });
  });

  describe('getManualSection', () => {
    it('should return null if no notepad', () => {
      const result = getManualSection(testDir);
      expect(result).toBeNull();
    });

    it('should extract manual section', () => {
      addManualEntry(testDir, 'Manual note');

      const result = getManualSection(testDir);
      expect(result).not.toBeNull();
      expect(result).toContain('Manual note');
    });

    it('should return null if section is empty', () => {
      initNotepad(testDir);

      const result = getManualSection(testDir);
      expect(result).toBeNull();
    });
  });

  describe('edge cases', () => {
    it('should handle concurrent writes gracefully', () => {
      initNotepad(testDir);

      // Simulate concurrent writes
      const result1 = addWorkingMemoryEntry(testDir, 'Entry 1');
      const result2 = addManualEntry(testDir, 'Manual 1');
      const result3 = setPriorityContext(testDir, 'Priority 1');

      expect(result1).toBe(true);
      expect(result2).toBe(true);
      expect(result3.success).toBe(true);

      // Verify all sections exist
      const memory = getWorkingMemory(testDir);
      const manual = getManualSection(testDir);
      const priority = getPriorityContext(testDir);

      expect(memory).toContain('Entry 1');
      expect(manual).toContain('Manual 1');
      expect(priority).toBe('Priority 1');
    });

    it('should handle special characters in content', () => {
      const specialContent = 'Content with **markdown** and `code` and <tags>';

      setPriorityContext(testDir, specialContent);

      const result = getPriorityContext(testDir);
      expect(result).toBe(specialContent);
    });

    it('should handle multiline content', () => {
      const multilineContent = `Line 1
Line 2
Line 3`;

      setPriorityContext(testDir, multilineContent);

      const result = getPriorityContext(testDir);
      expect(result).toBe(multilineContent);
    });
  });

  // Regression coverage for issue #4040: `replaceSection` used the raw section
  // text as a `String.prototype.replace` replacement pattern, and its boundary
  // lookahead was not anchored to a line start.
  describe('replaceSection integrity (issue #4040)', () => {
    const countMatches = (content: string, pattern: RegExp): number =>
      content.match(pattern)?.length ?? 0;

    it('keeps literal $ sequences in priority context', () => {
      setPriorityContext(testDir, "price was $1,699 and $& and $` and $' and $1");

      expect(getPriorityContext(testDir)).toBe(
        "price was $1,699 and $& and $` and $' and $1",
      );
    });

    it('keeps literal $ sequences in working memory entries', () => {
      addWorkingMemoryEntry(testDir, 'price was $1,699 today');

      const content = readFileSync(getNotepadPath(testDir), 'utf-8');
      expect(content).toContain('price was $1,699 today');
      expect(countMatches(content, /## Working Memory/g)).toBe(1);
    });

    it('does not grow the file when an entry contains $-prefixed patterns', () => {
      addWorkingMemoryEntry(testDir, 'seed entry');
      const notepadPath = getNotepadPath(testDir);
      const before = readFileSync(notepadPath, 'utf-8').length;

      addWorkingMemoryEntry(testDir, "a$'b");

      const after = readFileSync(notepadPath, 'utf-8').length;
      // The entry plus its `### ` timestamp heading is well under 200 bytes; the
      // pre-fix bug roughly doubled the whole file.
      expect(after - before).toBeLessThan(200);
    });

    it('leaves no stale duplicated section after repeated writes', () => {
      addWorkingMemoryEntry(testDir, 'plain entry one');
      addWorkingMemoryEntry(testDir, 'plain entry two');
      addWorkingMemoryEntry(testDir, 'plain entry three');

      const content = readFileSync(getNotepadPath(testDir), 'utf-8');
      expect(countMatches(content, /## Working Memory/g)).toBe(1);
      expect(countMatches(content, /plain entry one/g)).toBe(1);
      // No `### ` entry heading may be demoted to `## `.
      expect(countMatches(content, /^## 20/gm)).toBe(0);
    });

    it('leaves no stale duplicated MANUAL section after repeated writes', () => {
      addManualEntry(testDir, 'manual one');
      addManualEntry(testDir, 'manual two');
      addManualEntry(testDir, 'manual three');

      const content = readFileSync(getNotepadPath(testDir), 'utf-8');
      expect(countMatches(content, /## MANUAL/g)).toBe(1);
      expect(countMatches(content, /manual one/g)).toBe(1);
    });

    it('keeps every section heading exactly once across mixed writes', () => {
      setPriorityContext(testDir, 'priority one');
      addWorkingMemoryEntry(testDir, 'working one');
      addManualEntry(testDir, 'manual one');
      setPriorityContext(testDir, 'priority two');
      addWorkingMemoryEntry(testDir, 'working two');
      addManualEntry(testDir, 'manual two');

      const content = readFileSync(getNotepadPath(testDir), 'utf-8');
      expect(countMatches(content, /^## Priority Context$/gm)).toBe(1);
      expect(countMatches(content, /^## Working Memory$/gm)).toBe(1);
      expect(countMatches(content, /^## MANUAL$/gm)).toBe(1);

      expect(getPriorityContext(testDir)).toBe('priority two');
      expect(getWorkingMemory(testDir)).toContain('working one');
      expect(getWorkingMemory(testDir)).toContain('working two');
      expect(getManualSection(testDir)).toContain('manual one');
      expect(getManualSection(testDir)).toContain('manual two');
    });
  });
});

describe('Working Memory session markers', () => {
  let testDir: string;
  let folder: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;
  let previousMemory: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    previousMemory = process.env.OMC_MEMORY;
    testDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'notepad-session-test-')));
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    process.env.OMC_STATE_DIR = join(testDir, 'centralized-state');
    process.env.OMC_MEMORY = '1';
    // A folder under the home directory: the home directory itself has no notepad under OMC_MEMORY=1.
    folder = join(testDir, 'project');
    mkdirSync(folder);
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (previousMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = previousMemory;
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  const stamp = expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  it('writes the marker on the line under the heading and keeps it out of the read text', () => {
    expect(addWorkingMemoryEntry(folder, 'first note', 'sess-a')).toBe(true);

    const file = readFileSync(getNotepadPath(folder), 'utf-8');
    expect(file).toMatch(/^### \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n<!-- S:sess-a -->\nfirst note$/m);
    expect(getWorkingMemory(folder)).toContain('first note');
    expect(getWorkingMemory(folder)).not.toContain('S:sess-a');
  });

  it('writes no marker without OMC_MEMORY=1', () => {
    delete process.env.OMC_MEMORY;

    expect(addWorkingMemoryEntry(folder, 'plain note', 'sess-a')).toBe(true);

    expect(readFileSync(getNotepadPath(folder), 'utf-8')).not.toContain('<!-- S:');
  });

  it('writes no marker for an id that could end the comment', () => {
    expect(addWorkingMemoryEntry(folder, 'odd id note', 'x --> y')).toBe(true);

    expect(readFileSync(getNotepadPath(folder), 'utf-8')).not.toContain('<!-- S:');
    expect(getWorkingMemory(folder)).toContain('odd id note');
  });

  it('returns the entries of this session newest first, and counts the entries with no marker', () => {
    addWorkingMemoryEntry(folder, 'unmarked note');
    addWorkingMemoryEntry(folder, 'mine one', 'sess-a');
    addWorkingMemoryEntry(folder, 'other session', 'sess-b');
    addWorkingMemoryEntry(folder, 'mine two', 'sess-a');

    expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({
      entries: [
        { timestamp: stamp, content: 'mine two' },
        { timestamp: stamp, content: 'mine one' },
      ],
      others: 2,
    });
  });

  it('reads a notepad written without markers as before and only counts its entries', () => {
    addWorkingMemoryEntry(folder, 'first');
    addWorkingMemoryEntry(folder, 'second');

    expect(getWorkingMemory(folder)).toMatch(/^### \d{4}-\d{2}-\d{2} \d{2}:\d{2}\nfirst\n### \d{4}-\d{2}-\d{2} \d{2}:\d{2}\nsecond$/);
    expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({ entries: [], others: 2 });
  });

  it('removes an expired entry with its marker and keeps the marked entry after it', () => {
    addWorkingMemoryEntry(folder, 'expired', 'sess-a');
    addWorkingMemoryEntry(folder, 'kept', 'sess-a');
    const path = getNotepadPath(folder);
    writeFileSync(path, readFileSync(path, 'utf-8').replace(/^### .*$/m, '### 2000-01-01 00:00'));

    expect(pruneOldEntries(folder, 7)).toEqual({ pruned: 1, remaining: 1 });

    const file = readFileSync(path, 'utf-8');
    expect(file).not.toContain('expired');
    expect(file).toContain('<!-- S:sess-a -->\nkept');
  });

  it('keeps the notes of two sessions in two worktrees of one repository apart', () => {
    const identity = { GIT_AUTHOR_NAME: 'notepad-test', GIT_AUTHOR_EMAIL: 'notepad-test@example.invalid', GIT_COMMITTER_NAME: 'notepad-test', GIT_COMMITTER_EMAIL: 'notepad-test@example.invalid' };
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...identity }, stdio: 'pipe' });
    const repo = join(testDir, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'initial']);
    const worktreeA = join(testDir, 'worktree-a');
    const worktreeB = join(testDir, 'worktree-b');
    git(repo, ['worktree', 'add', '-q', '--detach', worktreeA]);
    git(repo, ['worktree', 'add', '-q', '--detach', worktreeB]);

    // A linked worktree belongs to the main worktree of its repository: both worktrees share one notepad.
    expect(getNotepadPath(worktreeA)).toBe(getNotepadPath(repo));
    expect(getNotepadPath(worktreeB)).toBe(getNotepadPath(repo));

    addWorkingMemoryEntry(worktreeA, 'alpha one', 'sess-a');
    addWorkingMemoryEntry(worktreeB, 'beta one', 'sess-b');
    addWorkingMemoryEntry(worktreeA, 'alpha two', 'sess-a');

    expect(sessionWorkingMemory(worktreeA, 'sess-a')).toEqual({
      entries: [
        { timestamp: stamp, content: 'alpha two' },
        { timestamp: stamp, content: 'alpha one' },
      ],
      others: 1,
    });
    expect(sessionWorkingMemory(worktreeB, 'sess-b')).toEqual({
      entries: [{ timestamp: stamp, content: 'beta one' }],
      others: 2,
    });
  });

  it('writes no marker for an entry with no session id, and counts it for every session', async () => {
    const previous = process.env.CLAUDE_CODE_SESSION_ID;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(folder);
    try {
      delete process.env.CLAUDE_CODE_SESSION_ID;
      expect((await notepadWriteWorkingTool.handler({ content: 'unset note' })).isError).toBeUndefined();
      process.env.CLAUDE_CODE_SESSION_ID = '';
      expect((await notepadWriteWorkingTool.handler({ content: 'empty note' })).isError).toBeUndefined();
      expect(addWorkingMemoryEntry(folder, 'direct note', '')).toBe(true);
      expect(readFileSync(getNotepadPath(folder), 'utf-8')).not.toContain('<!-- S:');
      expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({ entries: [], others: 3 });

      process.env.CLAUDE_CODE_SESSION_ID = 'sess-a';
      expect((await notepadWriteWorkingTool.handler({ content: 'session note' })).isError).toBeUndefined();
      expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({
        entries: [{ timestamp: stamp, content: 'session note' }],
        others: 3,
      });
    } finally {
      cwd.mockRestore();
      if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = previous;
    }
  });

  it('keeps an entry with no session id out of every session, when its text begins with a marker line', () => {
    expect(addWorkingMemoryEntry(folder, '<!-- S:sess-a -->\nlooks like a session note')).toBe(true);

    expect(readFileSync(getNotepadPath(folder), 'utf-8')).toMatch(/^### \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n\n<!-- S:sess-a -->\nlooks like a session note$/m);
    expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({ entries: [], others: 1 });
    expect(getWorkingMemory(folder)).toContain('looks like a session note');
  });

  it('reads an entry of a session back unchanged when its text begins with another session marker', () => {
    expect(addWorkingMemoryEntry(folder, '<!-- S:sess-b -->\nquoted marker', 'sess-a')).toBe(true);

    expect(sessionWorkingMemory(folder, 'sess-a')).toEqual({
      entries: [{ timestamp: stamp, content: '<!-- S:sess-b -->\nquoted marker' }],
      others: 0,
    });
    expect(sessionWorkingMemory(folder, 'sess-b')).toEqual({ entries: [], others: 1 });
  });

  it('returns null for a location with no notepad', () => {
    expect(sessionWorkingMemory(testDir, 'sess-a')).toBeNull();
  });
});
