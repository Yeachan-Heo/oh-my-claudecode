// Copyright (c) 2026 Lauren Tan. MIT; see ../lean/ir.ts.
// Source: pstack c6a1d764ee9eb0308ee099e17c04e566c76128b9, skills/statechart/scripts/test/lean-cli.test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { parseFacts } from "../lean/frontends/facts.ts";
import { checkLeanView } from "../lean/frontends/view.ts";
import type { Facts } from "../lean/ir.ts";
import { checkFactsIdentity, checkTree } from "../lean/passes/check.ts";
import { compileLean } from "../lean/pipeline.ts";
import { parseLeanArgs, publishLeanOutput, runLean, sameDirectory } from "../lean/run.ts";
import { approvedToolchain } from "../lean/toolchain.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, "lean-corpus");
const read = (file: string) => fs.readFileSync(file, "utf8");
const fixture = (name = "Clean") => parseFacts(read(path.join(corpus, name, "facts.json")));
const temporary = (check: (dir: string) => void) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-fixture-"));
  try { check(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
};

for (const name of fs.readdirSync(corpus).sort()) {
  test(`pure compiler pinned golden parity: ${name}`, () => {
    const dir = path.join(corpus, name);
    const facts = fixture(name);
    const before = JSON.stringify(facts);
    const output = compileLean(facts);
    assert.equal(output.exit, Number(read(path.join(dir, "expected.exit")).trim()));
    assert.deepEqual([...output.files.keys()].sort(), fs.readdirSync(dir).filter((file) => /\.(?:json|mmd|md)$/.test(file)).sort());
    for (const [file, text] of output.files)
      assert.equal(`${text}\n`, read(path.join(dir, file)), `${name}/${file}`);
    assert.deepEqual(compileLean(facts), output);
    assert.equal(JSON.stringify(facts), before, "compilation mutated compiler facts");
    if (output.exit === 1) {
      assert.doesNotMatch(output.report, /^Clean\./m);
      if (output.files.has("proof.mmd"))
        assert.match(output.files.get("proof.mmd")!, /^ {2}class b\d+ (?:sorry|error|open|restsOn)$/m);
    }
  });
}

test("pure compiler rejects added and removed axiom claims", () => {
  const extra = fixture();
  extra.axioms.push("NotCollected");
  assert.throws(() => compileLean(extra), /Axiom check failed.*missing \[NotCollected\]/);
  const missing = fixture("CustomAxiom");
  missing.axioms = [];
  assert.throws(() => compileLean(missing), /Axiom check failed.*extra/);
});

test("pure compiler validates version, target, declaration identities and safe integer references", () => {
  for (const change of [
    (facts: Facts) => { facts.lean = "v4.32.2"; },
    (facts: Facts) => { facts.target = "Other.main"; },
    (facts: Facts) => { facts.decls.push(facts.decls[0]); },
    (facts: Facts) => { facts.script!.goals[1].id = facts.script!.goals[0].id; },
    (facts: Facts) => { facts.script!.goals[0].hyps = [999999]; },
    (facts: Facts) => { facts.script!.events[0].step = 999999; },
    (facts: Facts) => { facts.script!.roots = []; },
  ]) {
    const facts = fixture(); change(facts);
    assert.throws(() => compileLean(facts), /Facts invariant failed/);
  }
  const facts = fixture();
  assert.throws(() => checkFactsIdentity(facts, { file: "Other/Clean.lean", theorem: "main" }), /file does not match/);
  assert.throws(() => checkFactsIdentity(facts, { file: "Clean.lean", theorem: "Wrong.main" }), /target.*does not match/);
  assert.doesNotThrow(() => checkFactsIdentity(facts, { file: "Clean.lean", theorem: "Clean.main" }));
  const raw = JSON.parse(read(path.join(corpus, "Clean/facts.json")));
  raw.script.goals[0].id = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => parseFacts(JSON.stringify(raw)), /safe integer/);
  const integer = "900719925474099312345678901234567890";
  const hugeStatement = fixture();
  hugeStatement.decls[0].statement = `${integer} = ${integer}`;
  const output = compileLean(hugeStatement);
  assert.ok(output.files.get("facts.json")!.includes(integer));
  assert.ok(output.report.includes(integer));
});

