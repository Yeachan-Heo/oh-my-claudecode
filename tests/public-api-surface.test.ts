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

function resolveExport(checker: ts.TypeChecker, exported: ts.Symbol) {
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
  return { symbol, typeOnly };
}

function emitsValue(symbol: ts.Symbol, preserveEnums: boolean) {
  if (!(symbol.flags & ts.SymbolFlags.Value)) return false;
  // The binder tracks const-enum-only namespaces separately from direct enums,
  // including whether a merged declaration supplies an implementation.
  const { constEnumOnlyModule } = symbol as ts.Symbol & { constEnumOnlyModule?: boolean };
  if (!preserveEnums && (constEnumOnlyModule || symbol.flags & ts.SymbolFlags.ConstEnum)) return false;
  const declaration = symbol.valueDeclaration;
  // Declaration files describe values supplied by a separate runtime module.
  if (declaration?.getSourceFile().isDeclarationFile) return true;
  if (!declaration || !(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Ambient)) return true;
  // An ambient declaration may be first in a merge. Use the compiler's
  // internal emit predicate so type-only namespace bodies don't count.
  const compiler = ts as typeof ts & {
    isInstantiatedModule(node: ts.ModuleDeclaration, preserveConstEnums: boolean): boolean;
  };
  return !!symbol.declarations?.some(node =>
    !(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient) &&
    (ts.isModuleDeclaration(node) ? compiler.isInstantiatedModule(node, preserveEnums)
      : ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) || (ts.isFunctionDeclaration(node) && !!node.body)),
  );
}

// Follow ordinary edges by exported name: the checker may have selected a
// different, erased type binding instead of the value forwarded by a star.
function hasRuntimePath(checker: ts.TypeChecker, root: ts.Symbol, exported: ts.Symbol, preserveEnums: boolean) {
  const visited = new Map<ts.Symbol, Set<string>>();
  function visitSpecifier(spec: ts.ExportSpecifier): boolean {
    const from = spec.parent.parent.moduleSpecifier;
    if (from) {
      const target = checker.getSymbolAtLocation(from);
      return !!target && visit(target, (spec.propertyName ?? spec.name).text);
    }
    return visitLocal(checker.getExportSpecifierLocalTargetSymbol(spec));
  }
  // A local binding is runtime unless it is an import, which is traced to its source.
  function visitLocal(local: ts.Symbol | undefined): boolean {
    const imported = local?.declarations?.find(node => ts.isImportSpecifier(node) || ts.isImportClause(node));
    if (!imported) return true;
    const clause = ts.isImportClause(imported) ? imported : imported.parent.parent;
    const target = checker.getSymbolAtLocation(clause.parent.moduleSpecifier);
    return !!target && visit(target, ts.isImportClause(imported) ? 'default' : (imported.propertyName ?? imported.name).text);
  }
  function visit(mod: ts.Symbol, name: string): boolean {
    const names = visited.get(mod) ?? new Set<string>();
    if (names.has(name)) return false;
    names.add(name);
    visited.set(mod, names);
    // NodeNext exposes a CommonJS export assignment as a synthetic default.
    const direct = mod.exports?.get(ts.escapeLeadingUnderscores(name))
      ?? (name === 'default' ? mod.exports?.get(ts.InternalSymbolName.ExportEquals) : undefined);
    // An erased named export cannot shadow a runtime star export.
    const resolved = direct && resolveExport(checker, direct);
    if (direct && resolved && !resolved.typeOnly && emitsValue(resolved.symbol, preserveEnums)) {
      const spec = direct.declarations?.find(ts.isExportSpecifier);
      const assignment = direct.declarations?.find(ts.isExportAssignment);
      const expr = assignment && ts.isIdentifier(assignment.expression) ? assignment.expression : undefined;
      const runtimeBinding = spec ? visitSpecifier(spec) : !expr || visitLocal(checker.getSymbolAtLocation(expr));
      if (runtimeBinding) return true;
    }
    if (name === 'default') return false;
    for (const file of mod.declarations ?? []) {
      if (!ts.isSourceFile(file)) continue;
      for (const node of file.statements) {
        if (!ts.isExportDeclaration(node) || node.isTypeOnly || node.exportClause || !node.moduleSpecifier) continue;
        const target = checker.getSymbolAtLocation(node.moduleSpecifier);
        if (target && visit(target, name)) return true;
      }
    }
    return false;
  }
  return visit(root, exported.getName());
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
  const options = program.getCompilerOptions();
  // Isolated compilation (also implied by verbatimModuleSyntax) preserves const enums.
  const preserveEnums = !!(options.preserveConstEnums || options.isolatedModules || options.verbatimModuleSyntax);
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const { symbol, typeOnly } = resolveExport(checker, exported);
    const name = exported.getName();
    const runtime = hasRuntimePath(checker, moduleSymbol, exported, preserveEnums);
    if (runtime) values.push(name);
    if (!runtime || typeOnly || symbol.flags & ts.SymbolFlags.Type) types.push(name);
  }
  return { values: values.sort(), types: types.sort() };
}

