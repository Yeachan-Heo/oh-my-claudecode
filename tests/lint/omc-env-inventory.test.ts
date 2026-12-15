/**
 * Inventory of OMC_* environment variables (issue P08 PR18).
 *
 * tests/fixtures/omc-env-inventory.json lists every OMC_* variable that
 * production code under src/ reads: literal `process.env.OMC_*` /
 * `process.env['OMC_*']` reads (including local aliases, defaulted
 * parameters and literal arguments to local environment readers), and names held in OMC_* constants that are
 * read through `process.env[CONSTANT]`. Each entry is classed `public` or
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

const LITERAL_READ = /process\.env(?:\.|\[\s*['"])(OMC_[A-Z0-9_]+)/g;
const CONSTANT_NAME = /\b(?:const|let)\s+\w+\s*=\s*['"](OMC_[A-Z0-9_]+)['"]/g;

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

function namesIn(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

function indirectEnvironmentReads(program: ts.Program): Set<string> {
  // Resolve the binding rather than treating every object named env as process.env.
  const checker = program.getTypeChecker();
  const names = new Set<string>();
  const keyParameters = new Set<ts.ParameterDeclaration>();
  const calls: ts.CallExpression[] = [];

  function isEnvironment(expr: ts.Expression): boolean {
    if (ts.isIdentifier(expr)) {
      const binding = checker.getSymbolAtLocation(expr)?.valueDeclaration;
      if (!binding || !(ts.isParameter(binding) || ts.isVariableDeclaration(binding))
          || !binding.initializer) return false;
      expr = binding.initializer;
    }
    return ts.isPropertyAccessExpression(expr) && expr.name.text === "env"
      && ts.isIdentifier(expr.expression) && expr.expression.text === "process";
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.arguments.some(arg =>
      ts.isStringLiteralLike(arg) && /^OMC_[A-Z0-9_]+$/.test(arg.text))) {
      calls.push(node);
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.argumentExpression)
        && isEnvironment(node.expression)) {
      const key = checker.getSymbolAtLocation(node.argumentExpression)?.valueDeclaration;
      if (key && ts.isParameter(key)) keyParameters.add(key);
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
        && ts.isIdentifier(node.expression)) {
      const name = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
      if (name && /^OMC_[A-Z0-9_]+$/.test(name) && isEnvironment(node.expression)) names.add(name);
    }
    ts.forEachChild(node, visit);
  }
  program.getSourceFiles().forEach(visit);
  // Match after traversal so calls before a helper declaration count too.
  for (const call of calls) {
    const parameters = checker.getResolvedSignature(call)?.declaration?.parameters;
    call.arguments.forEach((arg, index) => {
      const param = parameters?.[index];
      if (param && ts.isParameter(param) && keyParameters.has(param)
          && ts.isStringLiteralLike(arg) && /^OMC_[A-Z0-9_]+$/.test(arg.text)) names.add(arg.text);
    });
  }
  return names;
}

function namesReadByProduction(): Set<string> {
  const names = new Set<string>();
  const candidates: string[] = [];
  for (const file of productionSourceFiles(SRC_DIR)) {
    const text = readFileSync(file, "utf-8");
    if (text.includes("OMC_") && /process\s*\.\s*env/.test(text)) candidates.push(file);
    for (const name of namesIn(text, LITERAL_READ)) names.add(name);
    for (const name of namesIn(text, CONSTANT_NAME)) names.add(name);
  }
  const program = ts.createProgram(candidates, {
    allowJs: true, noLib: true, noResolve: true, types: [],
  });
  for (const name of indirectEnvironmentReads(program)) names.add(name);
  return names;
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
    expect(indirectEnvironmentReads(program)).toEqual(new Set(["OMC_DOT", "OMC_BRACKET"]));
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
    expect(indirectEnvironmentReads(program)).toEqual(new Set(["OMC_LOCAL", "OMC_INDEX", "OMC_KEY"]));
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
