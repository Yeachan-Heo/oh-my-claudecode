import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPromptPrerequisiteDenyReason,
  buildPromptPrerequisiteReminder,
  extractFilePaths,
  extractRequiredToolCalls,
  getPromptPrerequisiteConfig,
  isPromptPrerequisiteBlockingTool,
  parsePromptPrerequisiteSections,
  recordPromptPrerequisiteProgress,
  type PromptPrerequisiteState,
} from '../prompt-prerequisites/index.js';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeModeState } from '../../lib/mode-state-io.js';

describe('prompt prerequisite parser', () => {
  it('parses default sections, tool calls, and file paths', () => {
    const config = getPromptPrerequisiteConfig();
    const parsed = parsePromptPrerequisiteSections(
      `ralph fix issue\n\n# MÉMOIRE\nCall supermemory search and notepad_read first.\n\n# VERIFY-FIRST\nOpen src/hooks/bridge.ts and ./docs/plan.md before editing.\n\n# CONTEXT\nAlso use project_memory_read.`,
      config,
    );

    expect(parsed.sections.map((section) => section.kind)).toEqual([
      'memory',
      'verifyFirst',
      'context',
    ]);
    expect(parsed.requiredToolCalls).toEqual([
      'notepad_read',
      'supermemory.search',
      'project_memory_read',
    ]);
    expect(parsed.requiredFilePaths).toEqual([
      'src/hooks/bridge.ts',
      './docs/plan.md',
    ]);
  });

  it('supports configurable section aliases', () => {
    const config = getPromptPrerequisiteConfig({
      promptPrerequisites: {
        sectionNames: {
          memory: ['Brain Dump'],
        },
      },
    });

    const parsed = parsePromptPrerequisiteSections(
      `# Brain Dump\nRun notepad_read before editing.`,
      config,
    );

    expect(parsed.sections).toHaveLength(1);
    expect(parsed.sections[0]?.kind).toBe('memory');
    expect(parsed.requiredToolCalls).toEqual(['notepad_read']);
  });

  describe('OMC_PROMPT_PREREQUISITES_SKIP_FENCES', () => {
    const SWITCH = 'OMC_PROMPT_PREREQUISITES_SKIP_FENCES';
    let saved: string | undefined;

    beforeEach(() => {
      saved = process.env[SWITCH];
      delete process.env[SWITCH];
    });

    afterEach(() => {
      if (saved === undefined) {
        delete process.env[SWITCH];
      } else {
        process.env[SWITCH] = saved;
      }
    });

    describe('unset or any value other than 1: a heading inside a fence counts, as before', () => {
      it('starts a section from a heading inside a fenced code block', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          `ralph fix issue\n\nExample doc:\n\`\`\`markdown\n# MEMORY\nCall notepad_read and open src/a.ts\n\`\`\``,
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['memory']);
        expect(parsed.requiredToolCalls).toEqual(['notepad_read']);
        expect(parsed.requiredFilePaths).toEqual(['src/a.ts']);
      });

      it('ends a section at a comment heading inside a fenced code block', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          `ralph fix issue\n\n# VERIFY-FIRST\nCheck script:\n\`\`\`bash\n# run tests\necho ok\n\`\`\`\nRead src/hooks/bridge.ts and call notepad_read before editing.`,
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
        expect(parsed.requiredToolCalls).toEqual([]);
        expect(parsed.requiredFilePaths).toEqual([]);
      });

      it('keeps a section after a fence left open to the end of the prompt', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n```\n# VERIFY-FIRST\nRead ./a.ts',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
        expect(parsed.requiredFilePaths).toEqual(['./a.ts']);
      });

      it('treats a value other than 1 as unset', () => {
        process.env[SWITCH] = '0';
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n```\n# VERIFY-FIRST\nRead ./a.ts',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
      });
    });

    describe('set to 1: fenced code blocks hide headings', () => {
      beforeEach(() => {
        process.env[SWITCH] = '1';
      });

      it('does not end a section at a comment heading inside a fenced code block', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          `ralph fix issue\n\n# VERIFY-FIRST\nCheck script:\n\`\`\`bash\n# run tests\necho ok\n\`\`\`\nRead src/hooks/bridge.ts and call notepad_read before editing.`,
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
        expect(parsed.requiredToolCalls).toEqual(['notepad_read']);
        expect(parsed.requiredFilePaths).toEqual(['src/hooks/bridge.ts']);
      });

      it('does not start a section from a heading inside a fenced code block', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          `ralph fix issue\n\nExample doc:\n\`\`\`markdown\n# MEMORY\nCall notepad_read and open src/a.ts\n\`\`\``,
          config,
        );

        expect(parsed.sections).toEqual([]);
        expect(parsed.requiredToolCalls).toEqual([]);
        expect(parsed.requiredFilePaths).toEqual([]);
      });

      it('treats a one-line backtick span as text, not as a fence opener', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n```npm test``` is the check\n# VERIFY-FIRST\nRead ./a.ts',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
        expect(parsed.requiredFilePaths).toEqual(['./a.ts']);
      });

      it('closes a backtick fence only with a line that holds just the fence characters', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n```\n# MEMORY\n```bash\n# VERIFY-FIRST\nRead ./a.ts\n```',
          config,
        );

        expect(parsed.sections).toEqual([]);
        expect(parsed.requiredFilePaths).toEqual([]);
      });

      it('keeps a tilde fence open until a tilde fence at least as long closes it', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n~~~~\n# MEMORY\n~~~\n# VERIFY-FIRST\nRead ./a.ts\n~~~~\n# CONTEXT\nRead ./b.ts',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['context']);
        expect(parsed.requiredFilePaths).toEqual(['./b.ts']);
      });

      it('keeps a fence unclosed to the end of the prompt, as CommonMark does', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n```\n# VERIFY-FIRST\nRead ./a.ts',
          config,
        );

        expect(parsed.sections).toEqual([]);
        expect(parsed.requiredFilePaths).toEqual([]);
      });

      it('masks CRLF fences and still finds the section after them', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\r\n```bash\r\n# MEMORY\r\n```\r\n# VERIFY-FIRST\r\nRead ./a.ts\r\n',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['verifyFirst']);
        expect(parsed.requiredFilePaths).toEqual(['./a.ts']);
      });

      it('closes a four-backtick fence only with a fence at least four backticks long', () => {
        const config = getPromptPrerequisiteConfig();
        const parsed = parsePromptPrerequisiteSections(
          'ralph fix issue\n````\n```\n# MEMORY\n```\n````\n# CONTEXT\nRead ./a.ts',
          config,
        );

        expect(parsed.sections.map((section) => section.kind)).toEqual(['context']);
        expect(parsed.requiredFilePaths).toEqual(['./a.ts']);
      });
    });
  });

  it('extracts supported tool names and ignores non-path text', () => {
    expect(extractRequiredToolCalls('Use mcp__supermemory__search, project_memory_read, then notepad_read.')).toEqual([
      'notepad_read',
      'project_memory_read',
      'supermemory.search',
    ]);
    expect(extractFilePaths('Read README and https://example.com but also src/index.ts and ../notes/todo.md')).toEqual([
      'src/index.ts',
      '../notes/todo.md',
    ]);
  });


  it('drops trailing sentence punctuation from file paths', () => {
    expect(extractFilePaths('Read ./docs/plan.md.')).toEqual(['./docs/plan.md']);
    expect(extractFilePaths('Read src/hooks/bridge.ts.')).toEqual(['src/hooks/bridge.ts']);
  });

  describe('OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS', () => {
    const SWITCH = 'OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS';
    let saved: string | undefined;

    beforeEach(() => {
      saved = process.env[SWITCH];
      delete process.env[SWITCH];
    });

    afterEach(() => {
      if (saved === undefined) {
        delete process.env[SWITCH];
      } else {
        process.env[SWITCH] = saved;
      }
    });

    it('unset: a single-segment absolute name is a required path, as before', () => {
      expect(extractFilePaths('Use /ralph and /verify skills')).toEqual(['/ralph', '/verify']);
      expect(extractFilePaths('Run /Makefile first')).toEqual(['/Makefile']);
      expect(extractFilePaths('Open /repo/src/a.ts and /ralph')).toEqual(['/repo/src/a.ts', '/ralph']);
    });

    it('set to 1: a single-segment absolute name without extension is a slash command, not a path', () => {
      process.env[SWITCH] = '1';
      expect(extractFilePaths('Use /ralph and /verify skills')).toEqual([]);
      expect(extractFilePaths('Run /Makefile first')).toEqual([]);
      expect(extractFilePaths('Open /repo/src/a.ts and /ralph')).toEqual(['/repo/src/a.ts']);
    });

    it('set to 1: a multi-segment or extensioned absolute path and the ./ form stay paths', () => {
      process.env[SWITCH] = '1';
      expect(extractFilePaths('Run ./Makefile first')).toEqual(['./Makefile']);
      expect(extractFilePaths('Open /repo/src/a.ts first')).toEqual(['/repo/src/a.ts']);
      expect(extractFilePaths('Open /etc/hosts.d/x first')).toEqual(['/etc/hosts.d/x']);
    });

    it('any value other than 1 keeps the default', () => {
      process.env[SWITCH] = '0';
      expect(extractFilePaths('Run /Makefile first')).toEqual(['/Makefile']);
    });
  });

  it('builds reminder and deny text', () => {
    const state: PromptPrerequisiteState = {
      active: true,
      session_id: 'sess',
      execution_keywords: ['ralph'],
      required_tool_calls: ['notepad_read'],
      required_file_paths: ['src/hooks/bridge.ts'],
      completed_tool_calls: [],
      completed_file_paths: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    expect(buildPromptPrerequisiteReminder(state)).toContain('[BLOCKING PREREQUISITE GATE]');
    expect(buildPromptPrerequisiteDenyReason(state, 'Edit')).toContain('Blocking Edit');
    expect(isPromptPrerequisiteBlockingTool('Edit', getPromptPrerequisiteConfig())).toBe(true);
    expect(isPromptPrerequisiteBlockingTool('Read', getPromptPrerequisiteConfig())).toBe(false);
  });
});

