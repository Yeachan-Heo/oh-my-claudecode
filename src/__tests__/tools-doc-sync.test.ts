/**
 * docs/TOOLS.md against the standalone MCP registry: the tool headings are the
 * registered tools, the task-list sentence matches the registry, and every
 * OMC_DISABLE_TOOLS group is listed in the disabling table.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { DISABLE_TOOLS_GROUP_MAP } from '../mcp/disable-tools.js';
import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = readFileSync(join(PROJECT_ROOT, 'docs/TOOLS.md'), 'utf-8');

const SAVED = process.env.OMC_TASK_LIST;
const SAVED_ENABLE = process.env.OMC_ENABLE_TOOLS;

async function loadRegistry(taskList: string | undefined, enableTools?: string) {
  if (taskList === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = taskList;
  if (enableTools === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = enableTools;
  vi.resetModules();
  return import('../mcp/tool-registry.js');
}

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = SAVED;
  if (SAVED_ENABLE === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = SAVED_ENABLE;
  vi.resetModules();
});

describe('docs/TOOLS.md', () => {
  it('has a tool heading for every registered tool and no other, with OMC_TASK_LIST=1 and every opt-in group enabled', async () => {
    // The switch-gated tools with headings here (output index, recall, wiki graph) are registered only with their switches.
    const switches = { OMC_OUTPUT_INDEX: '1', OMC_RECALL_SEARCH: '1', OMC_WIKI_GRAPH: '1' };
    Object.assign(process.env, switches);
    try {
      const registry = await loadRegistry('1', OPT_IN_GROUPS.join(','));
      const documented = [...doc.matchAll(/^#### `([a-z_0-9]+)`$/gm)].map((m) => m[1]).sort();
      const registered = registry.allTools.map((t) => t.name).sort();
      expect(documented).toEqual(registered);
    } finally {
      for (const name of Object.keys(switches)) delete process.env[name];
    }
  });

  it('states that OMC_TASK_LIST=1 adds exactly the task-list tool to the default set', async () => {
    const byDefault = (await loadRegistry(undefined)).allTools.map((t) => t.name);
    const withTaskList = (await loadRegistry('1')).allTools.map((t) => t.name);
    expect(doc).toContain('exposes its tools by default, with one more when `OMC_TASK_LIST=1` is set');
    expect(withTaskList.filter((name) => !byDefault.includes(name))).toEqual(['task_list']);
  });

  it('lists every OMC_DISABLE_TOOLS group in the disabling table', () => {
    const rows = doc.split('\n').filter((line) => line.startsWith('| `'));
    for (const group of Object.keys(DISABLE_TOOLS_GROUP_MAP)) {
      const listed = rows.some((row) => row.split('|')[1].includes(`\`${group}\``));
      expect(listed, `group ${group}`).toBe(true);
    }
  });
});
