import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFacts } from "../../skills/statechart/scripts/lean/frontends/facts.ts";
import { type Decl, type Facts, formatDoubt } from "../../skills/statechart/scripts/lean/ir.ts";
import { contract } from "../../skills/statechart/scripts/lean/passes/contract.ts";
import { analyzeTrust } from "../../skills/statechart/scripts/lean/passes/trust.ts";
import { compileLean } from "../../skills/statechart/scripts/lean/pipeline.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const lean = path.join(root, "skills/statechart/scripts/lean");
const tests = path.join(root, "skills/statechart/scripts/test");
const sourceModules = [
  "Extract.lean", "backends/lemma-chart.ts", "backends/mermaid.ts", "backends/proof-chart.ts",
  "backends/report.ts", "frontends/facts.ts", "frontends/view.ts", "ir.ts",
  "passes/attribute.ts", "passes/blocks.ts", "passes/budget.ts", "passes/check.ts", "passes/contract.ts",
  "passes/fold.ts", "passes/inline.ts", "passes/mark.ts", "passes/reduce.ts", "passes/trust.ts",
  "passes/view-lemmas.ts", "pipeline.ts", "run.ts", "toolchain.ts",
].sort();
const list = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? list(path.join(dir, entry.name)).map((file) => `${entry.name}/${file}`) : [entry.name]);

test("B4 trust keeps compiler identity distinct from private gap display names", () => {
  const first = "_private.M.0.M.helper";
  const second = "_private.M.1.M.helper";
  const decl = (name: string, overrides: Partial<Decl> = {}): Decl => ({
    name, userName: name, kind: "theorem", visible: true, isUserDef: false,
    module: "M", line: 1, doc: undefined, statement: "True", group: [], uses: [], sorries: [],
    ...overrides,
  });
  for (const visible of [true, false]) {
    for (const synthetic of [true, false]) {
      for (const at of [{ line: 5, column: 2 }, undefined]) {
        const sorry = { synthetic, at };
        const facts: Facts = {
          format: 1, lean: "v4.34.1", file: "M.lean", module: "M", package: undefined,
          target: "M.main", targetSpan: { line: 1, column: 0, endLine: 10, endColumn: 0 },
          axioms: ["sorryAx"], outside: [], script: undefined, messages: [],
          decls: [
            decl("M.main", { uses: ["M.left", "M.right"] }),
            decl("M.left", { uses: [first, second, first] }),
            decl("M.right", { uses: [first, second] }),
            ...[first, second].map((name) => decl(name, {
              userName: "M.helper", visible, isUserDef: true, sorries: [sorry, sorry],
            })),
          ],
        };
        const trust = analyzeTrust(contract(facts));
        const doubts = trust.below.get(facts.target)!;
        assert.equal(doubts.length, 2);
        assert.equal(trust.paths.length, 2);
        assert.deepEqual(doubts.map((d) => {
          assert.ok(d.kind === "sorry" || d.kind === "error");
          assert.equal(d.kind, synthetic ? "error" : "sorry");
          assert.equal(d.in, "M.helper");
          assert.deepEqual(d.at, at);
          assert.doesNotMatch(formatDoubt(d), /_private/);
          return d.origin;
        }), [first, second]);
        for (const name of ["M.left", "M.right"]) {
          assert.equal(trust.below.get(name)?.length, 2);
        }
      }
    }
  }
});

test("B4 has all 22 native production modules with frozen source credit and no extraction/install bypass", () => {
  const modules = list(lean).filter((file) => /\.(?:ts|lean)$/.test(file)).sort();
  assert.equal(modules.length, 22);
  assert.deepEqual(modules, sourceModules);
  for (const module of modules) {
    const text = fs.readFileSync(path.join(lean, module), "utf8");
    assert.match(text, /Copyright \(c\) 2026 Lauren Tan/);
    assert.ok(text.includes(`Source: skills/statechart/scripts/lean/${module}`));
    assert.ok(text.includes("c6a1d764ee9eb0308ee099e17c04e566c76128b9"));
    assert.doesNotMatch(text, /STATECHART_LEAN_(?:REPLAY|EXTRACT_CMD)|miseLeanTool|mise install|elan|https?:\/\/|plugins\/cache|import\.meta\.dirname/);
  }
});

test("B4 deterministic emitter matches actual pinned corpus bytes for all ten cases", () => {
  const corpus = path.join(tests, "lean-corpus");
  const cases = fs.readdirSync(corpus).sort();
  assert.equal(cases.length, 10);
  const files = list(corpus).sort();
  assert.equal(files.length, 59);
  // Digest measured from the actual frozen corpus at the credited source pin.
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(`${file}\0`); digest.update(fs.readFileSync(path.join(corpus, file))); digest.update("\0");
  }
  assert.equal(digest.digest("hex"), "eed9052d1b76214f76bb4e816ac6a6f117335f492c9077b1904dcc2ac9600020");
  for (const name of cases) {
    const dir = path.join(corpus, name);
    const output = compileLean(parseFacts(fs.readFileSync(path.join(dir, "facts.json"), "utf8")));
    assert.equal(output.exit, Number(fs.readFileSync(path.join(dir, "expected.exit"), "utf8")));
    for (const [file, text] of output.files)
      assert.equal(`${text}\n`, fs.readFileSync(path.join(dir, file), "utf8"), `${name}/${file}`);
  }
});

test("B4 native deterministic behavior suite runs without Lean or network", { timeout: 120_000 }, async () => {
  const files = fs.readdirSync(tests).filter((file) => /^lean.*\.test\.ts$/.test(file) && file !== "lean-live.test.ts").sort();
  assert.equal(files.length, 6);
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, LEAN_SYSROOT: "" };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-reporter=tap", ...files.map((file) => path.join(tests, file))], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /fail 0/);
  assert.match(result.output, /skipped 0/);
});
