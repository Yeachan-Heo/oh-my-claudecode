import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

/**
 * Finds every write to the status of an UltragoalItem in the production sources, with the TypeScript
 * type checker: assignments `x.status = ...` and `x['status'] = ...` where x is an UltragoalItem,
 * destructuring assignments `({ status: x.status } = ...)`, `Object.assign(x, ...)` with a source that
 * has a status, object literals that set `status` (by name or by shorthand) and are typed UltragoalItem
 * or spread one, and spreads of a patch whose `status` is optional (a Partial of UltragoalItem).
 * Used by the drift guard; it is not part of the CLI.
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

/** The repo's own compiler options (target, lib, module resolution) as the build uses them; only emit is off. */
function repoCompilerOptions(cwd: string): ts.CompilerOptions {
  const config = ts.readConfigFile(join(cwd, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, cwd);
  return { ...parsed.options, noEmit: true };
}

/** The receiver and the name node of `x.status` or `x['status']`. */
interface StatusAccess {
  receiver: ts.Expression;
  name: ts.Node;
}

function statusAccess(node: ts.Node): StatusAccess | undefined {
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'status') {
    return { receiver: node.expression, name: node.name };
  }
  if (ts.isElementAccessExpression(node)
    && ts.isStringLiteralLike(node.argumentExpression)
    && node.argumentExpression.text === 'status') {
    return { receiver: node.expression, name: node.argumentExpression };
  }
  return undefined;
}

function isObjectAssign(node: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === 'Object'
    && node.name.text === 'assign';
}

/** The `status: value` or the `status` shorthand of an object literal. */
function statusProperty(literal: ts.ObjectLiteralExpression): ts.PropertyAssignment | ts.ShorthandPropertyAssignment | undefined {
  return literal.properties.find((property): property is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
    (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
    && propertyNameText(property.name) === 'status');
}

function isUltragoalItemDeclaration(declaration: ts.Declaration): boolean {
  return toPosix(declaration.getSourceFile().fileName).endsWith(TARGET_DECLARATION)
    && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === TARGET_TYPE;
}

/** A spread that may set the status: its `status` is optional and declared by UltragoalItem, as in a Partial of it. */
function isStatusPatch(checker: ts.TypeChecker, expression: ts.Expression): boolean {
  const status = checker.getTypeAtLocation(expression).getProperty('status');
  return status !== undefined
    && (status.flags & ts.SymbolFlags.Optional) !== 0
    && (status.declarations ?? []).some(isUltragoalItemDeclaration);
}

export function findUltragoalStatusWriters(options: FindStatusWritersOptions): StatusWriter[] {
  const cwd = resolve(options.cwd);
  const overlay = new Map<string, string>(
    Object.entries(options.overlay ?? {}).map(([file, text]): [string, string] => [toPosix(join(cwd, file)), text]),
  );
  const rootNames = options.files.map((file) => toPosix(join(cwd, file)));
  const compilerOptions = repoCompilerOptions(cwd);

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
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const access = statusAccess(node.left);
        if (access && isUltragoalItem(checker, checker.getTypeAtLocation(access.receiver))) record(access.name);
        if (ts.isObjectLiteralExpression(node.left)) {
          for (const property of node.left.properties) {
            const target = ts.isPropertyAssignment(property) ? statusAccess(property.initializer) : undefined;
            if (target && isUltragoalItem(checker, checker.getTypeAtLocation(target.receiver))) record(target.name);
          }
        }
      }
      if (ts.isCallExpression(node) && isObjectAssign(node.expression)) {
        const [target, ...sources] = node.arguments;
        if (target
          && isUltragoalItem(checker, checker.getTypeAtLocation(target))
          && sources.some((source) => checker.getTypeAtLocation(source).getProperty('status') !== undefined)) {
          record(node);
        }
      }
      if (ts.isObjectLiteralExpression(node)) {
        const status = statusProperty(node);
        if (status) {
          const contextual = checker.getContextualType(node) ?? checker.getTypeAtLocation(node);
          const spreadsItem = node.properties.some((property) =>
            ts.isSpreadAssignment(property) && isUltragoalItem(checker, checker.getTypeAtLocation(property.expression)));
          if (isUltragoalItem(checker, contextual) || spreadsItem) record(status.name);
        }
        for (const property of node.properties) {
          if (ts.isSpreadAssignment(property) && isStatusPatch(checker, property.expression)) record(property);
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

/** The Stop hook script that writes the Ralph state. It is plain JavaScript, so its writes are matched by name. */
export const RALPH_STATE_FILE = 'scripts/persistent-mode.mjs';

/** Whether the node is `ralph.<member>`. */
function isRalphMember(node: ts.Node, member: string): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === member
    && ts.isIdentifier(node.expression) && node.expression.text === 'ralph';
}

/** A write to the Ralph state. `persists` marks `writeJsonFile(ralph.path, ...)`, the write that puts the state on disk. */
export interface RalphStateWriter extends StatusWriter {
  persists: boolean;
}

/**
 * Finds every write to the Ralph state in the Stop hook script: `ralph.state.<name> = ...`, `ralph.state = ...`
 * and `writeJsonFile(ralph.path, ...)`. Syntactic, not typed: the receiver is matched by the name `ralph`.
 * `text` defaults to the file on disk; a probe passes a modified copy.
 */
export function findRalphStateWriters(cwd: string, text = readFileSync(join(cwd, RALPH_STATE_FILE), 'utf-8')): RalphStateWriter[] {
  const sourceFile = ts.createSourceFile(RALPH_STATE_FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const writers: RalphStateWriter[] = [];
  const record = (node: ts.Node, persists: boolean): void => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    writers.push({ file: RALPH_STATE_FILE, line, fn: enclosingFunctionName(node), persists });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left)
      && (isRalphMember(node.left, 'state') || isRalphMember(node.left.expression, 'state'))) {
      record(node.left, false);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'writeJsonFile') {
      const [path] = node.arguments;
      if (path && isRalphMember(path, 'path')) record(node, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return writers;
}
