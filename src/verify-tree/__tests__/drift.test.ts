import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVerifyTree, splitTestRef, type VerifyTree } from '../schema.js';
import { assertOwned, findUltragoalStatusWriters, productionSourceFiles } from './status-writers.js';

const REPO_ROOT = resolve(process.cwd());
const ARTIFACTS = 'src/ultragoal/artifacts.ts';
const SCAN_TIMEOUT_MS = 120_000;
const TREE_FILES = ['ultragoal.json', 'ralph.json'];

function loadTree(name: string): VerifyTree {
  return parseVerifyTree(JSON.parse(readFileSync(join(REPO_ROOT, 'docs/verify-tree', name), 'utf-8')));
}

function ownersOf(tree: VerifyTree): Set<string> {
  return new Set(tree.nodes.map((node) => node.owner));
}

describe('verify tree drift guard', () => {
  it('gives every write to an UltragoalItem status a tree node, and every node a write', () => {
    const writers = findUltragoalStatusWriters({ cwd: REPO_ROOT, files: productionSourceFiles(REPO_ROOT) });
    expect(writers.length).toBeGreaterThan(0);
    const owners = ownersOf(loadTree('ultragoal.json'));
    assertOwned(writers, owners);
    const writerOwners = new Set(writers.map((writer) => `${writer.file}#${writer.fn}`));
    for (const owner of owners) expect(writerOwners.has(owner), owner).toBe(true);
  }, SCAN_TIMEOUT_MS);

  it('fails on an unowned status writer in a copy of the ultragoal artifacts', () => {
    const original = readFileSync(join(REPO_ROOT, ARTIFACTS), 'utf-8');
    const statement = "goal.status = 'failed';";
    const text = `${original}\nfunction unownedProbe(goal: UltragoalItem): void {\n  ${statement}\n}\n`;
    const line = text.slice(0, text.indexOf(statement)).split('\n').length;
    const writers = findUltragoalStatusWriters({
      cwd: REPO_ROOT,
      files: productionSourceFiles(REPO_ROOT),
      overlay: { [ARTIFACTS]: text },
    });
    expect(() => assertOwned(writers, ownersOf(loadTree('ultragoal.json')))).toThrow(
      `unowned status writer at ${ARTIFACTS}:${line}`,
    );
  }, SCAN_TIMEOUT_MS);

  it('names an owner function that exists in its file', () => {
    for (const name of TREE_FILES) {
      for (const node of loadTree(name).nodes) {
        const [file, fn] = node.owner.split('#');
        const text = readFileSync(join(REPO_ROOT, file ?? ''), 'utf-8');
        expect(new RegExp(`function\\s+${fn}\\b`).test(text), node.owner).toBe(true);
      }
    }
  });

  it('names an existing test for every test evidence ref', () => {
    for (const name of TREE_FILES) {
      for (const node of loadTree(name).nodes) {
        for (const leaf of node.evidence) {
          if (leaf.type !== 'test') continue;
          const { file, name: title } = splitTestRef(leaf.ref);
          const path = join(REPO_ROOT, file);
          expect(existsSync(path), leaf.ref).toBe(true);
          expect(readFileSync(path, 'utf-8').includes(title), leaf.ref).toBe(true);
        }
      }
    }
  });
});
