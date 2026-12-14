/**
 * Inventory of OMC_* environment variables (issue P08 PR18).
 *
 * tests/fixtures/omc-env-inventory.json lists every OMC_* variable that
 * production code under src/ reads: literal `process.env.OMC_*` /
 * `process.env['OMC_*']` reads, and names held in OMC_* constants that are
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

function namesReadByProduction(): Set<string> {
  const names = new Set<string>();
  for (const file of productionSourceFiles(SRC_DIR)) {
    const text = readFileSync(file, "utf-8");
    for (const name of namesIn(text, LITERAL_READ)) names.add(name);
    for (const name of namesIn(text, CONSTANT_NAME)) names.add(name);
  }
  return names;
}

describe("OMC_* environment variable inventory", () => {
  const inventory = JSON.parse(readFileSync(INVENTORY_PATH, "utf-8")) as Inventory;
  const listed = inventory.variables.map((entry) => entry.name);
  const read = namesReadByProduction();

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
