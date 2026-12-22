/**
 * Inventory of OMC_* environment variables (issue P08 PR18).
 *
 * tests/fixtures/omc-env-inventory.json lists every OMC_* variable that
 * production code under src/ reads: literal `process.env.OMC_*` /
 * `process.env['OMC_*']` reads (including local aliases, defaulted
 * bindings and literal arguments to local environment readers), and keys
 * from constants and iterated literal lists. Each entry is classed `public` or
 * `internal`.
 *
 * The test fails when production code reads a variable that the inventory
 * does not list (the new read must be added and classed), and when the
 * inventory lists a variable that no production file names any more.
 *
 * Limit: a name built at run time (for example `OMC_${x}`) is not found by
 * the scan. Such a read needs a literal name in the inventory's source to be
 * covered.
 *
 * Rollback boundary: delete this file and tests/fixtures/omc-env-inventory.json
 * — no runtime change.
 */

import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { describe, it, expect } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const SRC_DIR = join(REPO_ROOT, "src");
const INVENTORY_PATH = join(REPO_ROOT, "tests", "fixtures", "omc-env-inventory.json");

const ENV_NAME = /^OMC_[A-Z0-9_]+$/;

interface InventoryEntry {
  name: string;
  class: "public" | "internal";
}

interface Inventory {
  about: string;
  variables: InventoryEntry[];
}

function productionSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : productionSourceFiles(path);
    }
    if (entry.name.includes(".test.")) return [];
    return /\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) ? [path] : [];
  });
}

function environmentReads(program: ts.Program): Set<string> {
  // Resolve the binding rather than treating every object named env as process.env.
  const checker = program.getTypeChecker();
  const names = new Set<string>();
  const keyParameters = new Set<ts.ParameterDeclaration>();
  const calls: ts.CallExpression[] = [];

  function isEnvironment(expr: ts.Expression): boolean {
    if (ts.isIdentifier(expr)) {
      const binding = checker.getSymbolAtLocation(expr)?.valueDeclaration;
      if (binding && ts.isParameter(binding) && binding.type?.getText() === "NodeJS.ProcessEnv") return true;
      if (!binding || !(ts.isParameter(binding) || ts.isVariableDeclaration(binding) || ts.isBindingElement(binding))
          || !binding.initializer) return false;
      expr = binding.initializer;
    }
    // A fallback such as `options.env ?? process.env` reads the environment when either side does.
    if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return isEnvironment(expr.left) || isEnvironment(expr.right);
    }
    return ts.isPropertyAccessExpression(expr) && expr.name.text === "env"
      && ts.isIdentifier(expr.expression) && expr.expression.text === "process";
  }

  function initializer(expr: ts.Expression): ts.Expression {
    if (ts.isIdentifier(expr)) {
      let symbol = checker.getSymbolAtLocation(expr);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const decl = symbol?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) expr = decl.initializer;
    }
    while (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression;
    return expr;
  }

  function addLiteral(expr: ts.Expression): void {
    const value = initializer(expr);
    if (ts.isStringLiteralLike(value) && ENV_NAME.test(value.text)) names.add(value.text);
  }

  function addList(expr: ts.Expression): void {
    const list = initializer(expr);
    if (ts.isArrayLiteralExpression(list)) list.elements.forEach(addLiteral);
  }

  function addKey(expr: ts.Expression): void {
    addLiteral(expr);
    if (!ts.isIdentifier(expr)) return;
    const key = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (!key) return;
    if (ts.isVariableDeclaration(key) && ts.isVariableDeclarationList(key.parent)
        && ts.isForOfStatement(key.parent.parent)) {
      addList(key.parent.parent.expression);
    }
    if (!ts.isParameter(key)) return;
    keyParameters.add(key);
    const fn = key.parent;
    const call = fn.parent;
    if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0] === key
        && ts.isCallExpression(call) && call.arguments[0] === fn && ts.isPropertyAccessExpression(call.expression)
        && /^(forEach|map|flatMap|filter|find|some|every)$/.test(call.expression.name.text)) {
      addList(call.expression.expression);
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
        && node.initializer && isEnvironment(node.initializer)) {
      for (const element of node.name.elements) {
        if (element.dotDotDotToken) continue;
        const key = element.propertyName ?? element.name;
        if (ts.isComputedPropertyName(key)) addKey(key.expression);
        else if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && ENV_NAME.test(key.text)) names.add(key.text);
      }
    }
    // Preserve literal reads in embedded Node scripts passed to node -e.
    if (ts.isTemplateExpression(node) && ts.isVariableDeclaration(node.parent)
        && /script$/i.test(node.parent.name.getText())) {
      for (const match of node.getText().matchAll(/process\.env\.(OMC_[A-Z0-9_]+)/g)) names.add(match[1]);
    }
    if (ts.isCallExpression(node) && node.arguments.some(arg => ts.isIdentifier(arg) || ts.isStringLiteralLike(arg))) {
      calls.push(node);
    }
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && isEnvironment(node.expression) && !ts.isDeleteExpression(parent)
        && !(ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
      if (ts.isElementAccessExpression(node)) addKey(node.argumentExpression);
      else if (ENV_NAME.test(node.name.text)) names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  }
  program.getSourceFiles().forEach(visit);
  // Match after traversal so calls before a helper declaration count too.
  for (const call of calls) {
    const parameters = checker.getResolvedSignature(call)?.declaration?.parameters;
    call.arguments.forEach((arg, index) => {
      const param = parameters?.[index];
      if (param && ts.isParameter(param) && keyParameters.has(param)) addLiteral(arg);
    });
  }
  return names;
}

