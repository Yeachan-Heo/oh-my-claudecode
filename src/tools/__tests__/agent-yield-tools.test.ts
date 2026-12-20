/**
 * The agent_yield tool: the shape of each call (a terminal result, a section, a workpool item, the result type) and its
 * registration in the standalone registry only with OMC_AGENT_YIELD=1.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentYieldTool } from '../agent-yield-tools.js';

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const call = (args: Record<string, unknown>) => agentYieldTool.handler(args) as Promise<ToolReply>;

describe('agent_yield shape', () => {
  it('accepts a terminal result and a terminal failure', async () => {
    const result = await call({ data: { a: 1 } });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe('Accepted: the terminal result.');

    const failure = await call({ error: 'no file' });
    expect(failure.isError).toBeUndefined();
    expect(failure.content[0].text).toBe('Accepted: the terminal failure.');
  });

  it('refuses data and error together, and a call with neither', async () => {
    const both = await call({ data: { a: 1 }, error: 'x' });
    expect(both.isError).toBe(true);
    expect(both.content[0].text).toContain('cannot contain both data and error');

    const neither = await call({});
    expect(neither.isError).toBe(true);
    expect(neither.content[0].text).toContain('needs data or error');
  });

  it('accepts a section with data and names it in the reply', async () => {
    const reply = await call({ type: ['summary'], data: { summary: 's' } });
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0].text).toBe('Accepted: section summary.');
  });

  it('finalizes the sections with a data-less result type, and refuses it with data', async () => {
    const finalized = await call({ type: 'result' });
    expect(finalized.isError).toBeUndefined();
    expect(finalized.content[0].text).toBe('Accepted: the sections are finalized.');

    const withData = await call({ type: 'result', data: 1 });
    expect(withData.isError).toBe(true);
  });

  it('refuses a section without data, with an error, or with an empty or non-string name list', async () => {
    expect((await call({ type: 'summary' })).isError).toBe(true);
    expect((await call({ type: 'summary', error: 'x' })).isError).toBe(true);
    expect((await call({ type: [], data: 1 })).isError).toBe(true);
    expect((await call({ type: [1], data: 1 })).isError).toBe(true);
  });

  it('accepts one workpool item by its 1-based key, and refuses a key below 1, a type, or a missing outcome', async () => {
    const item = await call({ key: 1, data: 'x' });
    expect(item.isError).toBeUndefined();
    expect(item.content[0].text).toBe('Accepted: workpool item 1.');

    const failed = await call({ key: 2, error: 'blocked' });
    expect(failed.content[0].text).toBe('Accepted: workpool item 2 as a failure.');

    expect((await call({ key: 0, data: 1 })).isError).toBe(true);
    expect((await call({ key: 1, type: 'x', data: 1 })).isError).toBe(true);
    expect((await call({ key: 1 })).isError).toBe(true);
  });
});

describe('agent_yield registration (OMC_AGENT_YIELD=1)', () => {
  const SAVED = process.env.OMC_AGENT_YIELD;

  afterEach(() => {
    if (SAVED === undefined) delete process.env.OMC_AGENT_YIELD;
    else process.env.OMC_AGENT_YIELD = SAVED;
    vi.resetModules();
  });

  async function loadRegistry(value: string | undefined) {
    if (value === undefined) delete process.env.OMC_AGENT_YIELD;
    else process.env.OMC_AGENT_YIELD = value;
    vi.resetModules();
    return import('../../mcp/tool-registry.js');
  }

  it('is registered in the agent category with the switch on, with its four inputs', async () => {
    const registry = await loadRegistry('1');
    const tool = registry.allTools.find((t) => t.name === 'agent_yield');
    expect(tool?.category).toBe('agent');
    const listed = registry.buildListToolsResponse().tools.find((t) => t.name === 'agent_yield');
    expect(listed).toBeDefined();
    expect(Object.keys(listed!.inputSchema.properties as Record<string, unknown>).sort()).toEqual(['data', 'error', 'key', 'type']);
  });

  it('is absent with the switch off', async () => {
    const registry = await loadRegistry(undefined);
    expect(registry.allTools.some((t) => t.name === 'agent_yield')).toBe(false);
    const other = await loadRegistry('0');
    expect(other.allTools.some((t) => t.name === 'agent_yield')).toBe(false);
  });

  it('OMC_DISABLE_TOOLS=agent hides it from the standalone list and leaves the other tools', async () => {
    const registry = await loadRegistry('1');
    expect(registry.getEnabledTools('agent').some((t) => t.name === 'agent_yield')).toBe(false);
    expect(registry.getEnabledTools('task-list').some((t) => t.name === 'agent_yield')).toBe(true);
  });
});
