import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVerifyTree, splitTestRef, type VerifyTree } from '../schema.js';
import {
  assertOwned,
  findRalphStateWriters,
  findUltragoalStatusWriters,
  productionSourceFiles,
  RALPH_STATE_FILE,
} from './status-writers.js';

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

/** Whether the file text declares a test with this title: `it(` or `test(` followed by the quoted title. Skipped and todo tests do not count. */
function declaresTest(text: string, title: string): boolean {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(?:it|test)\\(\\s*(['"\`])${escaped}\\1`).test(text);
}

/**
 * Appends a probe function with one statement to a copy of the ultragoal artifacts, and scans only that copy.
 * Returns the probe's line and a check that throws when the statement's write has no owner.
 */
function probeUnowned(statement: string): { line: number; check: () => void } {
  const original = readFileSync(join(REPO_ROOT, ARTIFACTS), 'utf-8');
  const text = `${original}\nfunction unownedProbe(goal: UltragoalItem, plan: UltragoalPlan, patch: Partial<UltragoalItem>): void {\n  ${statement}\n}\n`;
  const line = text.slice(0, text.indexOf(statement)).split('\n').length;
  const writers = findUltragoalStatusWriters({
    cwd: REPO_ROOT,
    files: [ARTIFACTS],
    overlay: { [ARTIFACTS]: text },
  });
  return { line, check: () => assertOwned(writers, ownersOf(loadTree('ultragoal.json'))) };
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
    const probe = probeUnowned("goal.status = 'failed';");
    expect(probe.check).toThrow(`unowned status writer at ${ARTIFACTS}:${probe.line}`);
  });

  it.each([
    ['an element access', "goal['status'] = 'failed';"],
    ['an object spread of a typed goal', "plan.goals = plan.goals.map((g) => ({ ...g, status: 'failed' }));"],
    ['Object.assign', "Object.assign(goal, { status: 'failed' });"],
    ['a destructuring assignment', "({ status: goal.status } = { status: 'failed' });"],
    ['a receiver typed by Array.find', "const found = plan.goals.find((g) => g === goal); if (found) found.status = 'failed';"],
    ['a shorthand status in a typed literal', "const status = 'failed' as const; const next: UltragoalItem = { ...goal, status };"],
    ['a spread of a Partial patch', 'const next = { ...goal, ...patch };'],
  ])('finds an unowned write made by %s', (_shape, statement) => {
    const probe = probeUnowned(statement);
    expect(probe.check).toThrow(`unowned status writer at ${ARTIFACTS}:${probe.line}`);
  });

  it('names an owner function that exists in its file', () => {
    for (const name of TREE_FILES) {
      for (const node of loadTree(name).nodes) {
        const [file, fn] = node.owner.split('#');
        const text = readFileSync(join(REPO_ROOT, file ?? ''), 'utf-8');
        expect(new RegExp(`function\\s+${fn}\\b`).test(text), node.owner).toBe(true);
      }
    }
  });

  it('does not take a title in a comment, a skipped test or a deleted test for a declared one', () => {
    const title = 'requires explicit retry for a named failed goal';
    expect(declaresTest(`// the test '${title}' was removed\nit('other', () => {});`, title)).toBe(false);
    expect(declaresTest(`it.skip('${title}', () => {});`, title)).toBe(false);
    expect(declaresTest(`it('${title}', () => {});`, title)).toBe(true);
    expect(declaresTest('test(\n  "starts one story at a time", () => {});', 'starts one story at a time')).toBe(true);
  });

  it('names an existing test for every test evidence ref', () => {
    for (const name of TREE_FILES) {
      for (const node of loadTree(name).nodes) {
        for (const leaf of node.evidence) {
          if (leaf.type !== 'test') continue;
          const { file, name: title } = splitTestRef(leaf.ref);
          const path = join(REPO_ROOT, file);
          expect(existsSync(path), leaf.ref).toBe(true);
          expect(declaresTest(readFileSync(path, 'utf-8'), title), leaf.ref).toBe(true);
        }
      }
    }
  });

  it('gives every ralph.json transition owned by scripts/persistent-mode.mjs a test, not only not_applicable', () => {
    for (const node of loadTree('ralph.json').nodes) {
      if (!node.owner.startsWith('scripts/persistent-mode.mjs#')) continue;
      expect(node.evidence.some((leaf) => leaf.type === 'test'), node.id).toBe(true);
    }
  });

  it('gives every write to the ralph state in the Stop hook script a ralph.json node', () => {
    const writers = findRalphStateWriters(REPO_ROOT);
    expect(writers.length).toBeGreaterThan(0);
    assertOwned(writers, ownersOf(loadTree('ralph.json')));
  });

  it('fails on an unowned ralph.state write in a copy of the Stop hook script', () => {
    const statement = 'ralph.state.unownedProbe = true;';
    const original = readFileSync(join(REPO_ROOT, RALPH_STATE_FILE), 'utf-8');
    const text = `${original}\nfunction unownedRalphProbe(ralph) {\n  ${statement}\n}\n`;
    const line = text.slice(0, text.indexOf(statement)).split('\n').length;
    const writers = findRalphStateWriters(REPO_ROOT, text);
    expect(() => assertOwned(writers, ownersOf(loadTree('ralph.json')))).toThrow(`unowned status writer at ${RALPH_STATE_FILE}:${line}`);
  });
});
