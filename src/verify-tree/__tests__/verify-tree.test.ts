import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateTree, exitCodeFor, type VitestReport } from '../check.js';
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
