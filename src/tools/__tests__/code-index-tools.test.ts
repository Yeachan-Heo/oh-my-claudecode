import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { refreshCodeIndex } from '../../lib/code-index/refresh.js';

// The handlers index the working directory before they answer: the spy shows whether a refusal came first.
vi.mock('../../lib/code-index/refresh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/code-index/refresh.js')>();
  return { ...actual, refreshCodeIndex: vi.fn(actual.refreshCodeIndex) };
});

const CODE_TOOLS = [
  'code_search',
  'code_enclosing',
  'code_callers',
  'code_callees',
  'code_impact',
  'code_tests_for',
  'code_test_gate',
  'code_history',
  'code_diagram',
];

function codeTool(name: string): ToolDef {
  const tool = buildOptInTools({ OMC_ENABLE_TOOLS: 'code' }).find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not registered with OMC_ENABLE_TOOLS=code`);
  return tool;
}

const savedSemantic = process.env.OMC_SEMANTIC_INDEX;

beforeAll(() => {
  delete process.env.OMC_SEMANTIC_INDEX;
});

afterEach(() => {
  delete process.env.OMC_SEMANTIC_INDEX;
  vi.clearAllMocks();
});

afterAll(() => {
  if (savedSemantic === undefined) delete process.env.OMC_SEMANTIC_INDEX;
  else process.env.OMC_SEMANTIC_INDEX = savedSemantic;
});

describe('code tool group', () => {
  it('registers nothing by default', () => {
    const names = buildOptInTools({}).map((tool) => tool.name);
    for (const name of CODE_TOOLS) expect(names).not.toContain(name);
  });

  it('registers the nine code tools with OMC_ENABLE_TOOLS=code, each tagged with the code category', () => {
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'code' });
    expect(tools.map((tool) => tool.name).sort()).toEqual([...CODE_TOOLS].sort());
    for (const tool of tools) {
      expect(tool.category, tool.name).toBe('code');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  it('code_search rejects an empty query without indexing', async () => {
    const result = await codeTool('code_search').handler({ query: '' });
    expect(result.isError).toBe(true);
    expect(refreshCodeIndex).not.toHaveBeenCalled();
  });

  it('code_search in semantic mode says how to switch the index on, without indexing', async () => {
    const result = await codeTool('code_search').handler({ query: 'user login', mode: 'semantic' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_SEMANTIC_INDEX=1');
    expect(refreshCodeIndex).not.toHaveBeenCalled();
  });
});
