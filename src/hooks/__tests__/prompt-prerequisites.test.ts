import { describe, expect, it } from 'vitest';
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

  it('does not treat a bare slash command as a file path', () => {
    expect(extractFilePaths('Use /ralph and /verify skills')).toEqual([]);
    expect(extractFilePaths('Open /repo/src/a.ts and /ralph')).toEqual(['/repo/src/a.ts']);
  });

  it('drops trailing sentence punctuation from file paths', () => {
    expect(extractFilePaths('Read ./docs/plan.md.')).toEqual(['./docs/plan.md']);
    expect(extractFilePaths('Read src/hooks/bridge.ts.')).toEqual(['src/hooks/bridge.ts']);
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
});