test("proof tree rejects cycles, multiple parents, gone goals and unknown closing steps", () => {
  const script = fixture().script!;
  const root = script.roots[0].goal;
  assert.throws(() => checkTree({ script, tree: {
    roots: script.roots, closes: new Map([[root, { step: script.steps[0].id, opens: [root] }]]), notes: [],
  } }), /cycle/);
  assert.throws(() => checkTree({ script, tree: {
    roots: script.roots, closes: new Map([[root, { step: 999999, opens: [] }]]), notes: [],
  } }), /unknown closing step/);
  const hidden = fixture();
  hidden.script!.goals.push({ id: 999999, target: "hidden unsolved obligation", tag: undefined, hyps: [], final: "open", closedBy: undefined });
  assert.throws(() => compileLean(hidden), /unreachable/);
  const invalid = fixture();
  invalid.script!.events = [];
  assert.throws(() => compileLean(invalid), /has no closing step/);
});

test("views cannot hide targets, tainted helpers or their ancestors", () => {
  for (const name of ["WithSorry", "CustomAxiom", "NativeDecide"]) {
    const facts = fixture(name);
    const output = compileLean(facts);
    assert.equal(output.exit, 1);
    const view = checkLeanView({ lemma: (info: { isTarget: boolean }) => info.isTarget ? undefined : null }, inspect);
    assert.throws(() => compileLean(facts, { view }), /view tried to hide/);
  }
  assert.throws(() => compileLean(fixture(), {
    view: checkLeanView({ lemma: () => null }, inspect),
  }), /target theorem/);
  assert.throws(() => compileLean(fixture(), {
    view: checkLeanView({ branch: () => ({ hide: true, label: "Hidden" }) }, inspect),
  }), /unknown keys/);
});

test("external helper axioms and native code remain findings with visible proof badges", () => {
  const facts = fixture();
  facts.axioms.push("External.custom");
  facts.decls[0].uses.push("External.helper");
  facts.outside.push({ name: "External.helper", kind: "theorem", home: "External", axioms: ["External.custom"] });
  facts.script!.steps[0].names.push("External.helper");
  const output = compileLean(facts);
  assert.equal(output.exit, 1);
  assert.match(output.report, /custom axiom External.custom/);
  assert.match(output.files.get("proof.mmd")!, /Depends on custom axiom/);
  assert.match(compileLean(fixture("NativeDecide")).report, /unchecked native code/);
});

test("open roots without tactic events and source diagnostics never report a closed clean proof", () => {
  const facts = fixture();
  facts.script!.goals = [facts.script!.goals[0]];
  facts.script!.goals[0].final = "open";
  facts.script!.goals[0].closedBy = undefined;
  facts.script!.steps = []; facts.script!.events = [];
  const output = compileLean(facts);
  assert.equal(output.exit, 1);
  assert.match(output.report, /open goals/);
  assert.match(output.files.get("proof.mmd")!, /^ {2}class b\d+ open$/m);
  const diagnostic = fixture();
  diagnostic.messages.push({ severity: "error", at: diagnostic.targetSpan, text: "source diagnostic" });
  const failed = compileLean(diagnostic);
  assert.equal(failed.exit, 1);
  assert.match(failed.report, /source diagnostic/);
});

test("Lean args accept only Lean options and preserve positional theorem identity", () => {
  assert.deepEqual(parseLeanArgs(["Clean.lean", "Clean.main", "--tactics", "--view", "v.mjs", "--out", "out"]), {
    file: "Clean.lean", theorem: "Clean.main", tactics: true, view: "v.mjs", out: "out",
  });
  for (const args of [["Clean.lean"], ["Clean.lean", "a", "b"], ["T.tla", "t"], ["T.lean", "t", "--config", "t.cfg"], ["T.lean", "t", "--out", ""]])
    assert.throws(() => parseLeanArgs(args));
});

test("transactional emitter publishes findings but refuses nonempty directories, links and cancellation", () => {
  temporary((dir) => {
    const output = compileLean(fixture("WithSorry"));
    const out = path.join(dir, "out");
    assert.equal(publishLeanOutput(output, out), out);
    assert.equal(read(path.join(out, "report.md")), `${output.report}\n`);
    assert.throws(() => publishLeanOutput(output, out), /not empty/);
    const empty = path.join(dir, "empty"); fs.mkdirSync(empty);
    publishLeanOutput(output, empty);
    const file = path.join(dir, "file"); fs.writeFileSync(file, "keep");
    assert.throws(() => publishLeanOutput(output, file), /cannot be the output folder/);
    assert.equal(read(file), "keep");
    const link = path.join(dir, "broken"); fs.symlinkSync(path.join(dir, "absent"), link, "junction");
    assert.throws(() => publishLeanOutput(output, link), /cannot be the output folder/);
    const canceled = path.join(dir, "canceled");
    assert.throws(() => publishLeanOutput(output, canceled, AbortSignal.abort()), /canceled/);
    assert.equal(fs.existsSync(canceled), false);
    const unsafe = { ...output, files: new Map([["../escape", "bad"]]) };
    assert.throws(() => publishLeanOutput(unsafe, path.join(dir, "unsafe")), /Unexpected Lean output/);
    assert.equal(fs.existsSync(path.join(dir, "unsafe")), false);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(".statechart-")), []);
  });
});

