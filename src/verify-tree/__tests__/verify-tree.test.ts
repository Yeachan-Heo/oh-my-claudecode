import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateTree, exitCodeFor, type VitestReport } from '../check.js';
import { verifyTreeCommand } from '../command.js';
import { parseVerifyTree, splitTestRef, VerifyTreeError, type VerifyTree } from '../schema.js';

const REPO_ROOT = resolve(process.cwd());
const ULTRAGOAL_TREE = join(REPO_ROOT, 'docs/verify-tree/ultragoal.json');

function loadUltragoalTree(): VerifyTree {
  return parseVerifyTree(JSON.parse(readFileSync(ULTRAGOAL_TREE, 'utf-8')));
}

function testRefs(tree: VerifyTree): string[] {
  return tree.nodes.flatMap((node) =>
    node.evidence.flatMap((leaf) => (leaf.type === 'test' ? [leaf.ref] : [])),
  );
}

/** A vitest JSON report in which every named test has the given status. */
function reportFor(refs: readonly string[], statusOf: (ref: string) => string): VitestReport {
  const byFile = new Map<string, Array<{ title: string; fullName: string; status: string }>>();
  for (const ref of refs) {
    const { file, name } = splitTestRef(ref);
    const assertions = byFile.get(file) ?? [];
    assertions.push({ title: name, fullName: name, status: statusOf(ref) });
    byFile.set(file, assertions);
  }
  return {
    testResults: [...byFile].map(([file, assertionResults]) => ({
      name: join(REPO_ROOT, file),
      assertionResults,
    })),
  };
}

