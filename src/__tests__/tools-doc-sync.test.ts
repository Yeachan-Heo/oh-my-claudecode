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
import { SWITCH_VARIABLES } from '../../scripts/lib/memory-switch.cjs';
import { REQUEST_ID_PATTERN } from '../hooks/wiki/lifecycle.js';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = readFileSync(join(PROJECT_ROOT, 'docs/TOOLS.md'), 'utf-8');

const SAVED = process.env.OMC_TASK_LIST;
const SAVED_ENABLE = process.env.OMC_ENABLE_TOOLS;
const SAVED_WIKI_GRAPH = process.env.OMC_WIKI_GRAPH;
const SAVED_MEETINGS = process.env.OMC_MEETINGS;
const SAVED_OUTPUT_INDEX = process.env.OMC_OUTPUT_INDEX;
const SAVED_SEMANTIC = process.env.OMC_SEMANTIC_INDEX;
const SAVED_WISHLIST = process.env.OMC_WISHLIST;
const SAVED_MEMORY = process.env.OMC_MEMORY;
const SAVED_WIKI_HISTORY = process.env.OMC_WIKI_HISTORY;

// OMC_MEETINGS=1 is the switch of the meetings group: documented tools are the registered ones with it on.
async function loadRegistry(taskList: string | undefined, enableTools?: string, wikiGraph?: string, meetings: string | null = '1', wishlist?: string, outputIndex?: string, memory?: string) {
  if (taskList === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = taskList;
  if (enableTools === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = enableTools;
  if (wikiGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
  else process.env.OMC_WIKI_GRAPH = wikiGraph;
  if (meetings === null) delete process.env.OMC_MEETINGS;
  else process.env.OMC_MEETINGS = meetings;
  if (wishlist === undefined) delete process.env.OMC_WISHLIST;
  else process.env.OMC_WISHLIST = wishlist;
  if (outputIndex === undefined) delete process.env.OMC_OUTPUT_INDEX;
  else process.env.OMC_OUTPUT_INDEX = outputIndex;
  if (memory === undefined) delete process.env.OMC_MEMORY;
  else process.env.OMC_MEMORY = memory;
  vi.resetModules();
  return import('../mcp/tool-registry.js');
}

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = SAVED;
  if (SAVED_ENABLE === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = SAVED_ENABLE;
  if (SAVED_WIKI_GRAPH === undefined) delete process.env.OMC_WIKI_GRAPH;
  else process.env.OMC_WIKI_GRAPH = SAVED_WIKI_GRAPH;
  if (SAVED_MEETINGS === undefined) delete process.env.OMC_MEETINGS;
  else process.env.OMC_MEETINGS = SAVED_MEETINGS;
  if (SAVED_OUTPUT_INDEX === undefined) delete process.env.OMC_OUTPUT_INDEX;
  else process.env.OMC_OUTPUT_INDEX = SAVED_OUTPUT_INDEX;
  if (SAVED_SEMANTIC === undefined) delete process.env.OMC_SEMANTIC_INDEX;
  else process.env.OMC_SEMANTIC_INDEX = SAVED_SEMANTIC;
  if (SAVED_WISHLIST === undefined) delete process.env.OMC_WISHLIST;
  else process.env.OMC_WISHLIST = SAVED_WISHLIST;
  if (SAVED_MEMORY === undefined) delete process.env.OMC_MEMORY;
  else process.env.OMC_MEMORY = SAVED_MEMORY;
  if (SAVED_WIKI_HISTORY === undefined) delete process.env.OMC_WIKI_HISTORY;
  else process.env.OMC_WIKI_HISTORY = SAVED_WIKI_HISTORY;
  vi.resetModules();
});

/** A section of TOOLS.md: its heading, then the text up to the next heading of the same or a higher level. */
function sectionOf(heading: string): string {
  const start = doc.indexOf(heading);
  expect(start, heading).toBeGreaterThan(-1);
  const level = heading.match(/^#+/)?.[0].length ?? 1;
  const next = doc.slice(start + heading.length).search(new RegExp(`\\n#{1,${level}} `));
  return next === -1 ? doc.slice(start) : doc.slice(start, start + heading.length + next);
}

describe('docs/TOOLS.md', () => {
  it('has a tool heading for every registered tool and no other, with OMC_TASK_LIST=1, OMC_OUTPUT_INDEX=1, OMC_RECALL_SEARCH=1, OMC_SEMANTIC_INDEX=1, OMC_WISHLIST=1, OMC_MEMORY=1, every opt-in group and graph mode enabled', async () => {
    // The recall and semantic tools are registered only with their switches; the other switch-gated tools take their switches as arguments.
    // OMC_VOICE_CALL=1 is the switch of the voice group, like OMC_MEETINGS=1 for meetings. OMC_MEMORY=1 registers memory_save and memory_entry.
    process.env.OMC_RECALL_SEARCH = '1';
    process.env.OMC_SEMANTIC_INDEX = '1';
    process.env.OMC_VOICE_CALL = '1';
    try {
      const registry = await loadRegistry('1', OPT_IN_GROUPS.join(','), '1', '1', '1', '1', '1');
      const documented = [...doc.matchAll(/^#### `([a-z_0-9]+)`$/gm)].map((m) => m[1]).sort();
      const registered = registry.allTools.map((t) => t.name).sort();
      expect(documented).toEqual(registered);
    } finally {
      delete process.env.OMC_RECALL_SEARCH;
      delete process.env.OMC_SEMANTIC_INDEX;
      delete process.env.OMC_VOICE_CALL;
    }
  });

  it('states that OMC_TASK_LIST=1 adds exactly the task-list tool to the default set', async () => {
    const byDefault = (await loadRegistry(undefined)).allTools.map((t) => t.name);
    const withTaskList = (await loadRegistry('1')).allTools.map((t) => t.name);
    expect(doc).toContain('exposes its tools by default, with one more when `OMC_TASK_LIST=1` is set');
    expect(withTaskList.filter((name) => !byDefault.includes(name))).toEqual(['task_list']);
  });

  it('lists every opt-in group in the enabling table', () => {
    const start = doc.indexOf('## Enabling Tool Groups');
    const end = doc.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const rows = doc.slice(start, end).split('\n').filter((line) => /^\| `[a-z0-9-]+` \|/.test(line));
    for (const group of OPT_IN_GROUPS) {
      const listed = rows.some((row) => row.split('|')[1].trim() === `\`${group}\``);
      expect(listed, `group ${group}`).toBe(true);
    }
  });

  it('gives every row of the memory index table the same cells as its header', () => {
    const start = doc.indexOf('### Memory index');
    const end = doc.indexOf('## Task List', start);
    expect(start).toBeGreaterThan(-1);
    const rows = doc.slice(start, end).split('\n').filter((line) => line.startsWith('|'));
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows) expect(row.split('|'), row).toHaveLength(4);
  });

  it('registers the meetings tool only with OMC_MEETINGS=1, as TOOLS.md says', async () => {
    const on = await loadRegistry('1', 'meetings', undefined, '1');
    expect(on.allTools.map((t) => t.name)).toContain('meetings');
    const off = await loadRegistry('1', 'meetings', undefined, null);
    expect(off.allTools.map((t) => t.name)).not.toContain('meetings');
  });

  it('registers memory_save and memory_entry only with OMC_MEMORY=1, as TOOLS.md says', async () => {
    const start = doc.indexOf('## Memory Save and Entry');
    const end = doc.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(doc.slice(start, end)).toContain('Registered only when `OMC_MEMORY=1` is set when the MCP server starts');
    const on = await loadRegistry('1', undefined, undefined, null, undefined, undefined, '1');
    const onNames = on.allTools.map((t) => t.name);
    expect(onNames).toContain('memory_save');
    expect(onNames).toContain('memory_entry');
    const off = await loadRegistry('1', undefined, undefined, null, undefined, undefined, undefined);
    const offNames = off.allTools.map((t) => t.name);
    expect(offNames).not.toContain('memory_save');
    expect(offNames).not.toContain('memory_entry');
  });

  it('registers wiki_history and wiki_lifecycle with OMC_WIKI_HISTORY=1, or with OMC_MEMORY=1 when OMC_WIKI_HISTORY is unset, as TOOLS.md says', async () => {
    const rule = 'Registered with `OMC_WIKI_HISTORY=1`, or with `OMC_MEMORY=1` when `OMC_WIKI_HISTORY` is not set.';
    expect(sectionOf('#### `wiki_history`')).toContain(rule);
    expect(sectionOf('#### `wiki_lifecycle`')).toContain(rule);
    expect(sectionOf('## Wiki')).toContain('`OMC_MEMORY=1`');
    expect(sectionOf('## Memory Save and Entry')).toContain('`OMC_MEMORY=1`');

    const cases: Array<[string | undefined, string | undefined, boolean]> = [
      ['1', undefined, true],
      [undefined, '1', true],
      ['0', '1', false],
      [undefined, undefined, false],
    ];
    for (const [history, memory, registered] of cases) {
      if (history === undefined) delete process.env.OMC_WIKI_HISTORY;
      else process.env.OMC_WIKI_HISTORY = history;
      const names = (await loadRegistry(undefined, undefined, undefined, null, undefined, undefined, memory)).allTools.map((t) => t.name);
      for (const name of ['wiki_history', 'wiki_lifecycle']) {
        expect(names.includes(name), `${name} with OMC_WIKI_HISTORY=${history} and OMC_MEMORY=${memory}`).toBe(registered);
      }
    }
  });

  it('states the requestId form, the title rule and the workingDirectory argument of wiki_lifecycle, and the requestId form of the claims', async () => {
    const section = sectionOf('#### `wiki_lifecycle`');
    expect(section).toContain('`requestId` (unique per request: 1 to 128 letters, digits, dots, dashes or underscores)');
    expect(section).toContain('another request under that `requestId` is refused');
    expect(section).toContain('the `title` must give another file name than the page it replaces');
    expect(section).toContain('`workingDirectory` (optional');
    expect(sectionOf('### Claims (`OMC_WIKI_CLAIMS=1`)')).toContain('(1 to 128 letters, digits, dots, dashes or underscores)');

    process.env.OMC_WIKI_HISTORY = '1';
    const registry = await loadRegistry(undefined, undefined, undefined, null);
    const lifecycle = registry.allTools.find((t) => t.name === 'wiki_lifecycle');
    expect(lifecycle).toBeDefined();
    for (const key of Object.keys(lifecycle?.schema ?? {})) {
      expect(section, key).toContain(`\`${key}\``);
    }

    expect(REQUEST_ID_PATTERN.test('Run.1-a_B')).toBe(true);
    expect(REQUEST_ID_PATTERN.test('a'.repeat(128))).toBe(true);
    expect(REQUEST_ID_PATTERN.test('a'.repeat(129))).toBe(false);
    expect(REQUEST_ID_PATTERN.test('a b')).toBe(false);
  });

  it('quotes the paths of the ssh argument list in the memory section, as a Windows start needs', () => {
    expect(sectionOf('## Memory Save and Entry')).toContain(
      "\"cd '<project path on the host>' && env OMC_ONLY_TOOLS=memory node '<omc path on the host>/dist/mcp/standalone-server.js'\"",
    );
  });

  it('lists every memory switch variable in the memory switches table', () => {
    const start = doc.indexOf('### Memory switches');
    const end = doc.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const rows = doc.slice(start, end).split('\n').filter((line) => /^\| `[A-Z0-9_]+` \|/.test(line));
    for (const variable of SWITCH_VARIABLES) {
      const listed = rows.some((row) => row.split('|')[1].trim() === `\`${variable}\``);
      expect(listed, `variable ${variable}`).toBe(true);
    }
  });

  it('lists every OMC_DISABLE_TOOLS group in the disabling table', () => {
    const rows = doc.split('\n').filter((line) => line.startsWith('| `'));
    for (const group of Object.keys(DISABLE_TOOLS_GROUP_MAP)) {
      const listed = rows.some((row) => row.split('|')[1].includes(`\`${group}\``));
      expect(listed, `group ${group}`).toBe(true);
    }
  });
});
