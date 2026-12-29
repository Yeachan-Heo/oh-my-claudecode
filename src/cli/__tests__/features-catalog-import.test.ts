import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { featuresCommand } from '../commands/features.js';

// Counts the loads of the catalog. A static import of it runs this factory while the module graph loads, before any test.
const loads = vi.hoisted(() => ({ catalog: 0 }));
vi.mock('../../features/feature-panel/catalog.js', () => {
  loads.catalog += 1;
  return { catalog: { bundles: [], standalone: [], conflicts: [], guides: { bundles: {}, features: {}, options: {} } } };
});

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const forbidden = [/feature-panel\/catalog\.ts$/, /feature-panel\/bundles\//, /feature-panel\/guides\//];

function resolveModule(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier);
  const candidates = [base.replace(/\.js$/, '.ts'), `${base}.ts`, resolve(base, 'index.ts')];
  if (base.endsWith('.js')) candidates.unshift(base);
  return candidates.find((candidate) => existsSync(candidate) && candidate.endsWith('.ts'));
}

/** The relative modules that a file imports when it runs: `import type` and `export type` do not count, and neither does `import()`. */
function staticDependencies(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const found: string[] = [];
  for (const statement of source.statements) {
    if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))) continue;
    if (statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : statement.isTypeOnly;
    if (typeOnly) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const target = resolveModule(file, specifier);
    if (target !== undefined) found.push(target);
  }
  return found;
}

function staticGraphFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    stack.push(...staticDependencies(file));
  }
  return seen;
}

let home: string;
let savedConfig: string | undefined;

beforeEach(() => {
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  home = mkdtempSync(join(tmpdir(), 'omc-catalog-import-'));
  process.env.CLAUDE_CONFIG_DIR = join(home, 'claude-config');
  vi.spyOn(process, 'cwd').mockReturnValue(home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(home, { recursive: true, force: true });
});

describe('the bundle catalog is loaded only by the bundle commands and by show of a feature', () => {
  it('omc features list does not load the catalog, the bundle files or the guides', async () => {
    expect(loads.catalog).toBe(0);
    await featuresCommand().parseAsync(['list'], { from: 'user' });
    expect(loads.catalog).toBe(0);
  });

  it('omc features show loads the catalog once, for the guide, the bundle places and the conflicts of the feature', async () => {
    await featuresCommand().parseAsync(['show', 'telegram'], { from: 'user' });
    expect(loads.catalog).toBe(1);
  });

  it('the static import graph from src/cli/index.ts reaches no catalog, bundle or guide file', () => {
    const graph = staticGraphFrom(resolve(cliRoot, 'index.ts'));
    expect(graph.has(resolve(cliRoot, 'commands/features.ts'))).toBe(true);
    expect([...graph].filter((file) => forbidden.some((pattern) => pattern.test(file)))).toEqual([]);
  });
});
