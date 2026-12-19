/**
 * ListTools reads a tool's description on each request when the tool has `describe`. The ssh_exec tool uses it to
 * list the hosts of the registry as they are at the time of the request.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildListToolsResponse, type ToolDef } from '../tool-registry.js';

describe('ListTools reads describe() on each request', () => {
  it('shows the description that describe() returns at the time of the request', () => {
    let current = 'first';
    const tool = {
      name: 'probe_tool',
      description: 'fixed part',
      describe: () => current,
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('first');
    current = 'second';
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('second');
  });

  it('falls back to the static description for a tool without describe', () => {
    const tool = {
      name: 'static_tool',
      description: 'static part',
      schema: z.object({}),
      handler: async () => ({ content: [{ type: 'text' as const, text: '' }] }),
    } as ToolDef;
    expect(buildListToolsResponse('', [tool]).tools[0].description).toBe('static part');
  });
});
