/**
 * custom_tools_reload: loads the custom tools again from their directories and tells the host the tool list changed.
 * It runs the module files again (they are code in this server process) and the command files, so it is marked
 * destructive: a host that auto-approves non-destructive tools must not run a file the agent wrote after start-up.
 */

import type { ToolDef } from '../../mcp/tool-registry.js';
import { notifyCustomToolsChanged, reloadCustomTools } from './state.js';
import { errorResult } from './shared.js';

export const customToolsReloadTool: ToolDef = {
  name: 'custom_tools_reload',
  description:
    'Loads the custom tools again from their directories. Module files run as code in this server, and command files run their command. Added, changed and removed tools take effect at once, and the host is told that the tool list changed.',
  schema: {},
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  handler: async () => {
    try {
      const names = await reloadCustomTools();
      notifyCustomToolsChanged();
      const text = names.length > 0 ? `Loaded ${names.length} custom tool(s): ${names.join(', ')}` : 'Loaded 0 custom tools';
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return errorResult(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
