/**
 * The task_list MCP tool: its schema, its replies, and the opt-in registration
 * (OMC_TASK_LIST=1) together with OMC_DISABLE_TOOLS.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskListTool } from '../tools/task-list-tools.js';

const SAVED = process.env.OMC_TASK_LIST;

async function loadRegistry(taskList: string | undefined) {
  if (taskList === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = taskList;
  vi.resetModules();
  return import('../mcp/tool-registry.js');
}

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = SAVED;
  vi.resetModules();
});

type Reply = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

const call = (args: Record<string, unknown>) => taskListTool.handler(args) as Promise<Reply>;

describe('task_list registration', () => {
  it('is not registered without OMC_TASK_LIST=1', async () => {
    const registry = await loadRegistry(undefined);
    expect(registry.allTools.some((t) => t.name === 'task_list')).toBe(false);
    expect(registry.buildListToolsResponse().tools.some((t) => t.name === 'task_list')).toBe(false);
  });

  it('is not registered for any value other than 1', async () => {
    const registry = await loadRegistry('true');
    expect(registry.allTools.some((t) => t.name === 'task_list')).toBe(false);
  });

  it('is registered with OMC_TASK_LIST=1, with its schema and category', async () => {
    const registry = await loadRegistry('1');
    const entry = registry.allTools.find((t) => t.name === 'task_list');
    expect(entry).toBeDefined();
    expect(entry?.category).toBe('task-list');
    const listed = registry.buildListToolsResponse().tools.find((t) => t.name === 'task_list');
    expect(listed).toBeDefined();
    const props = listed!.inputSchema.properties as Record<string, any>;
    expect(props.items.type).toBe('array');
    expect(props.items.items.properties.status.enum).toEqual(['pending', 'in_progress', 'completed', 'abandoned']);
    expect(props.items.items.properties.note).toBeDefined();
    expect(props.items.items.required).toEqual(['content', 'status']);
    expect(props.advance.type).toBe('boolean');
    expect(props.done.items.type).toEqual(['integer', 'string']);
    expect(props.start.type).toEqual(['integer', 'string']);
    expect(listed!.inputSchema.required).toEqual([]);
  });

  it('OMC_DISABLE_TOOLS=task-list hides it like the other groups', async () => {
    const registry = await loadRegistry('1');
    expect(registry.getEnabledTools('task-list').some((t) => t.name === 'task_list')).toBe(false);
    expect(registry.getEnabledTools('lsp').some((t) => t.name === 'task_list')).toBe(true);
  });
});

// The gate of a task is in the schema and checked only with OMC_GRAPH_WAITS=1, which the server reads when it starts.
describe('task_list gate field follows the switch of gate nodes', () => {
  const SAVED_WAITS = process.env.OMC_GRAPH_WAITS;
  const gated = [{ content: 'Wait', status: 'pending', gate: { type: 'timer', until: '2026-12-18T10:00:00.000Z' } }];
  async function loadTool(waits: string | undefined) {
    if (waits === undefined) delete process.env.OMC_GRAPH_WAITS;
    else process.env.OMC_GRAPH_WAITS = waits;
    vi.resetModules();
    const tool = (await import('../tools/task-list-tools.js')).taskListTool;
    return { ...tool, handler: (args: Record<string, unknown>) => tool.handler(args) as Promise<Reply> };
  }
  afterEach(() => {
    if (SAVED_WAITS === undefined) delete process.env.OMC_GRAPH_WAITS;
    else process.env.OMC_GRAPH_WAITS = SAVED_WAITS;
  });

  it('is not in the schema and does not refuse a list that carries one without the switch', async () => {
    const tool = await loadTool(undefined);
    expect(tool.schema.items.parse(gated)?.[0]).not.toHaveProperty('gate');
    expect((await tool.handler({ items: gated })).isError).not.toBe(true);
  });

  it('is in the schema, and a gate that is not valid is refused with the gate named in the error', async () => {
    const tool = await loadTool('1');
    expect(tool.schema.items.parse(gated)?.[0]).toHaveProperty('gate');
    const bad = await tool.handler({ items: [{ content: 'Run', status: 'pending', gate: { type: 'gh_run', id: 'abc' } }] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('gate');
    expect((await tool.handler({ items: gated })).isError).not.toBe(true);
  });
});

// The in-process server (createOmcSession, omcToolsServer, getOmcToolNames) has its own tool aggregate next to the standalone registry.
describe('task_list in the in-process MCP server', () => {
  const SAVED_DISABLE = process.env.OMC_DISABLE_TOOLS;
  afterEach(() => {
    if (SAVED_DISABLE === undefined) delete process.env.OMC_DISABLE_TOOLS;
    else process.env.OMC_DISABLE_TOOLS = SAVED_DISABLE;
  });
  async function loadServer(taskList: string | undefined) {
    if (taskList === undefined) delete process.env.OMC_TASK_LIST;
    else process.env.OMC_TASK_LIST = taskList;
    vi.resetModules();
    return import('../mcp/omc-tools-server.js');
  }

  it('has no task_list tool without OMC_TASK_LIST=1, or for any other value', async () => {
    for (const value of [undefined, 'true', '0', '']) {
      const server = await loadServer(value);
      expect(server.omcToolNames, String(value)).not.toContain('mcp__t__task_list');
      expect(server.getOmcToolNames(), String(value)).not.toContain('mcp__t__task_list');
      expect(server._getAllToolNamesForTests(), String(value)).not.toContain('mcp__t__task_list');
    }
  }, 30_000);

  it('registers task_list with OMC_TASK_LIST=1 in the tool names and in the names createOmcSession allows', async () => {
    const server = await loadServer('1');
    expect(server.omcToolNames).toContain('mcp__t__task_list');
    expect(server.getOmcToolNames()).toContain('mcp__t__task_list');
    const { createOmcSession } = await import('../index.js');
    const session = createOmcSession({ skipConfigLoad: true, skipContextInjection: true });
    expect(session.queryOptions.options.allowedTools).toContain('mcp__t__task_list');
    expect((session.queryOptions.options.mcpServers as Record<string, unknown>).t).toBe(server.omcToolsServer);
  }, 30_000);

  it('takes the same tool and category as the standalone registry, and the category switch and OMC_DISABLE_TOOLS hide it', async () => {
    const server = await loadServer('1');
    const registry = await import('../mcp/tool-registry.js');
    expect(registry.allTools.find((t) => t.name === 'task_list')?.category).toBe('task-list');
    expect(server.getOmcToolNames({ includeTaskList: false })).not.toContain('mcp__t__task_list');
    expect(server.getOmcToolNames({ includeLsp: false })).toContain('mcp__t__task_list');
    // the full list stays unfiltered; the names the server exposes drop the group named in OMC_DISABLE_TOOLS
    process.env.OMC_DISABLE_TOOLS = 'task-list';
    const hidden = await loadServer('1');
    expect(hidden.omcToolNames).not.toContain('mcp__t__task_list');
    expect(hidden.getOmcToolNames()).not.toContain('mcp__t__task_list');
    expect(hidden._getAllToolNamesForTests()).toContain('mcp__t__task_list');
  }, 30_000);

  it('leaves the other tools as they were: the same names with and without the switch, task_list apart', async () => {
    const without = (await loadServer(undefined)).omcToolNames;
    const withIt = (await loadServer('1')).omcToolNames;
    expect(withIt.filter((n) => n !== 'mcp__t__task_list')).toEqual(without);
  }, 30_000);
});

// The exported aggregate allCustomTools (src/tools/index.ts, re-exported by the package) is what `omc capabilities` builds its tool
// surface from; it has its own opt-in switch next to the two MCP registries.
describe('task_list in the public tool aggregate (allCustomTools) and the capability surface', () => {
  async function loadAggregate(taskList: string | undefined) {
    if (taskList === undefined) delete process.env.OMC_TASK_LIST;
    else process.env.OMC_TASK_LIST = taskList;
    vi.resetModules();
    return import('../tools/index.js');
  }

  it('has no task_list tool without OMC_TASK_LIST=1, or for any other value', async () => {
    for (const value of [undefined, 'true', '0', '']) {
      const index = await loadAggregate(value);
      expect(index.allCustomTools.map((t) => t.name), String(value)).not.toContain('task_list');
      expect(index.getToolsByCategory('all').map((t) => t.name), String(value)).not.toContain('task_list');
    }
  }, 30_000);

  it('lists task_list with OMC_TASK_LIST=1, after the tools it lists without the switch, and in the "all" category only', async () => {
    const without = (await loadAggregate(undefined)).allCustomTools.map((t) => t.name);
    const index = await loadAggregate('1');
    const names = index.allCustomTools.map((t) => t.name);
    expect(names).toContain('task_list');
    expect(names.filter((n) => n !== 'task_list')).toEqual(without);
    expect(names[names.length - 1]).toBe('task_list');
    expect(index.getToolsByCategory('all').map((t) => t.name)).toContain('task_list');
    expect(index.getToolsByCategory('lsp').map((t) => t.name)).not.toContain('task_list');
    expect(index.getToolsByCategory('ast').map((t) => t.name)).not.toContain('task_list');
    // the entry is the tool itself, so its handler is the one the registries serve
    const { taskListTool: tool } = await import('../tools/task-list-tools.js');
    expect(index.allCustomTools.find((t) => t.name === 'task_list')?.handler).toBe(tool.handler);
  }, 30_000);

  it('is part of the package export that consumers import', async () => {
    delete process.env.OMC_TASK_LIST;
    vi.resetModules();
    expect((await import('../index.js')).allCustomTools.map((t) => t.name)).not.toContain('task_list');
    process.env.OMC_TASK_LIST = '1';
    vi.resetModules();
    expect((await import('../index.js')).allCustomTools.map((t) => t.name)).toContain('task_list');
  }, 30_000);

  it('shows up in the capability surface with its schema with OMC_TASK_LIST=1 and is absent without it', async () => {
    delete process.env.OMC_TASK_LIST;
    vi.resetModules();
    const off = (await import('../cli/commands/capabilities.js')).collectCapabilitySurface();
    expect(off.tools.map((t) => t.name)).not.toContain('task_list');

    process.env.OMC_TASK_LIST = '1';
    vi.resetModules();
    const capabilities = await import('../cli/commands/capabilities.js');
    const on = capabilities.collectCapabilitySurface();
    expect(on.tools.map((t) => t.name).filter((n) => n !== 'task_list')).toEqual(off.tools.map((t) => t.name));
    const entry = on.tools.find((t) => t.name === 'task_list');
    expect(entry).toBeDefined();
    const props = entry!.inputSchema.properties as Record<string, any>;
    expect(props.items.type).toBe('array');
    expect(props.items.items.properties.status.enum).toEqual(['pending', 'in_progress', 'completed', 'abandoned']);
    expect(props.items.items.required).toEqual(['content', 'status']);
    expect(props.done.items.type).toEqual(['integer', 'string']);
    expect(props.start.type).toEqual(['integer', 'string']);
    expect(props.advance.type).toBe('boolean');
    expect(entry!.inputSchema.required).toEqual([]);
    // the deterministic fixtures that name a tool find it, and its arguments are checked against its schema
    const results = capabilities.runDeterministicCapabilityFixtures(
      [
        { id: 'task-list-selection', kind: 'tool_selection', description: 'the opt-in tool is selectable', expectedOutcome: 'pass', toolName: 'task_list', expectedToolName: 'task_list' },
        { id: 'task-list-args', kind: 'arg_validity', description: 'valid args', expectedOutcome: 'pass', toolName: 'task_list', args: { done: [1] } },
        { id: 'task-list-bad-args', kind: 'arg_validity', description: 'invalid args', expectedOutcome: 'fail', toolName: 'task_list', args: { done: [0] } },
      ],
      on,
    );
    expect(results.map((r) => [r.id, r.ok])).toEqual([['task-list-selection', true], ['task-list-args', true], ['task-list-bad-args', true]]);
  }, 30_000);
});

describe('task_list replies', () => {
  it('accepts a whole list and names the task in progress', async () => {
    const r = await call({ items: [{ content: 'Read', status: 'completed' }, { content: 'Write hook', status: 'in_progress', note: 'why' }] });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toBe('List accepted: 2 task(s), in progress: Write hook.');
  });

  it('names the first task in progress, or the task that starts when none is in progress', async () => {
    let r = await call({ items: [{ content: 'Alpha', status: 'pending' }, { content: 'Beta', status: 'pending' }] });
    expect(r.content[0].text).toBe('List accepted: 2 task(s), in progress: Alpha.');
    r = await call({ items: [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'in_progress' }] });
    expect(r.content[0].text).toBe('List accepted: 2 task(s), in progress: Alpha.');
    r = await call({ items: [{ content: 'Alpha', status: 'completed' }] });
    expect(r.content[0].text).toBe('List accepted: 1 task(s), in progress: none.');
  });

  it('accepts items sent as JSON text, and advance, done and start', async () => {
    const r = await call({ items: JSON.stringify([{ content: 'A', status: 'pending' }]) });
    expect(r.isError).toBeUndefined();
    for (const args of [{ advance: true }, { done: [1] }, { start: 2 }]) {
      const v = await call(args);
      expect(v.isError).toBeUndefined();
      expect(v.content[0].text).toBe('Change accepted.');
    }
  });

  it('accepts drop of a task number from 1 to 50, and an item with the abandoned status', async () => {
    for (const args of [{ drop: [1] }, { drop: [1, 50] }, { items: [{ content: 'A', status: 'abandoned' }] }]) {
      const v = await call(args);
      expect(v.isError, JSON.stringify(args)).toBeUndefined();
    }
    expect((await call({ drop: [1] })).content[0].text).toBe('Change accepted.');
  });

  it('answers invalid calls with isError', async () => {
    const bad: Record<string, unknown>[] = [
      {},
      { items: [] },
      { items: [{ content: 'A', status: 'done' }] },
      { items: [{ content: ' ', status: 'pending' }] },
      { done: [0] },
      { done: [51] },
      { drop: [0] },
      { drop: [51] },
      { drop: Array.from({ length: 51 }, () => 1) },
      { done: Array.from({ length: 51 }, () => 1) },
      { done: Array.from({ length: 200_000 }, () => 1) },
      { start: 51 },
      { advance: 'yes' },
      { advance: false },
    ];
    for (const args of bad) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('accepts a task named by its text in done, start and drop, and refuses an empty or over-long text', async () => {
    for (const args of [{ done: ['Apply fix'] }, { start: 'Run tests' }, { drop: ['Run tests'] }, { done: ['x'.repeat(2000)] }, { done: ['1.5'] }]) {
      expect((await call(args)).isError, JSON.stringify(args).slice(0, 40)).toBeUndefined();
    }
    for (const args of [{ done: [''] }, { done: [' '] }, { done: ['x'.repeat(2001)] }, { start: '' }, { drop: ['x'.repeat(2001)] }]) {
      expect((await call(args)).isError, JSON.stringify(args).slice(0, 40)).toBe(true);
    }
    // digits are a number or nothing: a number out of 1 to 50, or a digit text longer than 16 characters, is refused as text too
    for (const args of [{ done: ['99'] }, { done: ['0'] }, { drop: ['1'.repeat(17)] }]) {
      expect((await call(args)).isError, JSON.stringify(args).slice(0, 40)).toBe(true);
    }
  });

  it('refuses a task number sent as text of more than 16 characters before it is trimmed or matched, whatever its value', async () => {
    // a long run of leading zeros is a valid task number as a value (7) but not as text: the length is judged first, so nothing walks it
    const padded = `${'0'.repeat(1_000_000)}7`;
    const enormous = '9'.repeat(5_000_000);
    for (const args of [
      { start: padded },
      { start: enormous },
      { done: [padded] },
      { done: [1, enormous] },
      { done: JSON.stringify(['0'.repeat(100) + '7']) },
      { start: '0'.repeat(16) + '7' },
    ]) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args).slice(0, 40)).toBe(true);
    }
    // numbers as short text are still read: the longest accepted is 16 characters, padding included
    for (const args of [{ start: '7' }, { start: ' 7 ' }, { start: '0'.repeat(15) + '7' }, { done: ['1', ' 50'] }]) {
      const r = await call(args);
      expect(r.isError, JSON.stringify(args)).toBeUndefined();
    }
  });

  it('takes a phase of at most 80 characters and refuses an empty, longer or non-text one, naming the phase', async () => {
    expect((await call({ items: [{ content: 'A', status: 'pending', phase: 'Auth' }] })).isError).toBeUndefined();
    expect((await call({ items: [{ content: 'A', status: 'pending', phase: 'p'.repeat(80) }] })).isError).toBeUndefined();
    for (const phase of ['p'.repeat(81), 'p'.repeat(200), '', ' ', 5, null, {}]) {
      const r = await call({ items: [{ content: 'A', status: 'pending', phase }] });
      expect(r.isError, JSON.stringify(phase).slice(0, 40)).toBe(true);
      expect(r.content[0].text).toContain('phase');
    }
  });

  it('rejects a note that is present but not a string, as the schema declares it, before it acknowledges the call', async () => {
    // the standalone server hands the raw arguments to the handler, so the handler holds every item to the schema
    for (const note of [5, true, null, {}, { text: 'x' }, [], ['a']]) {
      const r = await call({ items: [{ content: 'A', status: 'in_progress', note }] });
      expect(r.isError, JSON.stringify(note)).toBe(true);
      expect(r.content[0].text).toContain('note');
    }
    // one bad item among good ones, and the same list sent as JSON text
    expect((await call({ items: [{ content: 'A', status: 'pending' }, { content: 'B', status: 'pending', note: 5 }] })).isError).toBe(true);
    expect((await call({ items: JSON.stringify([{ content: 'A', status: 'pending', note: {} }]) })).isError).toBe(true);
    for (const note of [undefined, '', ' ', 'why']) {
      const r = await call({ items: [{ content: 'A', status: 'in_progress', note }] });
      expect(r.isError, JSON.stringify(note)).toBeUndefined();
    }
  });
});
