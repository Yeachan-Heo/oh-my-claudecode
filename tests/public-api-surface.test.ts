import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_PATH = join(REPO_ROOT, 'tests', 'fixtures', 'public-api-surface.json');

interface ExportNames {
  values: string[];
  types: string[];
}

/**
 * Entry points are read from package.json `exports` and mapped back to their source
 * (dist/team/index.js -> src/team/index.ts), so the check runs without a build.
 */
function packageEntries(): Array<{ subpath: string; source: string }> {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
    exports: Record<string, { import?: string }>;
  };
  return Object.entries(pkg.exports).map(([subpath, target]) => {
    if (typeof target.import !== 'string') {
      throw new Error(`package.json exports["${subpath}"] has no "import" target; this test maps only "import" targets`);
    }
    return {
      subpath,
      source: join(REPO_ROOT, target.import.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')),
    };
  });
}

// getExportsOfModule flattens even `export type *`. Collect direct exports
// reachable through ordinary stars separately, preserving alternate value paths.
function runtimeCandidates(checker: ts.TypeChecker, root: ts.Symbol): Set<ts.Symbol> {
  const candidates = new Set<ts.Symbol>();
  const visited = new Set<ts.Symbol>();
  function visit(mod: ts.Symbol) {
    if (visited.has(mod)) return;
    visited.add(mod);
    mod.exports?.forEach(symbol => candidates.add(symbol));
    for (const file of mod.declarations ?? []) {
      if (!ts.isSourceFile(file)) continue;
      for (const node of file.statements) {
        if (!ts.isExportDeclaration(node) || node.isTypeOnly || node.exportClause || !node.moduleSpecifier) continue;
        const target = checker.getSymbolAtLocation(node.moduleSpecifier);
        if (target) visit(target);
      }
    }
  }
  visit(root);
  return candidates;
}

/**
 * Names come from the TypeScript checker, so `export *` chains and re-exports are
 * followed and type-only exports are included. A name can be in both lists
 * (classes, enums).
 */
function entryExports(program: ts.Program, entryFile: string): ExportNames {
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(entryFile);
  const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) {
    throw new Error(`no module symbol for ${entryFile}`);
  }
  const values: string[] = [];
  const types: string[] = [];
  const candidates = runtimeCandidates(checker, moduleSymbol);
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    // Resolving straight to the target loses type-only markers on intermediate aliases.
    let symbol = exported;
    let typeOnly = false;
    const seen = new Set<ts.Symbol>();
    while (symbol.flags & ts.SymbolFlags.Alias) {
      if (seen.has(symbol)) throw new Error(`Circular export: ${exported.getName()}`);
      seen.add(symbol);
      typeOnly ||= !!symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration);
      const target = checker.getImmediateAliasedSymbol(symbol);
      if (!target) throw new Error(`Unresolved export: ${exported.getName()}`);
      symbol = target;
    }
    if (candidates.has(exported) && !typeOnly && symbol.flags & ts.SymbolFlags.Value) {
      values.push(exported.getName());
    }
    if (symbol.flags & ts.SymbolFlags.Type) types.push(exported.getName());
  }
  return { values: values.sort(), types: types.sort() };
}

describe('package entry point export lists', () => {
  it('keeps types but excludes values behind a type-only wildcard', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `export * from './barrel'; export * from './shared';`,
      'barrel.ts': `export type * from './hidden'; export type * from './shared';`,
      'hidden.ts': `export class Hidden {} export const value = 1;`,
      'shared.ts': `export class Shared {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({
      values: ['Shared'],
      types: ['Hidden', 'Shared'],
    });
  });

  it('excludes type-only class aliases from runtime exports', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      class Foo {}
      export { Foo, type Foo as Inline };
      export type { Foo as Alias };
    `;
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({
      values: ['Foo'],
      types: ['Alias', 'Foo', 'Inline'],
    });
  });

  it('match tests/fixtures/public-api-surface.json', () => {
    const entries = packageEntries();
    const { config } = ts.readConfigFile(join(REPO_ROOT, 'tsconfig.json'), ts.sys.readFile);
    const options = ts.parseJsonConfigFileContent(config, ts.sys, REPO_ROOT).options;
    const program = ts.createProgram(
      entries.map((entry) => entry.source),
      { ...options, noEmit: true },
    );

    const actual = Object.fromEntries(
      entries.map((entry) => [entry.subpath, entryExports(program, entry.source)]),
    );
    if (process.env.UPDATE_API_SURFACE === '1') {
      writeFileSync(FIXTURE_PATH, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    const expected = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, ExportNames>;

    expect(
      actual,
      'public API surface changed. If the change is intended, regenerate with UPDATE_API_SURFACE=1 npx vitest run tests/public-api-surface.test.ts and review the fixture diff',
    ).toEqual(expected);
  }, 120_000);
});
