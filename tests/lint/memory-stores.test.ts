/**
 * Register of memory stores (tests/fixtures/omc-store-inventory.json) against the code.
 *
 * The test reads every production file under src/ and scripts/ with the TypeScript AST and collects the string names
 * that `join` and `resolve` take under a state root: a first argument whose text names a memory or state root
 * (omc, global, wiki, memory, notepad, state), or a literal `.omc` or `global-memory` argument. The path helpers
 * `getGlobalOmcStatePath` and `resolveOmcPath` always name a root, so every string they take is a name. Constant identifiers
 * are resolved to their string value. A template with a substitution that names a file (`${x}.md`) is a dynamic name
 * and is listed as such.
 *
 * The inventory lists each name with `class: "store"` and the id of a store in src/features/memory/stores.ts, or with
 * `class: "not-memory"` and the reason the name is plain state. The test fails, and prints every miss with its file and
 * line, when:
 *   - a name under a state root is not in the inventory (a new store needs an entry in stores.ts and here);
 *   - an inventory name is no longer read by production code;
 *   - a dynamic name is not listed, or a listed one is gone;
 *   - the store ids in the inventory differ from the register in stores.ts.
 *
 * Limits: a root held in a plain variable (`dir`, `root`, `raw`) is not recognised, so a name joined under such a variable
 * is not collected. A name built only at run time beyond a template is not recognised either. The integration test
 * tests/integration/memory-stores.test.ts covers what the writers actually create.
 *
 * Rollback boundary: delete this file and tests/fixtures/omc-store-inventory.json — no runtime change.
 */

import { readFileSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { MEMORY_STORES } from '../../src/features/memory/stores.js';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SCANNED_DIRS = ['src', 'scripts'];
const INVENTORY_PATH = join(REPO_ROOT, 'tests', 'fixtures', 'omc-store-inventory.json');

const PATH_CALLEES = new Set(['join', 'resolve']);
/** Path helpers whose arguments are names under a state root (src/lib/worktree-paths.ts, scripts/lib/global-state-root.mjs). */
const ROOT_HELPERS = new Set(['getGlobalOmcStatePath', 'resolveOmcPath']);
const ROOT_TEXT = /omc|global|wiki|memory|notepad|state/i;
const ROOT_LITERALS = new Set(['.omc', 'global-memory']);
const SEGMENT = /^\.?[A-Za-z0-9][A-Za-z0-9._-]*$/;

type NameEntry =
  | { readonly name: string; readonly class: 'store'; readonly store: string }
  | { readonly name: string; readonly class: 'not-memory'; readonly reason: string };

type DynamicEntry =
  | { readonly file: string; readonly expression: string; readonly class: 'store'; readonly store: string }
  | { readonly file: string; readonly expression: string; readonly class: 'not-memory'; readonly reason: string };

interface Inventory {
  readonly about: string;
  readonly stores: readonly string[];
  readonly names: readonly NameEntry[];
  readonly dynamic: readonly DynamicEntry[];
}

interface Hit {
  readonly name: string;
  readonly where: string;
}

interface Dynamic {
  readonly file: string;
  readonly expression: string;
  readonly where: string;
}

interface Scan {
  readonly hits: readonly Hit[];
  readonly dynamic: readonly Dynamic[];
}

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist' ? [] : productionFiles(path);
    }
    if (/\.test\./.test(entry.name) || /\.d\.(m|c)?ts$/.test(entry.name)) return [];
    return /\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) ? [path] : [];
  });
}

function isPathCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return PATH_CALLEES.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && PATH_CALLEES.has(callee.name.text);
}

function isRootHelperCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return ROOT_HELPERS.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && ROOT_HELPERS.has(callee.name.text);
}

/** The string value of a literal, or of a constant that a variable declaration initialises with a literal. */
function stringValueOf(checker: ts.TypeChecker, expr: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (!ts.isIdentifier(expr)) return undefined;
  let symbol = checker.getSymbolAtLocation(expr);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) {
    return declaration.initializer.text;
  }
  return undefined;
}