describe('verify tree schema', () => {
  it('ships the ultragoal machine with five transitions, each with one owner', () => {
    const tree = loadUltragoalTree();
    expect(tree.nodes).toHaveLength(5);
    for (const node of tree.nodes) {
      expect(node.owner).toMatch(/^src\/ultragoal\/artifacts\.ts#\w+$/);
    }
  });

  it('rejects a node that lists two owners', () => {
    const tree = {
      version: 1,
      root: 'r',
      nodes: [{
        id: 'n1',
        from: 'pending',
        to: 'in_progress',
        owner: ['src/ultragoal/artifacts.ts#startNextUltragoal', 'src/ultragoal/artifacts.ts#checkpointUltragoal'],
        evidence: [{ type: 'test', ref: 'src/ultragoal/__tests__/artifacts.test.ts::starts one story at a time' }],
      }],
    };
    expect(() => parseVerifyTree(tree)).toThrow(VerifyTreeError);
    try {
      parseVerifyTree(tree);
    } catch (error) {
      expect((error as VerifyTreeError).code).toBe('one_owner_per_transition');
    }
  });

  it('rejects an evidence ref that does not name a test', () => {
    const tree = {
      version: 1,
      root: 'r',
      nodes: [{
        id: 'n1',
        from: 'pending',
        to: 'in_progress',
        owner: 'src/ultragoal/artifacts.ts#startNextUltragoal',
        evidence: [{ type: 'test', ref: 'src/ultragoal/__tests__/artifacts.test.ts' }],
      }],
    };
    expect(() => parseVerifyTree(tree)).toThrow(VerifyTreeError);
  });
});

describe('verify tree check', () => {
  it('passes every ultragoal transition when all named tests pass (exit 0)', () => {
    const tree = loadUltragoalTree();
    const result = evaluateTree(tree, reportFor(testRefs(tree), () => 'passed'));
    expect(result.nodes.map((node) => node.verdict)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    expect(result.verdict).toBe('passed');
    expect(exitCodeFor(result, false)).toBe(0);
  });

  it('fails only the transitions whose test failed (exit 1)', () => {
    const tree = loadUltragoalTree();
    const refs = testRefs(tree);
    const broken = refs[0];
    const result = evaluateTree(tree, reportFor(refs, (ref) => (ref === broken ? 'failed' : 'passed')));
    const failing = result.nodes.filter((node) => node.verdict === 'failed');
    expect(failing.length).toBeGreaterThan(0);
    for (const node of failing) {
      expect(tree.nodes.find((candidate) => candidate.id === node.id)?.evidence).toContainEqual({ type: 'test', ref: broken });
    }
    expect(result.verdict).toBe('failed');
    expect(exitCodeFor(result, false)).toBe(1);
    expect(exitCodeFor(result, true)).toBe(1);
  });

  it('reports a test missing from the report as evidence_unavailable (exit 0, or 3 with strict)', () => {
    const tree = loadUltragoalTree();
    const result = evaluateTree(tree, undefined);
    expect(result.verdict).toBe('evidence_unavailable');
    expect(result.nodes.every((node) => node.verdict === 'evidence_unavailable')).toBe(true);
    expect(exitCodeFor(result, false)).toBe(0);
    expect(exitCodeFor(result, true)).toBe(3);
  });

  it('fails a named test whose file failed before the test ran, with no assertion for it (exit 1)', () => {
    const tree = loadUltragoalTree();
    const refs = testRefs(tree);
    const { file } = splitTestRef(refs[0]);
    const report: VitestReport = { testResults: [{ name: join(REPO_ROOT, file), status: 'failed', assertionResults: [] }] };
    const result = evaluateTree(tree, report);
    expect(result.verdict).toBe('failed');
    expect(exitCodeFor(result, false)).toBe(1);
  });

  it('reports a named test that did not run as evidence_unavailable when another test in its file failed (exit 0, or 3 with strict)', () => {
    const tree = loadUltragoalTree();
    const refs = testRefs(tree);
    const { file, name } = splitTestRef(refs[0]);
    const otherTest = `${name} (renamed)`;
    const report: VitestReport = { testResults: [{ name: join(REPO_ROOT, file), status: 'failed', assertionResults: [{ title: otherTest, fullName: otherTest, status: 'failed' }] }] };
    const result = evaluateTree(tree, report);
    expect(result.nodes.flatMap((node) => node.leaves).find((leaf) => leaf.label === refs[0])?.verdict).toBe('evidence_unavailable');
    expect(result.verdict).toBe('evidence_unavailable');
    expect(exitCodeFor(result, false)).toBe(0);
    expect(exitCodeFor(result, true)).toBe(3);
  });

  it('reports a node whose only evidence is not_applicable as not_applicable (exit 0)', () => {
    const tree = parseVerifyTree({
      version: 1,
      root: 'r',
      nodes: [{
        id: 'n1',
        from: 'pending',
        to: 'in_progress',
        owner: 'src/ultragoal/artifacts.ts#startNextUltragoal',
        evidence: [{ type: 'not_applicable', reason: 'no ralph loop in this machine' }],
      }],
    });
    const result = evaluateTree(tree, undefined);
    expect(result.nodes[0]?.verdict).toBe('not_applicable');
    expect(exitCodeFor(result, true)).toBe(0);
  });
});

describe('verify-tree check command', () => {
  const TREE = join(REPO_ROOT, 'docs/verify-tree/ultragoal.json');
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'verify-tree-'));
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeReport(refs: readonly string[], statusOf: (ref: string) => string): string {
    const path = join(dir, 'report.json');
    writeFileSync(path, JSON.stringify(reportFor(refs, statusOf)));
    return path;
  }

  /** Runs `verify-tree check` with the given arguments and returns the exit code it sets. */
  async function run(args: string[]): Promise<typeof process.exitCode> {
    await verifyTreeCommand().parseAsync(['check', ...args], { from: 'user' });
    return process.exitCode;
  }

  it('exits 0 when every named test passed, with --strict too', async () => {
    const refs = testRefs(loadUltragoalTree());
    const report = writeReport(refs, () => 'passed');
    expect(await run([TREE, '--report', report, '--strict'])).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('exits 1 when a named test failed', async () => {
    const refs = testRefs(loadUltragoalTree());
    const report = writeReport(refs, (ref) => (ref === refs[0] ? 'failed' : 'passed'));
    expect(await run([TREE, '--report', report, '--strict'])).toBe(1);
  });

  it('exits 3 with --strict when a named test is missing from the report, and 0 without it', async () => {
    const refs = testRefs(loadUltragoalTree());
    const report = writeReport(refs.slice(1), () => 'passed');
    expect(await run([TREE, '--report', report, '--strict'])).toBe(3);
    expect(await run([TREE, '--report', report])).toBe(0);
  });

  it('exits 2 and prints the error when the tree or the report cannot be read', async () => {
    expect(await run([join(dir, 'missing-tree.json')])).toBe(2);
    expect(await run([TREE, '--report', join(dir, 'missing-report.json')])).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[verify-tree]'));
  });

  it('warns on stderr without --strict when no test evidence is in the report, and still exits 0', async () => {
    expect(await run([TREE])).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('warning'));
  });
});
