import { describe, expect, it } from 'vitest';
import { allCustomTools, toSdkToolFormat } from '../index.js';
import { buildListToolsResponse } from '../../mcp/tool-registry.js';

describe('Zod to JSON Schema: SDK format and ListTools payload share one converter', () => {
  const { tools } = buildListToolsResponse('');

  it.each(allCustomTools.map((tool) => [tool.name, tool] as const))(
    '%s inputSchema matches its ListTools entry',
    (name, tool) => {
      const entry = tools.find((t) => t.name === name);
      expect(entry, `${name} missing from ListTools`).toBeDefined();
      expect(toSdkToolFormat(tool).inputSchema).toEqual(entry?.inputSchema);
    },
  );
});
