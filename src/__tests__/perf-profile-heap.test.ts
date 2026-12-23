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

// A chain of `hops` strong edges from the GC roots to one Leaky instance.
function chainSnapshot(hops: number): string {
  const nodes: FixtureNode[] = [{ ...ROOT_NODE, edges: [{ type: 'internal', name: 'holder', to: 1 }] }];
  for (let i = 1; i < hops; i++) {
    nodes.push({ name: `Holder${i}`, edges: [{ type: 'property', name: 'next', to: i + 1 }] });
  }
  nodes.push({ name: 'Leaky', size: 100 });
  return snapshotJson(nodes);
}

// Leaky has two retainers (M1, M2). F1 holds M1 and has two retainers of its
// own; F2 holds M2 and has one. Two hops from Leaky, F1 is the node to keep.
const branching = snapshotJson([
  ROOT_NODE,
  { name: 'Leaky', size: 100 },
  { name: 'M1', edges: [{ type: 'property', name: 'ref', to: 1 }] },
  { name: 'M2', edges: [{ type: 'property', name: 'ref', to: 1 }] },
  { name: 'F1', edges: [{ type: 'property', name: 'hold', to: 2 }] },
  { name: 'F2', edges: [{ type: 'property', name: 'hold', to: 3 }] },
  { name: 'G1', edges: [{ type: 'property', name: 'hold', to: 4 }] },
  { name: 'G2', edges: [{ type: 'property', name: 'hold', to: 4 }] },
  { name: 'G3', edges: [{ type: 'property', name: 'hold', to: 5 }] },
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
  it('reports the chain from the GC roots to the instance, root first', () => {
    const b = writeSnapshot(after);
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const { samples } = JSON.parse(result.stdout);
    expect(samples[0]).toEqual({
      chain: [
        { name: '(GC roots)', edge: 'internal:cache' },
        { name: 'Cache', edge: 'property:entry' },
        { name: 'Leaky' },
      ],
      end: 'root',
    });
    // The other two sampled Leaky instances have no strong retainer.
    expect(samples.slice(1)).toEqual([
      { chain: [{ name: 'Leaky' }], end: 'no_strong_retainer' },
      { chain: [{ name: 'Leaky' }], end: 'no_strong_retainer' },
    ]);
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
    expect(JSON.parse(result.stdout).samples).toEqual([{ chain: [{ name: 'Leaky' }], end: 'no_strong_retainer' }]);
  });

  it('stops at six hops by default and reports depth_limit with the partial chain', () => {
    const b = writeSnapshot(chainSnapshot(8));
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const [sample] = JSON.parse(result.stdout).samples;
    expect(sample.end).toBe('depth_limit');
    expect(sample.chain.map((entry: { name: string }) => entry.name)).toEqual([
      'Holder2', 'Holder3', 'Holder4', 'Holder5', 'Holder6', 'Holder7', 'Leaky',
    ]);
  });

  it('follows a chain longer than six hops to the root when --depth allows it', () => {
    const b = writeSnapshot(chainSnapshot(8));
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--depth', '8', '--json']);

    expect(result.status, result.stderr).toBe(0);
    const [sample] = JSON.parse(result.stdout).samples;
    const holders = Array.from({ length: 7 }, (_, i) => ({ name: `Holder${i + 1}`, edge: 'property:next' }));
    expect(sample).toEqual({
      chain: [{ name: '(GC roots)', edge: 'internal:holder' }, ...holders, { name: 'Leaky' }],
      end: 'root',
    });
  });

  it('keeps the depth-limit node with the most retainers as the partial chain end', () => {
    const b = writeSnapshot(branching);
    const result = runCli(['heap', b, '--retainers', 'Leaky', '--depth', '2', '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).samples[0]).toEqual({
      chain: [{ name: 'F1', edge: 'property:hold' }, { name: 'M1', edge: 'property:ref' }, { name: 'Leaky' }],
      end: 'depth_limit',
    });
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

  it('exits 2 when the snapshots read together exceed --max-mb', () => {
    const a = writeSnapshot(after);
    const b = writeSnapshot(after);
    // Each file fits the limit on its own; the two together do not.
    const maxMb = (Buffer.byteLength(after) * 1.5) / (1024 * 1024);
    const result = runCli(['heap', a, b, '--max-mb', String(maxMb)]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('exceeds');
    expect(result.stdout).toBe('');
  });

  it('reads only the last snapshot for --retainers, so the first one is not budgeted', () => {
    const size = Buffer.byteLength(after);
    const maxMb = (size * 1.5) / (1024 * 1024);
    const first = writeSnapshot(`${after}${' '.repeat(size * 2)}`);
    const last = writeSnapshot(after);
    const result = runCli(['heap', first, last, '--retainers', 'Leaky', '--max-mb', String(maxMb), '--json']);

    expect(result.status, result.stderr).toBe(0);
  });

  it('names anonymous closures in tables and accepts them for --retainers', () => {
    const file = writeSnapshot(
      snapshotJson([{ ...ROOT_NODE, edges: [{ type: 'internal', name: 'cb', to: 1 }] }, { name: '', type: 'closure' }]),
    );
    const summary = runCli(['heap', file]);

    expect(summary.status, summary.stderr).toBe(0);
    expect(summary.stdout).toContain('(anonymous)');

    const retainers = runCli(['heap', file, '--retainers', '(anonymous)']);

    expect(retainers.status, retainers.stderr).toBe(0);
    expect(retainers.stdout).toContain('[end: root]');
  });

  it('escapes control characters and masks token-shaped names in text output', () => {
    const file = writeSnapshot(
      snapshotJson([ROOT_NODE, { name: 'sk-abcdefghijklmnopqrstuvwx' }, { name: '\u001b[2J\n(GC roots) [end: root]' }]),
    );
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stdout).not.toContain('abcdefghijklmnop');
    expect(result.stdout).toContain('sk-[REDACTED]');
    expect(result.stdout).toContain('\\u001b[2J\\u000a(GC roots)');
  });

  it('masks tokens that a control or zero-width character stands in front of or inside', () => {
    const file = writeSnapshot(
      snapshotJson([
        ROOT_NODE,
        { name: '\nsk-abcdefghijklmnopqrstuvwx' },
        { name: 'sk-abcd\u200befghijklmnopqrst' },
        { name: '\u200bsk-abcdefghijklmnopqrstuvwx' },
      ]),
    );
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('abcdefghijklmnop');
    expect(result.stdout).not.toContain('efghijklmnop');
    expect(result.stdout.match(/sk-\[REDACTED\]/g)).toHaveLength(3);
  });

  it('masks AWS, Google and bearer credentials in names', () => {
    const file = writeSnapshot(
      snapshotJson([
        ROOT_NODE,
        { name: 'AKIAIOSFODNN7EXAMPLE' },
        { name: 'AIzaSyD-abcdefghijklmnopqrstuvwxyz12345' },
        { name: 'Bearer abcdefghijklmnop1234' },
      ]),
    );
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('IOSFODNN7EXAMPLE');
    expect(result.stdout).not.toContain('abcdefghijklmnopqrstuvwxyz12345');
    expect(result.stdout).not.toContain('abcdefghijklmnop1234');
    expect(result.stdout).toContain('AKIA[REDACTED]');
    expect(result.stdout).toContain('AIza[REDACTED]');
    expect(result.stdout).toContain('Bearer [REDACTED]');
  });

  it('masks a credential that a control character splits from its label or ends', () => {
    const file = writeSnapshot(
      snapshotJson([ROOT_NODE, { name: 'openai\u0000sk-abcdefghijklmnopqrstuvwx' }, { name: 'AKIAIOSFODNN7EXAMPLE\nfoo' }]),
    );
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('abcdefghijklmnop');
    expect(result.stdout).not.toContain('IOSFODNN7EXAMPLE');
    expect(result.stdout).toContain('sk-[REDACTED]');
    expect(result.stdout).toContain('AKIA[REDACTED]');
  });

  it.each([
    ['a control character inside a key, after 12 characters', 'sk-abcdefghijkl\u0000mnopqrstuvwx'],
    ['a newline inside a key, after 12 characters', 'sk-abcdefghijkl\nmnopqrstuvwx'],
    ['an AKIA key next to a key split by a control character', 'AKIAIOSFODNN7EXAMPLE sk-abcdefgh\u0000ijklmnopqrstuvwx'],
  ])('replaces the whole name when the two masking variants show different characters: %s', (_, name) => {
    const file = writeSnapshot(snapshotJson([ROOT_NODE, { name }]));
    const result = runCli(['heap', file, '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).map((row: { name: string }) => row.name)).toEqual(['[REDACTED]']);
    expect(result.stdout).not.toMatch(/mnopqrstuvwx|ijklmnopqrstuvwx|IOSFODNN7EXAMPLE|abcdefghijkl|sk-abcdefgh/);
  });

  it('masks Stripe-style sk_live_, sk_test_ and rk_live_ keys in names', () => {
    const file = writeSnapshot(
      snapshotJson([
        ROOT_NODE,
        { name: 'sk_live_abcdEFGH1234ijkl' },
        { name: 'sk_test_abcdEFGH1234ijkl' },
        { name: 'rk_live_abcdEFGH1234ijkl' },
        { name: 'rk_test_abcdEFGH1234ijkl' },
      ]),
    );
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('abcdEFGH1234ijkl');
    expect(result.stdout).toContain('sk_live_[REDACTED]');
    expect(result.stdout).toContain('sk_test_[REDACTED]');
    expect(result.stdout).toContain('rk_live_[REDACTED]');
    expect(result.stdout).toContain('rk_test_[REDACTED]');
  });

  it('escapes U+2028 and U+2029 in text output', () => {
    const file = writeSnapshot(snapshotJson([ROOT_NODE, { name: 'x\u2028(GC roots) [end: root]\u2029y' }]));
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('\u2028');
    expect(result.stdout).not.toContain('\u2029');
    expect(result.stdout).toContain('x\\u2028(GC roots) [end: root]\\u2029y');
  });

  it('masks credential-shaped names and edges in --json output', () => {
    const file = writeSnapshot(
      snapshotJson([{ ...ROOT_NODE, edges: [{ type: 'internal', name: 'sk-abcdefghijklmnopqrstuvwx', to: 1 }] }, { name: 'Cache' }]),
    );
    const result = runCli(['heap', file, '--retainers', 'Cache', '--json']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('abcdefghijklmnop');
    expect(result.stdout).toContain('sk-[REDACTED]');
  });

  it('caps long names in text output', () => {
    const file = writeSnapshot(snapshotJson([ROOT_NODE, { name: 'x'.repeat(5000) }]));
    const result = runCli(['heap', file]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('x'.repeat(300));
    expect(result.stdout).toContain('x'.repeat(200));
  });

  it('exits 2 when given more than two snapshot files', () => {
    const a = writeSnapshot(after);
    const result = runCli(['heap', a, a, a]);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage: perf-profile\.mjs/);
  });

  it('exits 2 when --depth is not a positive integer', () => {
    const a = writeSnapshot(after);
    const result = runCli(['heap', a, '--retainers', 'Leaky', '--depth', '0']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('depth must be a positive integer');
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

  it('names the heap reader in the trace forensics playbook, by plugin path, and its owner', () => {
    const text = readFileSync(trace, 'utf8');
    expect(text).toContain('node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" heap');
    expect(text).toContain('perf-diagnosis');
  });
});