describe('package entry point export lists', () => {
  it.each([
    ['shared.d.ts', 'export declare class Foo {}', `import { Foo } from './shared.js';`],
    ['shared.cts', 'class Foo {} export = Foo;', `import Foo from './shared.cjs';`],
  ])('distinguishes runtime and type-only imports re-exported from %s', (file, source, statement) => {
    const options = { noLib: true, types: [], module: ts.ModuleKind.NodeNext, esModuleInterop: true };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.mts': `${statement} export { Foo };`,
      'only.mts': `${statement} export type { Foo };`,
      [file]: source,
    };
    host.fileExists = path => basename(path) in files;
    host.readFile = path => files[basename(path)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.mts')).toEqual({ values: ['Foo'], types: ['Foo'] });
    expect(entryExports(program, 'only.mts')).toEqual({ values: [], types: ['Foo'] });
  });

  it('distinguishes implemented namespace merges from ambient declarations', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      export declare namespace Foo { const nope: number; }
      export namespace Foo { export const live = 1; }
      export declare namespace Hidden { const nope: number; }
      export namespace Hidden { export interface OnlyType {} }
    `;
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values: ['Foo'], types: ['Hidden'] });
  });

  it.each([
    ['default import', `import Foo from './default'; export { Foo };`, []],
    ['live default import', `import Foo from './live'; export { Foo };`, ['Foo']],
    ['erased named export', `export { Foo } from './barrel';`, []],
    ['fallback star', `export { Foo } from './barrel'; export * from './shared';`, ['Foo']],
    ['local fallback star', `import { Foo } from './barrel'; export { Foo }; export * from './shared';`, ['Foo']],
  ] as const)('traces indirect erasure: %s', (_, entry, values) => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': entry,
      'default.ts': `export { Foo as default } from './barrel';`,
      'live.ts': `export { Foo as default } from './shared';`,
      'barrel.ts': `export type * from './shared';`,
      'shared.ts': `export class Foo {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values, types: ['Foo'] });
  });

  it.each([
    ['erased import', `export type * from './shared';`, []],
    ['live import', `export * from './shared';`, ['default']],
  ])('traces identifier default assignments through their import (%s)', (_, barrel, values) => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `import { Foo } from './barrel'; export default Foo;`,
      'barrel.ts': barrel,
      'shared.ts': `export class Foo {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values, types: ['default'] });
  });

  it('excludes ambient values but retains implemented overloads', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      export declare function enhancePrompt(): string;
      export declare const version: string;
      declare class Hidden {}
      export { Hidden as Alias };
      export function live(): string;
      export function live() { return 'ok'; }
    `;
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({
      values: ['live'],
      types: ['Alias', 'enhancePrompt', 'version'],
    });
  });

  it('tracks the runtime star independently of a named type export', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `export type { Foo } from './shared'; export * from './shared';`,
      'only.ts': `export type { Foo } from './shared';`,
      'shared.ts': `export class Foo {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values: ['Foo'], types: ['Foo'] });
    expect(entryExports(program, 'only.ts')).toEqual({ values: [], types: ['Foo'] });
  });

  it('finds a distinct runtime binding behind a local interface', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `export interface Foo {} export * from './values.js';`,
      'only.ts': `export interface Foo {}`,
      'values.ts': `export const Foo = 1;`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values: ['Foo'], types: ['Foo'] });
    expect(entryExports(program, 'only.ts')).toEqual({ values: [], types: ['Foo'] });
  });

  it.each([false, true])('tracks namespace emission with preserveConstEnums=%s', preserveConstEnums => {
    const options = { noLib: true, types: [], preserveConstEnums };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      export namespace N { export const enum E { A } }
      export namespace Mixed { export const enum E { A } export const live = 1; }
    `;
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts').values).toEqual(preserveConstEnums ? ['Mixed', 'N'] : ['Mixed']);
  });

  it.each([
    { flags: {}, values: ['Regular'] },
    { flags: { preserveConstEnums: true }, values: ['Constant', 'Regular'] },
    { flags: { isolatedModules: true }, values: ['Constant', 'Regular'] },
  ])('tracks const enum emission with $flags', ({ flags, values }) => {
    const options = { noLib: true, types: [], ...flags };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `export enum Regular { A } export const enum Constant { A }`;
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({ values, types: ['Constant', 'Regular'] });
  });

  it('matches independent wildcard aliases by name and binding and retains type-only aliases', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `export type * from './types'; export * from './values';
        export type * as API from './shared'; export type { fn } from './shared';`,
      'types.ts': `export { Foo, Foo as Hidden } from './shared';`,
      'values.ts': `export { Foo } from './shared';`,
      'shared.ts': `export class Foo {} export function fn() {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(['entry.ts'], options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({
      values: ['Foo'],
      types: ['API', 'Foo', 'Hidden', 'fn'],
    });
  });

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
      types: ['Hidden', 'Shared', 'value'],
    });
  });

  it('checks named aliases through type-only stars and never forwards default via a star', () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    const files: Record<string, string> = {
      'entry.ts': `export { fn as renamed } from './barrel';
        import { fn as local } from './barrel'; export { local };
        export type { default } from './shared'; export * from './shared';`,
      'barrel.ts': `export type * from './shared';`,
      'shared.ts': `export default class Foo {} export function fn() {}`,
    };
    host.fileExists = file => basename(file) in files;
    host.readFile = file => files[basename(file)];
    const program = ts.createProgram(Object.keys(files), options, host);
    expect(entryExports(program, 'entry.ts')).toEqual({
      values: ['fn'],
      types: ['default', 'local', 'renamed'],
    });
    expect(entryExports(program, 'barrel.ts')).toEqual({ values: [], types: ['fn'] });
    expect(entryExports(program, 'shared.ts')).toEqual({
      values: ['default', 'fn'],
      types: ['default'],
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