describe('prompt prerequisite progress tracking', () => {
  it('tracks prerequisite tool calls and file reads until complete', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'prompt-prereq-'));
    try {
      writeModeState('prompt-prerequisites', {
        active: true,
        session_id: 'sess',
        execution_keywords: ['ralph'],
        required_tool_calls: ['notepad_read', 'project_memory_read'],
        required_file_paths: ['src/hooks/bridge.ts'],
        completed_tool_calls: [],
        completed_file_paths: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, tempDir, 'sess');

      const afterNotepad = recordPromptPrerequisiteProgress(tempDir, 'sess', 'mcp__omx_notepad__notepad_read', {});
      expect(afterNotepad?.toolSatisfied).toBe('notepad_read');
      expect(afterNotepad?.isComplete).toBe(false);

      const afterRead = recordPromptPrerequisiteProgress(tempDir, 'sess', 'Read', { file_path: 'src/hooks/bridge.ts' });
      expect(afterRead?.fileSatisfied).toBe('src/hooks/bridge.ts');
      expect(afterRead?.isComplete).toBe(false);

      const afterMemory = recordPromptPrerequisiteProgress(tempDir, 'sess', 'project_memory_read', {});
      expect(afterMemory?.toolSatisfied).toBe('project_memory_read');
      expect(afterMemory?.isComplete).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('matches a ./ prefixed file requirement against absolute and relative Read paths', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'prompt-prereq-'));
    try {
      for (const readPath of [join(tempDir, 'docs', 'plan.md'), 'docs/plan.md']) {
        writeModeState('prompt-prerequisites', {
          active: true,
          session_id: 'sess',
          execution_keywords: ['ralph'],
          required_tool_calls: [],
          required_file_paths: ['./docs/plan.md'],
          completed_tool_calls: [],
          completed_file_paths: [],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }, tempDir, 'sess');

        const afterRead = recordPromptPrerequisiteProgress(tempDir, 'sess', 'Read', { file_path: readPath });
        expect(afterRead?.fileSatisfied, readPath).toBe('./docs/plan.md');
        expect(afterRead?.isComplete, readPath).toBe(true);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('matches an absolute file requirement against a relative Read path', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'prompt-prereq-'));
    try {
      writeModeState('prompt-prerequisites', {
        active: true,
        session_id: 'sess',
        execution_keywords: ['ralph'],
        required_tool_calls: [],
        required_file_paths: [join(tempDir, 'docs', 'plan.md')],
        completed_tool_calls: [],
        completed_file_paths: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, tempDir, 'sess');

      const afterRead = recordPromptPrerequisiteProgress(tempDir, 'sess', 'Read', { file_path: 'docs/plan.md' });
      expect(afterRead?.fileSatisfied).toBe(join(tempDir, 'docs', 'plan.md'));
      expect(afterRead?.isComplete).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not satisfy a requirement with a Read path that keeps trailing punctuation', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'prompt-prereq-'));
    try {
      writeModeState('prompt-prerequisites', {
        active: true,
        session_id: 'sess',
        execution_keywords: ['ralph'],
        required_tool_calls: [],
        required_file_paths: ['docs/plan.md'],
        completed_tool_calls: [],
        completed_file_paths: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, tempDir, 'sess');

      const afterPunctuated = recordPromptPrerequisiteProgress(tempDir, 'sess', 'Read', { file_path: 'docs/plan.md.' });
      expect(afterPunctuated?.fileSatisfied).toBeNull();
      expect(afterPunctuated?.isComplete).toBe(false);

      const afterExact = recordPromptPrerequisiteProgress(tempDir, 'sess', 'Read', { file_path: 'docs/plan.md' });
      expect(afterExact?.fileSatisfied).toBe('docs/plan.md');
      expect(afterExact?.isComplete).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
