import { existsSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const DIR = dirname(fileURLToPath(new URL('../scan.ts', import.meta.url)));
const SCAN = resolve(DIR, 'scan.ts');

/**
 * The module specifiers of the declarations that load at run time: `import 'x'` and `import ... from 'x'`, and `export ... from 'x'`.
 * `import type` and `export type` are left out. The parser reads the statements, so a comment inside an import cannot end it early.
 */
function valueSpecifiers(source: string): string[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers: string[] = [];
  for (const statement of file.statements) {
    const from = ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly
      ? statement.moduleSpecifier
      : ts.isExportDeclaration(statement) && !statement.isTypeOnly
        ? statement.moduleSpecifier
        : undefined;
    if (from && ts.isStringLiteral(from)) specifiers.push(from.text);
  }
  return specifiers;
}

/** The file a relative specifier names. TypeScript sources are imported with a `.js` suffix, so `.ts` is tried first. */
function resolveRelative(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  const found = [base.replace(/\.js$/, '.ts'), base].find((path) => existsSync(path) && statSync(path).isFile());
  if (found === undefined) throw new Error(`no file for '${specifier}' imported by ${from}`);
  return found;
}

/**
 * The files reached from `entry` through relative value imports, and the specifiers that are neither relative nor node built-ins
 * (each as `file: specifier`).
 */
function runtimeGraph(entry: string): { visited: string[]; foreign: string[] } {
  const queue = [entry];
  const seen = new Set<string>();
  const foreign: string[] = [];
  for (const file of queue) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of valueSpecifiers(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) queue.push(resolveRelative(file, specifier));
      else if (!isBuiltin(specifier)) foreign.push(`${file}: ${specifier}`);
    }
  }
  return { visited: [...seen], foreign };
}

describe('session-recovery scan load graph', () => {
  it('leaves out import type and export type', () => {
    const source = [
      "import type { A } from 'zod';",
      "export type { B } from 'zod';",
      "import { type C, d } from 'zod';",
      "export * from './x.js';",
    ].join('\n');
    expect(valueSpecifiers(source)).toEqual(['zod', './x.js']);
  });

  it('reads a multi-line import whose comment has an apostrophe and a semicolon', () => {
    const source = ['import {', "  // the host's name; kept", '  shown,', "} from 'zod';"].join('\n');
    expect(valueSpecifiers(source)).toEqual(['zod']);
  });

  it('reaches only relative modules and node built-ins from scan.ts', () => {
    expect(runtimeGraph(SCAN).foreign).toEqual([]);
  });

  it('follows the imports it checks, so the check is not empty', () => {
    const { visited } = runtimeGraph(SCAN);
    expect(visited).toContain(resolve(DIR, 'interruption.ts'));
    expect(visited).toContain(resolve(DIR, '../../../scripts/lib/session-recover.mjs'));
  });
});
