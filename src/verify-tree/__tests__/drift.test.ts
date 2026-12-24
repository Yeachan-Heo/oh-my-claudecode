import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseVerifyTree, splitTestRef, type VerifyTree } from '../schema.js';
import {
  assertOwned,
  findRalphStateWriters,
  findUltragoalStatusWriters,
  productionSourceFiles,
  RALPH_STATE_FILE,
  type RalphStateWriter,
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

/** The number of persisted ralph state writes per owner. */
function persistedWritesPerOwner(writers: readonly RalphStateWriter[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const writer of writers) {
    if (!writer.persists) continue;
    const owner = `${writer.file}#${writer.fn}`;
    counts.set(owner, (counts.get(owner) ?? 0) + 1);
  }
  return counts;
}

/**
 * The owners whose persisted ralph writes differ from their ralph.json nodes, which should be one write per node.
 * An owner with no persisted write is not listed: completeModeFromJev persists through its statePath argument.
 */
function unpinnedPersistOwners(writers: readonly RalphStateWriter[], tree: VerifyTree): string[] {
  const nodesPerOwner = new Map<string, number>();
  for (const node of tree.nodes) nodesPerOwner.set(node.owner, (nodesPerOwner.get(node.owner) ?? 0) + 1);
  return [...persistedWritesPerOwner(writers)]
    .filter(([owner, count]) => count !== nodesPerOwner.get(owner))
    .map(([owner]) => owner);
}

/** The title of an `it(...)`, `test(...)` or `.only` call; undefined for any other call. */
function declaredTitle(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  const isTestName = (ts.isIdentifier(callee) && (callee.text === 'it' || callee.text === 'test'))
    || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'only' && ts.isIdentifier(callee.expression)
      && (callee.expression.text === 'it' || callee.expression.text === 'test'));
  const [first] = call.arguments;
  return isTestName && first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
    ? first.text
    : undefined;
}

/** Whether a callee skips or leaves todo the block or test it is called with: `xit`, `it.skip`, `describe.todo`, `it.skipIf(cond)`. */
function isSkippingCallee(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) return /^x(it|test|describe)$/.test(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    return ['skip', 'skipIf', 'todo'].includes(callee.name.text) || isSkippingCallee(callee.expression);
  }
  if (ts.isCallExpression(callee)) return isSkippingCallee(callee.expression);
  return false;
}

function isInSkippedBlock(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if (ts.isCallExpression(current) && isSkippingCallee(current.expression)) return true;
  }
  return false;
}

/**
 * Whether the file declares a test with this title: an `it(`, `test(` or `.only` call in the syntax tree, outside
 * any skipped or todo block. Comments are not in the tree, so a commented-out test does not count.
 */
function declaresTest(fileName: string, text: string, title: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && declaredTitle(node) === title && !isInSkippedBlock(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true));
  return found;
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
    expect(declaresTest('probe.test.ts', `// the test '${title}' was removed\nit('other', () => {});`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `// it('${title}', () => {});\nit('other', () => {});`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `it.skip('${title}', () => {});`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `it.todo('${title}');`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `describe.skip('suite', () => {\n  it('${title}', () => {});\n});`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `describe.skip.each([1])('suite', () => {\n  it('${title}', () => {});\n});`, title)).toBe(false);
    expect(declaresTest('probe.test.ts', `describe.each([1])('suite', () => {\n  it('${title}', () => {});\n});`, title)).toBe(true);
    expect(declaresTest('probe.test.ts', `describe('suite', () => {\n  it('${title}', () => {});\n});`, title)).toBe(true);
    expect(declaresTest('probe.test.ts', `it('${title}', () => {});`, title)).toBe(true);
    expect(declaresTest('probe.test.ts', 'test(\n  "starts one story at a time", () => {});', 'starts one story at a time')).toBe(true);
  });

  it('names an existing test for every test evidence ref', () => {
    for (const name of TREE_FILES) {
      for (const node of loadTree(name).nodes) {
        for (const leaf of node.evidence) {
          if (leaf.type !== 'test') continue;
          const { file, name: title } = splitTestRef(leaf.ref);
          const path = join(REPO_ROOT, file);
          expect(existsSync(path), leaf.ref).toBe(true);
          expect(declaresTest(file, readFileSync(path, 'utf-8'), title), leaf.ref).toBe(true);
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

  it('gives every persisted ralph state write one ralph.json node per write in its owner', () => {
    expect(unpinnedPersistOwners(findRalphStateWriters(REPO_ROOT), loadTree('ralph.json'))).toEqual([]);
  });

  it('fails when a persisted ralph state write lands in main, beyond the three nodes it owns', () => {
    const original = readFileSync(join(REPO_ROOT, RALPH_STATE_FILE), 'utf-8');
    const text = original.replace(/function main\(\) \{/, (head) => `${head}\n  writeJsonFile(ralph.path, ralph.state);`);
    expect(text).not.toBe(original);
    expect(unpinnedPersistOwners(findRalphStateWriters(REPO_ROOT, text), loadTree('ralph.json'))).toEqual([`${RALPH_STATE_FILE}#main`]);
  });
});
