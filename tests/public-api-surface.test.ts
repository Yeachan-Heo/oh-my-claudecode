import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    exports: Record<string, { import: string }>;
  };
  return Object.entries(pkg.exports).map(([subpath, target]) => ({
    subpath,
    source: join(REPO_ROOT, target.import.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')),
  }));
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
    if (!typeOnly && symbol.flags & ts.SymbolFlags.Value) values.push(exported.getName());
    if (symbol.flags & ts.SymbolFlags.Type) types.push(exported.getName());
  }
  return { values: values.sort(), types: types.sort() };
}

describe('package entry point export lists', () => {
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
    const expected = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, ExportNames>;

    expect(actual).toEqual(expected);
  });
});