function namesReadByProduction(): Set<string> {
  const candidates: string[] = [];
  for (const file of productionSourceFiles(SRC_DIR)) {
    const text = readFileSync(file, "utf-8");
    if (/OMC_|process\s*\.\s*env|NodeJS\.ProcessEnv/.test(text)) candidates.push(file);
  }
  const program = ts.createProgram(candidates, {
    allowJs: true, noLib: true, noResolve: true, types: [],
  });
  return environmentReads(program);
}

describe("OMC_* environment variable inventory", () => {
  const inventory = JSON.parse(readFileSync(INVENTORY_PATH, "utf-8")) as Inventory;
  const listed = inventory.variables.map((entry) => entry.name);
  const read = namesReadByProduction();

  it("tracks literal reads through defaulted parameters but not shadowed bindings", () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      function read(settings: NodeJS.ProcessEnv = process.env) {
        const other = (settings) => settings.OMC_UNRELATED;
        return [settings.OMC_DOT, settings['OMC_BRACKET'], settings[key]];
      }
    `;
    const program = ts.createProgram(["example.ts"], options, host);
    expect(environmentReads(program)).toEqual(new Set(["OMC_DOT", "OMC_BRACKET"]));
  });

  it("tracks local aliases and only helper arguments used as environment keys", () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      const local = process.env;
      const values = [local.OMC_LOCAL, local['OMC_INDEX']];
      read("OMC_FALLBACK", "OMC_KEY");
      function read(fallback, key) { return process.env[key] ?? fallback; }
      function other(local, read) { return local.OMC_OTHER ?? read("OMC_UNUSED", "OMC_SHADOW"); }
    `;
    const program = ts.createProgram(["example.ts"], options, host);
    expect(environmentReads(program)).toEqual(new Set(["OMC_LOCAL", "OMC_INDEX", "OMC_KEY"]));
  });

  it("tracks a fallback alias of the environment", () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      function read(settings: NodeJS.ProcessEnv | undefined) {
        const env = settings ?? process.env;
        return env.OMC_FALLBACK_ALIAS;
      }
    `;
    const program = ts.createProgram(["example.ts"], options, host);
    expect(environmentReads(program)).toEqual(new Set(["OMC_FALLBACK_ALIAS"]));
  });

  it("resolves default bindings and iterated keys only at read sites", () => {
    const options = { noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.readFile = () => `
      const keys = ["OMC_LOOP", "OTHER"] as const;
      const key = "OMC_CONSTANT", output = "OMC_OUTPUT";
      function read({ env = process.env }) {
        for (const k of keys) console.log(env[k]);
        ["OMC_CALLBACK"].map(k => env[k]);
        env[output] = env[key];
        process.env.OMC_WRITE = env.OMC_DEFAULT;
        return { ["OMC_CHILD"]: true };
      }
    `;
    const program = ts.createProgram(["example.ts"], options, host);
    expect(environmentReads(program)).toEqual(new Set(["OMC_LOOP", "OMC_CALLBACK", "OMC_CONSTANT", "OMC_DEFAULT"]));
  });

  it("scans a non-trivial set of production files", () => {
    expect(read.size).toBeGreaterThan(100);
  });

  it("lists every OMC_* variable that production code reads", () => {
    const unlisted = [...read].filter((name) => !listed.includes(name));
    expect(
      unlisted,
      `OMC_* variables read by src/ but missing from ${INVENTORY_PATH}: add each one with a class`,
    ).toEqual([]);
  });

  it("lists no OMC_* variable that production code no longer names", () => {
    const stale = listed.filter((name) => !read.has(name));
    expect(
      stale,
      `inventory entries no longer read by src/: remove them from ${INVENTORY_PATH}`,
    ).toEqual([]);
  });

  it("names each variable once and classes it public or internal", () => {
    expect(new Set(listed).size).toBe(listed.length);
    for (const entry of inventory.variables) {
      expect(["public", "internal"], entry.name).toContain(entry.class);
    }
  });
});
