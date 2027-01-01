import { describe, expect, it } from 'vitest';
import { filterDisabledTools, filterOnlyTools, parseOnlyTools } from '../disable-tools.js';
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
