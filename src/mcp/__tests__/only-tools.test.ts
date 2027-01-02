import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterDisabledTools, filterOnlyTools, parseOnlyTools } from '../disable-tools.js';
import { buildAllTools } from '../tool-registry.js';
import { optInInstructions, type OptInEnv } from '../../tools/opt-in-tools.js';
import { TOOL_CATEGORIES, type ToolCategory } from '../../constants/index.js';

interface NamedTool {
  name: string;
  category?: ToolCategory;
}

// The group is matched by name: memory_list shares the memory category but is not in the group, so it is dropped.
const tools: NamedTool[] = [
  { name: 'wiki_query', category: TOOL_CATEGORIES.WIKI },
  { name: 'memory_save', category: TOOL_CATEGORIES.MEMORY },
  { name: 'memory_list', category: TOOL_CATEGORIES.MEMORY },
  { name: 'notepad_read', category: TOOL_CATEGORIES.NOTEPAD },
  { name: 'memory_entry', category: TOOL_CATEGORIES.MEMORY },
  { name: 'recall_search', category: TOOL_CATEGORIES.RECALL },
];

describe('parseOnlyTools', () => {
  it('is undefined when OMC_ONLY_TOOLS is unset or blank', () => {
    for (const value of [undefined, '', '   ']) {
      expect(parseOnlyTools(value)).toBeUndefined();
    }
  });

  it('returns the group for a known name, trimmed and case-insensitive', () => {
    expect(parseOnlyTools(' Memory ')).toBe('memory');
  });

  it('throws on an unknown name, naming it, so the server does not start', () => {
    expect(() => parseOnlyTools('nosuchgroup')).toThrow('nosuchgroup');
    expect(() => parseOnlyTools('memory,wiki')).toThrow('memory,wiki');
  });

  it('does not accept an inherited object property as a group', () => {
    expect(() => parseOnlyTools('constructor')).toThrow('constructor');
    expect(() => parseOnlyTools('__proto__')).toThrow('__proto__');
  });
});

describe('filterOnlyTools', () => {
  it('keeps exactly the three memory tools, in their order', () => {
    const names = filterOnlyTools(tools, 'memory').map(tool => tool.name);
    expect(names).toEqual(['memory_save', 'memory_entry', 'recall_search']);
  });

  it('keeps every tool when no group is named', () => {
    expect(filterOnlyTools(tools, undefined)).toEqual(tools);
  });

  it('still lets OMC_DISABLE_TOOLS hide a tool of the group', () => {
    const grouped = filterOnlyTools(tools, 'memory');
    expect(grouped.map(tool => tool.name)).toContain('recall_search');
    expect(filterDisabledTools(grouped, 'recall').map(tool => tool.name)).toEqual(['memory_save', 'memory_entry']);
    expect(filterDisabledTools(grouped, 'memory').map(tool => tool.name)).toEqual(['recall_search']);
  });
});

describe('memory instruction under OMC_ONLY_TOOLS=memory', () => {
  const MEMORY_ON: OptInEnv = { OMC_MEMORY: '1' };

  it('names only the tools of the group, which are all it exposes', () => {
    const tools = filterOnlyTools(buildAllTools(MEMORY_ON), 'memory');
    expect(tools.map((tool) => tool.name).sort()).toEqual(['memory_entry', 'memory_save', 'recall_search']);
    const text = optInInstructions(tools, MEMORY_ON) ?? '';
    expect(text).toContain('memory_save');
    expect(text).toContain('recall_search');
    expect(text).not.toContain('notepad_write_working');
    expect(text).not.toContain('project_memory_add_directive');
  });

  it('names only the search tool when OMC_DISABLE_TOOLS hides the save tools of the group', () => {
    const tools = filterDisabledTools(filterOnlyTools(buildAllTools(MEMORY_ON), 'memory'), 'memory');
    expect(tools.map((tool) => tool.name)).toEqual(['recall_search']);
    const text = optInInstructions(tools, MEMORY_ON) ?? '';
    expect(text).toContain('recall_search');
    expect(text.split('\n')).toHaveLength(1);
    expect(text).not.toContain('memory_save');
  });
});

describe('importing the registry with OMC_ONLY_TOOLS and OMC_MEMORY_PROJECT', () => {
  const NAMES = ['OMC_ONLY_TOOLS', 'OMC_MEMORY', 'OMC_MEMORY_PROJECT'] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);
  const originalCwd = process.cwd();
  let base: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'only-tools-cwd-')));
    mkdirSync(join(base, 'project'));
    mkdirSync(join(base, 'start'));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    vi.resetModules();
  });

  it('does not change the working directory', async () => {
    const start = realpathSync.native(join(base, 'start'));
    process.env.OMC_ONLY_TOOLS = 'memory';
    process.env.OMC_MEMORY_PROJECT = realpathSync.native(join(base, 'project'));
    process.chdir(start);
    vi.resetModules();

    await import('../tool-registry.js');

    expect(process.cwd()).toBe(start);
  }, 30_000);
});
