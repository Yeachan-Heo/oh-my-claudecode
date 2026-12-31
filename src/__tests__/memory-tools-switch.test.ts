import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools } from '../mcp/tool-registry.js';

/** The variables the memory switches read: each one set on its own, or all of them through OMC_MEMORY. */
const SWITCH_VARIABLES = ['OMC_MEMORY', 'OMC_MEMORY_INDEX', 'OMC_WIKI_HISTORY', 'OMC_RECALL_SEARCH'] as const;

type Env = Record<string, string | undefined>;

/** Tool names of the standalone MCP registry for an environment; the registry takes the environment as an argument. */
function registryNames(env: Env): string[] {
  return buildAllTools(env).map((tool) => tool.name);
}

/** Tool names of the public aggregate allCustomTools, which reads process.env when its module loads. */
async function aggregateNames(env: Env): Promise<string[]> {
  const saved = Object.fromEntries(SWITCH_VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of SWITCH_VARIABLES) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
  try {
    const aggregate = await import('../tools/index.js');
    return aggregate.allCustomTools.map((tool) => tool.name);
  } finally {
    for (const key of SWITCH_VARIABLES) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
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

    expect(umbrella).toEqual(registryNames({ OMC_MEMORY_INDEX: '1', OMC_WIKI_HISTORY: '1', OMC_RECALL_SEARCH: '1' }));
    expect(umbrella).toContain('recall_search');
    expect(umbrella).not.toEqual(registryNames({}));
  });

  it('lets a variable that is set decide its own switch over OMC_MEMORY=1', () => {
    expect(registryNames({ OMC_MEMORY: '1', OMC_RECALL_SEARCH: '0' })).not.toContain('recall_search');
    expect(registryNames({ OMC_MEMORY: '1', OMC_WIKI_HISTORY: '0' })).toEqual(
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
    expect(await aggregateNames({ OMC_MEMORY: '0' })).toEqual(none);
  }, 30_000);

  it('lists recall_search with OMC_MEMORY=1, the same as OMC_RECALL_SEARCH=1', async () => {
    const umbrella = await aggregateNames({ OMC_MEMORY: '1' });

    expect(umbrella).toContain('recall_search');
    expect(umbrella).toEqual(await aggregateNames({ OMC_RECALL_SEARCH: '1' }));
  }, 30_000);

  it('holds no memory tool that the MCP registry lacks with OMC_MEMORY=1', async () => {
    const registry = registryNames({ OMC_MEMORY: '1' });
    const aggregate = await aggregateNames({ OMC_MEMORY: '1' });

    expect(aggregate.filter((name) => registry.includes(name))).toEqual(aggregate);
    expect(registry).toContain('recall_search');
  }, 30_000);
});
