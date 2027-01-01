import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools } from '../mcp/tool-registry.js';

type Env = Record<string, string | undefined>;

/** Tool names of the standalone MCP registry for an environment; the registry takes the environment as an argument. */
function registryNames(env: Env): string[] {
  return buildAllTools(env).map((tool) => tool.name);
}

/** The tools that OMC_MEMORY=1 adds to both registries. */
const MEMORY_TOOLS = ['memory_save', 'memory_entry'];

function withoutMemoryTools(names: string[]): string[] {
  return names.filter((name) => !MEMORY_TOOLS.includes(name));
}

/** The OMC_* variables of a process environment. */
function omcVariables(): Env {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('OMC_')));
}

function clearOmcVariables(): void {
  for (const key of Object.keys(omcVariables())) delete process.env[key];
}

/**
 * Tool names of the public aggregate allCustomTools, which reads process.env when its module loads. The shell's own OMC_*
 * variables are set aside while it loads, so the names depend on env alone.
 */
async function aggregateNames(env: Env): Promise<string[]> {
  const saved = omcVariables();
  clearOmcVariables();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
  vi.resetModules();
  try {
    const aggregate = await import('../tools/index.js');
    return aggregate.allCustomTools.map((tool) => tool.name);
  } finally {
    clearOmcVariables();
    Object.assign(process.env, saved);
    vi.resetModules();
  }
}

describe('memory switches in the MCP registry', () => {
  it('leaves the tool list as it is with no switch variable: unset, blank or 0', () => {
    const none = registryNames({});

    expect(registryNames({ OMC_MEMORY: '' })).toEqual(none);
    expect(registryNames({ OMC_MEMORY: ' ' })).toEqual(none);
    expect(registryNames({ OMC_MEMORY: '0' })).toEqual(none);
    expect(none).not.toContain('recall_search');
    expect(registryNames({ OMC_MEMORY_INDEX: '1' })).not.toEqual(none);
  });

  it('turns the index, history and recall search on together with OMC_MEMORY=1, as the three variables do', () => {
    const umbrella = registryNames({ OMC_MEMORY: '1' });

    expect(withoutMemoryTools(umbrella)).toEqual(registryNames({ OMC_MEMORY_INDEX: '1', OMC_WIKI_HISTORY: '1', OMC_RECALL_SEARCH: '1' }));
    expect(umbrella).toContain('recall_search');
    expect(umbrella).not.toEqual(registryNames({}));
  });

  it('registers memory_save and memory_entry only with OMC_MEMORY=1, not with the settings it implies', () => {
    expect(registryNames({ OMC_MEMORY: '1' })).toEqual(expect.arrayContaining(MEMORY_TOOLS));
    for (const env of [{}, { OMC_MEMORY: '0' }, { OMC_MEMORY_INDEX: '1', OMC_WIKI_HISTORY: '1', OMC_RECALL_SEARCH: '1' }]) {
      expect(registryNames(env)).not.toContain('memory_save');
      expect(registryNames(env)).not.toContain('memory_entry');
    }
  });

  it('lets a variable that is set decide its own switch over OMC_MEMORY=1', () => {
    expect(registryNames({ OMC_MEMORY: '1', OMC_RECALL_SEARCH: '0' })).not.toContain('recall_search');
    expect(withoutMemoryTools(registryNames({ OMC_MEMORY: '1', OMC_WIKI_HISTORY: '0' }))).toEqual(
      registryNames({ OMC_MEMORY_INDEX: '1', OMC_RECALL_SEARCH: '1' }),
    );
  });
});

describe('memory switches in the public aggregate (src/tools)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.resetModules();
  });

  it('leaves the aggregate as it is with no switch variable', async () => {
    const none = await aggregateNames({});

    expect(none).not.toContain('recall_search');
    expect(none).not.toContain('memory_save');
    expect(none).not.toContain('memory_entry');
    expect(await aggregateNames({ OMC_MEMORY: '0' })).toEqual(none);
  }, 30_000);

  it('lists recall_search with OMC_MEMORY=1, the same as OMC_RECALL_SEARCH=1', async () => {
    const umbrella = await aggregateNames({ OMC_MEMORY: '1' });

    expect(umbrella).toContain('recall_search');
    expect(withoutMemoryTools(umbrella)).toEqual(await aggregateNames({ OMC_RECALL_SEARCH: '1' }));
  }, 30_000);

  it('lists memory_save and memory_entry with OMC_MEMORY=1 and not with OMC_RECALL_SEARCH=1 alone', async () => {
    const recallOnly = await aggregateNames({ OMC_RECALL_SEARCH: '1' });

    expect(recallOnly).not.toContain('memory_save');
    expect(recallOnly).not.toContain('memory_entry');
    expect(await aggregateNames({ OMC_MEMORY: '1' })).toEqual(expect.arrayContaining(MEMORY_TOOLS));
  }, 30_000);

  it('holds no memory tool that the MCP registry lacks with OMC_MEMORY=1', async () => {
    const registry = registryNames({ OMC_MEMORY: '1' });
    const aggregate = await aggregateNames({ OMC_MEMORY: '1' });

    expect(aggregate.filter((name) => registry.includes(name))).toEqual(aggregate);
    expect(registry).toContain('recall_search');
  }, 30_000);
});
