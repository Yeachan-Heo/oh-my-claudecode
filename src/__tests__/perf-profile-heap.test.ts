/**
 * Local heap snapshot reading: per-class aggregates, a two-snapshot diff, and
 * retainer chains. Snapshots are built in-test in the V8 layout
 * (snapshot.meta, flat nodes and edges, string table).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/perf-profile.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const NODE_TYPES = ['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic'];
const EDGE_TYPES = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];
const NODE_FIELDS = 7;
const EDGE_FIELDS = 3;

interface FixtureEdge {
  type: 'property' | 'internal' | 'weak';
  name: string;
  to: number;
}

interface FixtureNode {
  name: string;
  type?: 'object' | 'closure' | 'synthetic';
  size?: number;
  edges?: FixtureEdge[];
}

// Node 0 is the synthetic root, as in a real snapshot.
function snapshotJson(nodes: FixtureNode[]): string {
  const strings: string[] = [''];
  const stringIndex = (value: string): number => {
    let index = strings.indexOf(value);
    if (index < 0) {
      strings.push(value);
      index = strings.length - 1;
    }
    return index;
  };
  const nodeRows: number[] = [];
  const edgeRows: number[] = [];
  for (const [index, node] of nodes.entries()) {
    const edges = node.edges ?? [];
    nodeRows.push(
      NODE_TYPES.indexOf(node.type ?? 'object'),
      stringIndex(node.name),
      index + 1,
      node.size ?? 10,
      edges.length,
      0,
      0,
    );
    for (const edge of edges) {
      edgeRows.push(EDGE_TYPES.indexOf(edge.type), stringIndex(edge.name), edge.to * NODE_FIELDS);
    }
  }
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'],
        node_types: [NODE_TYPES, 'string', 'number', 'number', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [EDGE_TYPES, 'string_or_number', 'node'],
      },
      node_count: nodes.length,
      edge_count: edgeRows.length / EDGE_FIELDS,
    },
    nodes: nodeRows,
    edges: edgeRows,
    strings,
  });
}

const ROOT_NODE: FixtureNode = { name: '(GC roots)', type: 'synthetic', size: 0 };

// Before: two Leaky objects. After: seven Leaky objects, one held by Cache.
const before = snapshotJson([ROOT_NODE, { name: 'Leaky' }, { name: 'Leaky' }]);
const after = snapshotJson([
  { ...ROOT_NODE, edges: [{ type: 'internal', name: 'cache', to: 1 }] },
  { name: 'Cache', edges: [{ type: 'property', name: 'entry', to: 2 }] },
  { name: 'Leaky', size: 100 },
  ...Array.from({ length: 6 }, () => ({ name: 'Leaky', size: 100 })),
]);

const root = mkdtempSync(join(tmpdir(), 'omc-perf-heap-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fileCount = 0;
function writeSnapshot(content: string): string {
  mkdirSync(root, { recursive: true });
  const path = join(root, `snapshot-${fileCount++}.heapsnapshot`);
  writeFileSync(path, content);
  return path;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

describe('perf-profile heap: two snapshots', () => {
  it('ranks the class with the largest count increase first', () => {
    const a = writeSnapshot(before);
    const b = writeSnapshot(after);
    const result = runCli(['heap', a, b, '--top', '1', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Leaky', countDelta: 5 });
  });

  it('reports no class growing between two identical snapshots', () => {
    const a = writeSnapshot(after);
    const b = writeSnapshot(after);
    const result = runCli(['heap', a, b, '--top', '50', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout) as { countDelta: number }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.countDelta).toBeLessThanOrEqual(0);
  });
});

describe('perf-profile heap: retainers', () => {
  it('prints a chain from the root through the holding class', () => {
    const b = writeSnapshot(after);
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Cache');
  });

  it('does not follow weak edges when it looks for the retainer chain', () => {
    const weakOnly = snapshotJson([
      { ...ROOT_NODE, edges: [{ type: 'internal', name: 'weakCache', to: 1 }] },
      { name: 'WeakCache', edges: [{ type: 'weak', name: 'items', to: 2 }] },
      { name: 'Leaky', size: 100 },
    ]);
    const b = writeSnapshot(weakOnly);
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Leaky');
    expect(result.stdout).not.toContain('WeakCache');
  });
});

describe('perf-profile heap: single snapshot', () => {
  it('aggregates count and self size per class', () => {
    const b = writeSnapshot(after);
    const result = runCli(['heap', b, '--top', '1', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const rows = JSON.parse(result.stdout);
    expect(rows).toEqual([{ name: 'Leaky', count: 7, selfSize: 700 }]);
  });

  it('prints a text table by default', () => {
    const b = writeSnapshot(after);
    const result = runCli(['heap', b, '--top', '1']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Leaky/);
    expect(() => JSON.parse(result.stdout)).toThrow();
  });
});

describe('perf-profile heap: refusals', () => {
  it('exits 2 with a message for a file without snapshot.meta', () => {
    const a = writeSnapshot('{"a":1}');
    const result = runCli(['heap', a]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not a V8 heap snapshot');
    expect(result.stdout).toBe('');
  });

  it('exits 2 with a message for a file that is not JSON', () => {
    const a = writeSnapshot('not json');
    const result = runCli(['heap', a]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not a V8 heap snapshot');
  });

  it('exits 2 and names the limit when a file exceeds --max-mb', () => {
    // Trailing whitespace keeps the file valid JSON and above 0.001 MB.
    const a = writeSnapshot(`${after}${' '.repeat(4096)}`);
    const result = runCli(['heap', a, '--max-mb', '0.001']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('exceeds');
    expect(result.stdout).toBe('');
  });

  it('exits 2 when given more than two snapshot files', () => {
    const a = writeSnapshot(after);
    const result = runCli(['heap', a, a, a]);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage: perf-profile\.mjs/);
  });

  it('exits 2 when --top is out of range', () => {
    const a = writeSnapshot(after);
    const result = runCli(['heap', a, '--top', '0']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('top must be an integer from 1 to 50');
  });
});

describe('perf-profile heap: documentation', () => {
  const skill = join(ROOT, 'skills', 'perf-diagnosis', 'SKILL.md');
  const reference = join(ROOT, 'skills', 'perf-diagnosis', 'references', 'heap-leak.md');
  const trace = join(ROOT, 'skills', 'map', 'playbooks', 'trace-forensics.md');

  it('links the leak reference from the perf-diagnosis skill and the file exists', () => {
    expect(readFileSync(skill, 'utf8')).toContain('references/heap-leak.md');
    expect(existsSync(reference)).toBe(true);
  });

  it('keeps the leak method and its source line in the reference', () => {
    const text = readFileSync(reference, 'utf8');
    expect(text).toContain('SIGUSR2');
    expect(text).toContain('Source: qwen-code');
  });

  it('names the heap reader in the trace forensics playbook', () => {
    expect(readFileSync(trace, 'utf8')).toContain('perf-profile.mjs heap');
  });
});
