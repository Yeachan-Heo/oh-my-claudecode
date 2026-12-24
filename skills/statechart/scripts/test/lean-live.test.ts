// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-live.test.ts
// Deliberately separate from fixture tests. A missing Lean installation FAILS.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { compileLean } from "../lean/pipeline.ts";
import { extractFacts, extractFactsBatch, runLean, terminateLeanChildren } from "../lean/run.ts";
import { approvedToolchain } from "../lean/toolchain.ts";

const corpus = path.join(path.dirname(fileURLToPath(import.meta.url)), "lean-corpus");
const read = (file: string) => fs.readFileSync(file, "utf8");
const cleanup = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

for (const name of fs.readdirSync(corpus).sort()) {
  test(`strict live Lean v4.34.1 compiler and pinned corpus parity: ${name}`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `omc-lean-live-${name}-`));
    try {
      const dir = path.join(corpus, name);
      const file = path.join(tmp, `${name}.lean`);
      fs.copyFileSync(path.join(dir, `${name}.lean`), file);
      const out = path.join(tmp, "out");
      const result = await runLean([file, "main", "--out", out]);
      assert.equal(result.exit, Number(read(path.join(dir, "expected.exit"))),
        result.exit === 2 ? result.error : name);
      for (const golden of ["report.md", "lemmas.mmd", "proof.mmd", "facts.json"]) {
        const expected = path.join(dir, golden);
        if (fs.existsSync(expected)) assert.equal(read(path.join(out, golden)), read(expected));
        else assert.equal(fs.existsSync(path.join(out, golden)), false);
      }
    } finally { cleanup(tmp); }
  });
}

test("strict live compiler preserves sorry, custom helper, native_decide, open-goal and source-error findings", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-trust-live-"));
  try {
    const file = path.join(tmp, "Trust.lean");
    fs.writeFileSync(file, [
      "axiom customAx : True",
      "def customHelper : True := customAx",
      "theorem custom : True := by exact customHelper",
      "theorem gap : True := by sorry",
      "theorem usesGap : True := by exact gap",
      "theorem native : 1 + 1 = 2 := by native_decide",
      "theorem broken : False := by exact 1",
      "theorem openGoal : True := by skip",
      "theorem clean : True := by trivial",
      '#eval IO.println "untrusted stdout is not facts"',
      "#print clean", "",
    ].join("\n"));
    const facts = await extractFactsBatch({
      file, theorems: ["custom", "usesGap", "native", "broken", "openGoal", "clean"],
    });
    for (const fact of facts.slice(0, 5)) {
      const out = compileLean(fact);
      assert.equal(out.exit, 1, fact.target);
      assert.doesNotMatch(out.report, /^Clean\./m);
      assert.match(out.files.get("proof.mmd")!, /^ {2}class b\d+ (?:sorry|error|open|restsOn)$/m);
    }
    assert.match(compileLean(facts[0]).report, /custom axiom customAx/);
    assert.match(compileLean(facts[2]).report, /unchecked native code/);
    assert.ok(facts[3].messages.some((message) => message.severity === "error"));
    assert.equal(compileLean(facts[5]).exit, 0);
  } finally { cleanup(tmp); }
});

test("strict live compiler rejects unsafe declarations and non-theorem targets", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-target-live-"));
  try {
    const file = path.join(tmp, "Unsafe.lean");
    fs.writeFileSync(file, "unsafe def bad : False := bad\nstructure Box where\n  x : Nat\n");
    await assert.rejects(() => extractFacts({ file, theorem: "bad" }), /unsafe declaration/);
    await assert.rejects(() => extractFacts({ file, theorem: "Box" }), /not a theorem/);
  } finally { cleanup(tmp); }
});

test("strict live check cancels and awaits a real Lean extractor without publishing output", { timeout: 20_000 }, async () => {
  approvedToolchain();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-cancel-live-"));
  const controller = new AbortController();
  let pending: ReturnType<typeof runLean> | undefined;
  try {
    const marker = path.join(tmp, "extractor.started");
    const file = path.join(tmp, "Slow.lean");
    fs.writeFileSync(file, [
      `#eval do\n  IO.FS.writeFile ${JSON.stringify(marker.replaceAll("\\", "/"))} "started"\n  IO.sleep 60000`,
      "theorem main : True := by trivial", "",
    ].join("\n"));
    const out = path.join(tmp, "out");
    pending = runLean([file, "main", "--out", out], { signal: controller.signal });
    let settled = false;
    void pending.then(() => { settled = true; });
    for (let i = 0; i < 200 && !settled && !fs.existsSync(marker); i++) await sleep(50);
    assert.equal(fs.existsSync(marker), true, "the actual Lean extractor never reached the source evaluation");
    controller.abort();
    const result = await pending;
    assert.equal(result.exit, 2);
    if (result.exit === 2) assert.match(result.error, /canceled/);
    await terminateLeanChildren();
    assert.equal(fs.existsSync(out), false);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ["Slow.lean", "extractor.started"]);
  } finally {
    controller.abort();
    if (pending) await pending;
    await terminateLeanChildren();
    cleanup(tmp);
  }
});
