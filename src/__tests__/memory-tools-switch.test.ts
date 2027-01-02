import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAllTools, getEnabledTools, prepareOnlyToolsProcess, standaloneTools, type ToolDef } from '../mcp/tool-registry.js';
import { memoryEntryTool } from '../tools/memory-entry.js';
import { memorySaveTool } from '../tools/memory-save.js';
import { recallTools } from '../tools/recall-tools.js';

const { harden } = vi.hoisted(() => ({ harden: vi.fn() }));
vi.mock('../utils/windows-search.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/windows-search.js')>()),
  hardenWindowsExeSearch: harden,
}));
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

/** The memory group of OMC_ONLY_TOOLS, with OMC_MEMORY=1 so that recall_search is registered. */
const ONLY_MEMORY: Env = { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY: '1' };
const MEMORY_GROUP = ['memory_entry', 'memory_save', 'recall_search'];

/** A successful reply of a memory tool, for the handler spies. */
const REPLY = { content: [{ type: 'text' as const, text: 'ok' }], isError: false };

function namesSorted(tools: ToolDef[]): string[] {
  return tools.map((tool) => tool.name).sort();
}

function toolNamed(tools: ToolDef[], name: string): ToolDef {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} is not listed`);
  return tool;
}

describe('OMC_ONLY_TOOLS in the standalone registry', () => {
  it('lists exactly the three tools of the memory group, with or without OMC_MEMORY=1', () => {
    expect(namesSorted(standaloneTools(ONLY_MEMORY))).toEqual(MEMORY_GROUP);
    expect(namesSorted(standaloneTools({ OMC_ONLY_TOOLS: 'memory' }))).toEqual(MEMORY_GROUP);
  });

  it('lists nothing of the group when OMC_MEMORY=0 sets the memory switch off', () => {
    expect(namesSorted(standaloneTools({ OMC_ONLY_TOOLS: 'memory', OMC_MEMORY: '0' }))).toEqual([]);
  });

  it('lists every built-in tool with OMC_ONLY_TOOLS unset or blank', () => {
    expect(namesSorted(standaloneTools({ OMC_MEMORY: '1' }))).toEqual(namesSorted(buildAllTools({ OMC_MEMORY: '1' })));
    expect(namesSorted(standaloneTools({ OMC_ONLY_TOOLS: ' ' }))).toEqual(namesSorted(buildAllTools({})));
  });

  it('refuses an unknown group, naming it', () => {
    expect(() => standaloneTools({ OMC_ONLY_TOOLS: 'nosuchgroup' })).toThrow('nosuchgroup');
  });

  it('stops the server at start with an unknown group, before the registry is loaded', async () => {
    const saved = process.env.OMC_ONLY_TOOLS;
    process.env.OMC_ONLY_TOOLS = 'nosuchgroup';
    vi.resetModules();
    try {
      await expect(import('../mcp/tool-registry.js')).rejects.toThrow('nosuchgroup');
    } finally {
      if (saved === undefined) delete process.env.OMC_ONLY_TOOLS;
      else process.env.OMC_ONLY_TOOLS = saved;
      vi.resetModules();
    }
  }, 30_000);

  it('still lets OMC_DISABLE_TOOLS hide one tool of the group', () => {
    expect(namesSorted(getEnabledTools('recall', standaloneTools(ONLY_MEMORY)))).toEqual(['memory_entry', 'memory_save']);
  });
});

describe('OMC_MEMORY_PROJECT for a client of the memory group', () => {
  let base: string;
  let project: string;
  let work: string;
  const launchCwd = process.cwd();

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-client-project-')));
    project = join(base, 'project');
    work = join(base, 'work');
    mkdirSync(project);
    mkdirSync(work);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(launchCwd);
    rmSync(base, { recursive: true, force: true });
  });

  // The registry copies each tool when it is built, so the spies are installed before standaloneTools is called.
  const [recallSearch] = recallTools;

  it('runs a write and a read in the project that OMC_MEMORY_PROJECT names, whatever workingDirectory the call gives', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    const read = vi.spyOn(recallSearch, 'handler').mockResolvedValue(REPLY);
    const tools = standaloneTools({ ...ONLY_MEMORY, OMC_MEMORY_PROJECT: project });

    await toolNamed(tools, 'memory_save').handler({ title: 'Cache', content: 'Use Redis.', workingDirectory: work });
    await toolNamed(tools, 'recall_search').handler({ query: 'cache', workingDirectory: work });

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
  });

  it('refuses a write and a read, without running them, when OMC_MEMORY_PROJECT is not a project directory', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    const read = vi.spyOn(recallSearch, 'handler').mockResolvedValue(REPLY);
    const args = { title: 'Cache', content: 'Use Redis.', query: 'cache' };

    for (const target of [join(base, 'missing'), '']) {
      const tools = standaloneTools({ ...ONLY_MEMORY, OMC_MEMORY_PROJECT: target });
      for (const name of ['memory_save', 'recall_search']) {
        const result = await toolNamed(tools, name).handler(args);
        expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('Memory refused') }] });
      }
    }
    expect(save).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('leaves workingDirectory as the call gives it without OMC_ONLY_TOOLS', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    const args = { title: 'Cache', content: 'Use Redis.', workingDirectory: work };

    await toolNamed(standaloneTools({ OMC_MEMORY: '1', OMC_MEMORY_PROJECT: project }), 'memory_save').handler(args);

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: work }));
  });

  it('runs a call of the group in the start directory without OMC_MEMORY_PROJECT, whatever workingDirectory the call gives', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    const args = { title: 'Cache', content: 'Use Redis.', workingDirectory: work };

    await toolNamed(standaloneTools(ONLY_MEMORY, project), 'memory_save').handler(args);

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
  });

  it('keeps the working directory of the process while a call of the group runs', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    process.chdir(work);

    await toolNamed(standaloneTools(ONLY_MEMORY, project), 'memory_save').handler({ title: 'Cache', content: 'Use Redis.' });

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
    expect(process.cwd()).toBe(work);
  });

  it('lists memory_entry in the group, so it is bound to the project too', async () => {
    const entry = vi.spyOn(memoryEntryTool, 'handler').mockResolvedValue(REPLY);
    const tools = standaloneTools({ ...ONLY_MEMORY, OMC_MEMORY_PROJECT: project });

    await toolNamed(tools, 'memory_entry').handler({ action: 'list', workingDirectory: work });

    expect(entry).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
  });

  it('keeps the group and its project in the list the server rebuilds from the process environment', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    const saved = { OMC_ONLY_TOOLS: process.env.OMC_ONLY_TOOLS, OMC_MEMORY: process.env.OMC_MEMORY, OMC_MEMORY_PROJECT: process.env.OMC_MEMORY_PROJECT };
    process.env.OMC_ONLY_TOOLS = 'memory';
    delete process.env.OMC_MEMORY;
    process.env.OMC_MEMORY_PROJECT = project;
    try {
      const tools = standaloneTools();
      expect(namesSorted(tools)).toEqual(MEMORY_GROUP);
      await toolNamed(tools, 'memory_save').handler({ title: 'Cache', content: 'Use Redis.', workingDirectory: work });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ workingDirectory: project }));
  });
});

describe('OMC_ONLY_TOOLS at process start', () => {
  let base: string;
  let project: string;
  let work: string;
  const startCwd = process.cwd();

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-client-start-')));
    project = join(base, 'project');
    work = join(base, 'work');
    mkdirSync(project);
    mkdirSync(work);
  });

  afterEach(() => {
    process.chdir(startCwd);
    rmSync(base, { recursive: true, force: true });
  });

  it('turns the memory switch on for the group unless the environment sets it', () => {
    const unset: Env = { OMC_ONLY_TOOLS: 'memory' };
    const blank: Env = { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY: ' ' };
    const off: Env = { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY: '0' };

    prepareOnlyToolsProcess(unset);
    prepareOnlyToolsProcess(blank);
    prepareOnlyToolsProcess(off);

    expect(unset.OMC_MEMORY).toBe('1');
    expect(blank.OMC_MEMORY).toBe('1');
    expect(off.OMC_MEMORY).toBe('0');
  });

  it('changes neither the environment nor the working directory without OMC_ONLY_TOOLS', () => {
    const env: Env = { OMC_MEMORY_PROJECT: project };

    prepareOnlyToolsProcess(env);

    expect(env).toEqual({ OMC_MEMORY_PROJECT: project });
    expect(process.cwd()).toBe(startCwd);
  });

  it('does not change the working directory for the project that OMC_MEMORY_PROJECT names', () => {
    process.chdir(work);

    prepareOnlyToolsProcess({ OMC_ONLY_TOOLS: 'memory', OMC_MEMORY_PROJECT: project });

    expect(process.cwd()).toBe(work);
  });

  it('keeps the working directory when OMC_MEMORY_PROJECT names no project, so the tools refuse', () => {
    process.chdir(work);

    prepareOnlyToolsProcess({ OMC_ONLY_TOOLS: 'memory', OMC_MEMORY_PROJECT: join(base, 'missing') });

    expect(process.cwd()).toBe(work);
  });

  it('hardens the Windows executable search for a named group, with or without a project', () => {
    harden.mockClear();

    prepareOnlyToolsProcess({ OMC_ONLY_TOOLS: 'memory' });

    expect(harden).toHaveBeenCalledTimes(1);
  });

  it('does not harden the Windows executable search without OMC_ONLY_TOOLS', () => {
    harden.mockClear();

    prepareOnlyToolsProcess({ OMC_MEMORY_PROJECT: project });

    expect(harden).not.toHaveBeenCalled();
  });
});
