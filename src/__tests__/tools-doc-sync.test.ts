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

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = readFileSync(join(PROJECT_ROOT, 'docs/TOOLS.md'), 'utf-8');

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

describe('docs/TOOLS.md', () => {
  it('has a tool heading for every registered tool and no other, with OMC_TASK_LIST=1', async () => {
    const registry = await loadRegistry('1');
    const documented = [...doc.matchAll(/^#### `([a-z_0-9]+)`$/gm)].map((m) => m[1]).sort();
    const registered = registry.allTools.map((t) => t.name).sort();
    expect(documented).toEqual(registered);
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