function scan(program: ts.Program): Scan {
  const checker = program.getTypeChecker();
  const hits: Hit[] = [];
  const dynamic: Dynamic[] = [];
  for (const file of program.getSourceFiles()) {
    const fileName = relative(REPO_ROOT, file.fileName).split(sep).join('/');
    const where = (node: ts.Node): string => {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      return `${fileName}:${line + 1}`;
    };
    const visit = (node: ts.Node): void => {
      const helper = ts.isCallExpression(node) && isRootHelperCall(node);
      if (ts.isCallExpression(node) && (helper || (isPathCall(node) && node.arguments.length >= 2))) {
        const args = [...node.arguments];
        const values = args.map((arg) => stringValueOf(checker, arg));
        const underRoot = helper
          || ROOT_TEXT.test(args[0].getText(file))
          || values.some((value) => value !== undefined && ROOT_LITERALS.has(value));
        if (underRoot) {
          args.forEach((arg, index) => {
            const value = values[index];
            if (value !== undefined) {
              if (ROOT_LITERALS.has(value)) return;
              for (const part of value.split('/')) {
                if (SEGMENT.test(part) && !ROOT_LITERALS.has(part)) hits.push({ name: part, where: where(arg) });
              }
            } else if (ts.isTemplateExpression(arg)) {
              dynamic.push({ file: fileName, expression: arg.getText(file), where: where(arg) });
            }
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { hits, dynamic };
}

function programOf(files: readonly string[]): ts.Program {
  return ts.createProgram([...files], { allowJs: true, noLib: true, noResolve: true, types: [], noEmit: true });
}

/** A program over one in-memory file, so the rule can be shown to catch a name the inventory lacks. */
function programOfText(text: string): ts.Program {
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [], noEmit: true };
  const host = ts.createCompilerHost(options);
  host.readFile = (name) => (name === 'fixture-store.ts' ? text : undefined);
  return ts.createProgram(['fixture-store.ts'], options, host);
}

function readInventory(): Inventory {
  return JSON.parse(readFileSync(INVENTORY_PATH, 'utf-8')) as Inventory;
}

function listedNames(inventory: Inventory): string[] {
  return inventory.names.map((entry) => entry.name);
}

describe('memory store register', () => {
  const inventory = readInventory();
  const result = scan(programOf(SCANNED_DIRS.flatMap((dir) => productionFiles(join(REPO_ROOT, dir)))));
  const listed = listedNames(inventory);
  const storeIds = MEMORY_STORES.map((store) => store.id);

  it('reads a name joined under a state root, and resolves a constant', () => {
    const sample = scan(programOfText([
      "import { join } from 'node:path';",
      "const CONSENT = 'fixture-consent.json';",
      'export const a = join(getOmcRoot(dir), CONSENT);',
      "export const b = join(omcRoot, 'fixture-store.json');",
    ].join('\n')));
    expect(sample.hits.map((hit) => hit.name).sort()).toEqual(['fixture-consent.json', 'fixture-store.json']);
  });

  it('reports a name that the inventory does not list', () => {
    const sample = scan(programOfText("export const c = join(getOmcRoot(dir), 'fake-unlisted-store.json');"));
    const unlisted = sample.hits.map((hit) => hit.name).filter((name) => !listed.includes(name));
    expect(unlisted).toEqual(['fake-unlisted-store.json']);
  });

  it('lists every name that production code joins under a state root', () => {
    const missing = result.hits
      .filter((hit) => !listed.includes(hit.name))
      .map((hit) => `${hit.name} (${hit.where})`);
    expect(
      [...new Set(missing)],
      `names under OMC state roots missing from ${INVENTORY_PATH}: add each with class "store" (and a store id from stores.ts) or class "not-memory" (and its reason)`,
    ).toEqual([]);
  });

  it('lists no name that production code no longer joins under a state root', () => {
    const scanned = new Set(result.hits.map((hit) => hit.name));
    const stale = listed.filter((name) => !scanned.has(name));
    expect(stale, `inventory names no longer read by production code: remove them from ${INVENTORY_PATH}`).toEqual([]);
  });

  it('lists every dynamic file name under a state root', () => {
    const listedDynamic = new Set(inventory.dynamic.map((entry) => `${entry.file}|${entry.expression}`));
    const missing = result.dynamic
      .filter((entry) => !listedDynamic.has(`${entry.file}|${entry.expression}`))
      .map((entry) => `${entry.expression} (${entry.where})`);
    expect(
      missing,
      `dynamic names missing from ${INVENTORY_PATH}: add each with its file, its expression as written, and class "store" (with a store id) or "not-memory" (with a reason)`,
    ).toEqual([]);
  });

  it('keeps the store ids of the inventory equal to the register in stores.ts', () => {
    expect([...inventory.stores].sort()).toEqual([...storeIds].sort());
    expect(new Set(storeIds).size).toBe(storeIds.length);
  });

  it('gives each name a registered store or a reason it is plain state', () => {
    const problems: string[] = [];
    for (const entry of inventory.names) {
      if (entry.class === 'store' && !storeIds.includes(entry.store)) problems.push(`${entry.name}: unknown store ${entry.store}`);
      if (entry.class === 'not-memory' && entry.reason.trim() === '') problems.push(`${entry.name}: empty reason`);
    }
    for (const entry of inventory.dynamic) {
      if (entry.class === 'store' && !storeIds.includes(entry.store)) problems.push(`${entry.expression}: unknown store ${entry.store}`);
      if (entry.class === 'not-memory' && entry.reason.trim() === '') problems.push(`${entry.expression}: empty reason`);
    }
    expect(problems).toEqual([]);
  });

  it('keeps the names sorted and each once', () => {
    expect(listed, `names in ${INVENTORY_PATH} must be sorted by name`).toEqual([...listed].sort());
    expect(new Set(listed).size, `names in ${INVENTORY_PATH} must each appear once`).toBe(listed.length);
  });
});
