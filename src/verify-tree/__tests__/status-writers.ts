import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

/**
 * Finds every write to the status of an UltragoalItem in the production sources, with the TypeScript
 * type checker: assignments `x.status = ...` where x is an UltragoalItem, and object literals typed
 * UltragoalItem that set `status`. Used by the drift guard; it is not part of the CLI.
 */

export interface StatusWriter {
  /** Repo-relative path with forward slashes. */
  file: string;
  /** 1-based line of the write. */
  line: number;
  /** Nearest named enclosing function, or `<module>`. */
  fn: string;
}

export interface FindStatusWritersOptions {
  cwd: string;
  /** Repo-relative paths of the production files to scan. */
  files: string[];
  /** Repo-relative path to source text: scans a modified copy of a file instead of the file on disk. */
  overlay?: Record<string, string>;
}

const TARGET_TYPE = 'UltragoalItem';
const TARGET_DECLARATION = 'src/ultragoal/artifacts.ts';

function toPosix(path: string): string {
  return path.replace(/\\/g, '/');
}

function isUltragoalItem(checker: ts.TypeChecker, type: ts.Type): boolean {
  const nonNull = checker.getNonNullableType(type);
  const members = nonNull.isUnion() ? nonNull.types : [nonNull];
  return members.some((member) => {
    const symbol = member.getSymbol();
    return symbol?.getName() === TARGET_TYPE
      && (symbol.declarations ?? []).some((declaration) =>
        toPosix(declaration.getSourceFile().fileName).endsWith(TARGET_DECLARATION));
  });
}

function enclosingFunctionName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) {
      return current.name.getText();
    }
    if ((ts.isFunctionExpression(current) || ts.isArrowFunction(current))
      && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
      return current.parent.name.text;
    }
  }
  return '<module>';
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

export function findUltragoalStatusWriters(options: FindStatusWritersOptions): StatusWriter[] {
  const cwd = resolve(options.cwd);
  const overlay = new Map<string, string>(
    Object.entries(options.overlay ?? {}).map(([file, text]): [string, string] => [toPosix(join(cwd, file)), text]),
  );
  const rootNames = options.files.map((file) => toPosix(join(cwd, file)));
  const compilerOptions: ts.CompilerOptions = { noEmit: true, skipLibCheck: true, types: [], allowJs: false };

  const host = ts.createCompilerHost(compilerOptions);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (file) => overlay.get(toPosix(file)) ?? readFile(file);
  host.fileExists = (file) => overlay.has(toPosix(file)) || fileExists(file);

  const program = ts.createProgram({ rootNames, options: compilerOptions, host });
  const checker = program.getTypeChecker();
  const writers: StatusWriter[] = [];

  for (const rootName of rootNames) {
    const sourceFile = program.getSourceFile(rootName);
    if (!sourceFile) throw new Error(`file is not part of the program: ${rootName}`);
    const file = toPosix(relative(cwd, rootName));
    const record = (name: ts.Node): void => {
      const line = sourceFile.getLineAndCharacterOfPosition(name.getStart(sourceFile)).line + 1;
      writers.push({ file, line, fn: enclosingFunctionName(name) });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left)
        && node.left.name.text === 'status'
        && isUltragoalItem(checker, checker.getTypeAtLocation(node.left.expression))) {
        record(node.left.name);
      }
      if (ts.isObjectLiteralExpression(node)) {
        const status = node.properties.find((property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property) && propertyNameText(property.name) === 'status');
        if (status) {
          const contextual = checker.getContextualType(node) ?? checker.getTypeAtLocation(node);
          if (isUltragoalItem(checker, contextual)) record(status.name);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return writers;
}

/** Throws at the first status writer that no owner names as `<file>#<function>`. */
export function assertOwned(writers: readonly StatusWriter[], owners: ReadonlySet<string>): void {
  for (const writer of writers) {
    if (!owners.has(`${writer.file}#${writer.fn}`)) {
      throw new Error(`unowned status writer at ${writer.file}:${writer.line}`);
    }
  }
}

/** Repo-relative production sources under src/: no tests, no declarations, no __tests__ folders. */
export function productionSourceFiles(cwd: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__tests__') walk(path);
        continue;
      }
      if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !/\.(test|spec)\.ts$/.test(entry.name)) {
        files.push(toPosix(relative(cwd, path)));
      }
    }
  };
  walk(join(cwd, 'src'));
  return files.sort();
}