test("sysroot prefix comparison is canonical but still rejects foreign, relative and missing directories", () => {
  temporary((dir) => {
    const root = path.join(dir, "root");
    fs.mkdirSync(root);
    const canonical = fs.realpathSync(root);
    assert.equal(sameDirectory(canonical, canonical), true);
    assert.equal(sameDirectory(`${canonical}${path.sep}`, canonical), true);
    if (process.platform === "win32") {
      // Official Lean prints the same approved directory with a lower-case
      // drive. Exact string compare rejects it (red); canonical compare must
      // accept it (green).
      const upper = canonical.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
      const lower = canonical.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
      assert.notEqual(upper, lower);
      assert.equal(sameDirectory(upper, lower), true);
    }
    assert.equal(sameDirectory(path.join(dir, "absent"), canonical), false);
    assert.equal(sameDirectory("relative/path", canonical), false);
    // Existing relative spellings must be rejected too: "." resolves to the
    // process cwd, which really exists, so realpath alone would accept it.
    assert.equal(sameDirectory(".", process.cwd()), false);
    assert.equal(sameDirectory(process.cwd(), "."), false);
    const relative = path.relative(process.cwd(), canonical);
    if (relative && !path.isAbsolute(relative)) {
      assert.equal(fs.existsSync(relative) || fs.existsSync(path.resolve(relative)), true);
      assert.equal(sameDirectory(relative, canonical), false);
    }
    const foreign = path.join(dir, "foreign");
    fs.mkdirSync(foreign);
    assert.equal(sameDirectory(foreign, canonical), false);
    assert.equal(sameDirectory(canonical, foreign), false);
  });
});

test("approved sysroot refuses missing Lake and executables linked outside its installation", () => {
  temporary((dir) => {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const exe = (name: string) => path.join(bin, process.platform === "win32" ? `${name}.exe` : name);
    fs.writeFileSync(exe("lean"), "not executed");
    assert.throws(() => approvedToolchain({ LEAN_SYSROOT: dir }), /missing bin\/lake/);
    fs.writeFileSync(exe("lake"), "not executed");
    const approved = approvedToolchain({ LEAN_SYSROOT: dir, LEAN_PATH: "untrusted", LEAN_SRC_PATH: "untrusted", NODE_OPTIONS: "untrusted", ELAN_TOOLCHAIN: "untrusted" });
    assert.equal(approved.lean, fs.realpathSync(exe("lean")));
    assert.equal(approved.lake, fs.realpathSync(exe("lake")));
    assert.equal(approved.env.LEAN_PATH, undefined);
    assert.equal(approved.env.LEAN_SRC_PATH, undefined);
    assert.equal(approved.env.NODE_OPTIONS, undefined);
    const approvedRoot = path.join(dir, "approved");
    fs.mkdirSync(approvedRoot);
    fs.symlinkSync(bin, path.join(approvedRoot, "bin"), "junction");
    assert.throws(() => approvedToolchain({ LEAN_SYSROOT: approvedRoot }), /outside the approved LEAN_SYSROOT/);
  });
});

test("production ignores fixture/extractor environment bypasses and publishes nothing without approved tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-no-replay-"));
  const saved = { ...process.env };
  try {
    const file = path.join(dir, "Clean.lean");
    fs.copyFileSync(path.join(corpus, "Clean/Clean.lean"), file);
    process.env.STATECHART_LEAN_REPLAY = path.join(corpus, "Clean");
    process.env.STATECHART_LEAN_EXTRACT_CMD = path.join(corpus, "Clean/facts.json");
    delete process.env.LEAN_SYSROOT;
    const out = path.join(dir, "out");
    const result = await runLean([file, "main", "--out", out]);
    assert.equal(result.exit, 2);
    if (result.exit === 2) assert.match(result.error, /approved Lean v4\.34\.1/);
    assert.equal(fs.existsSync(out), false);
    assert.throws(() => approvedToolchain({ PATH: saved.PATH }), /approved Lean/);
    fs.writeFileSync(path.join(dir, "lean-toolchain"), "leanprover/lean4:v4.32.2\n");
    const wrongVersion = await runLean([file, "main", "--out", out]);
    assert.equal(wrongVersion.exit, 2);
    if (wrongVersion.exit === 2) assert.match(wrongVersion.error, /Unsupported Lean toolchain/);
    assert.equal(fs.existsSync(out), false);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
