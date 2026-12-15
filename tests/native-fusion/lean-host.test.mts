import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFacts } from "../../skills/statechart/scripts/lean/frontends/facts.ts";
import { compileLean } from "../../skills/statechart/scripts/lean/pipeline.ts";
import { stageOutput } from "../../skills/statechart/scripts/worker.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scripts = path.join(root, "skills/statechart/scripts");
const corpus = path.join(scripts, "test/corpus");
const leanCorpus = path.join(scripts, "test/lean-corpus");
const runtime = ["--disable-warning=ExperimentalWarning", "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href];
const read = (file: string) => fs.readFileSync(file, "utf8");
const cleanup = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
const env = (extra: NodeJS.ProcessEnv = {}) => {
  const values: NodeJS.ProcessEnv = { ...process.env, LEAN_SYSROOT: "", ...extra };
  delete values.NODE_TEST_CONTEXT;
  return values;
};
const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(
  process.execPath, [...runtime, path.join(scripts, "statechart.ts"), ...args],
  { cwd: root, env: env(extra), encoding: "utf8", timeout: 30_000 },
);
const temporary = async (fn: (dir: string) => unknown | Promise<unknown>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-host-"));
  try { await fn(dir); } finally { cleanup(dir); }
};

if (process.env.STATECHART_LEAN_LIVE === "1") {
  test("strict live native host publishes Lean clean and finding outputs through its own worker", { timeout: 180_000 }, async () => {
    await temporary((dir) => {
      for (const name of fs.readdirSync(leanCorpus).sort()) {
        const source = path.join(leanCorpus, name);
        const file = path.join(dir, `${name}.lean`);
        fs.copyFileSync(path.join(source, `${name}.lean`), file);
        const out = path.join(dir, `${name}-out`);
        fs.mkdirSync(out);
        const result = cli([file, "main", "--out", out], { LEAN_SYSROOT: process.env.LEAN_SYSROOT });
        assert.equal(result.status, Number(read(path.join(source, "expected.exit"))), result.stderr);
        assert.equal(result.stderr, "");
        assert.match(result.stdout, /Wrote /);
        for (const golden of ["report.md", "facts.json", "lemmas.mmd", "proof.mmd"]) {
          const expected = path.join(source, golden);
          if (fs.existsSync(expected)) assert.equal(read(path.join(out, golden)), read(expected));
          else assert.equal(fs.existsSync(path.join(out, golden)), false);
        }
      }
    });
  });
}

for (const name of fs.readdirSync(leanCorpus).sort()) {
  test(`worker stages complete UTF-8 strings and one newline for compiled Lean facts: ${name}`, async () => {
    await temporary((dir) => {
      const source = path.join(leanCorpus, name);
      const output = compileLean(parseFacts(read(path.join(source, "facts.json"))));
      stageOutput(dir, output.files);
      assert.equal(output.exit, Number(read(path.join(source, "expected.exit"))));
      const done = path.join(dir, "done");
      assert.deepEqual(fs.readdirSync(dir), ["done"]);
      assert.deepEqual(fs.readdirSync(done).sort(), [...output.files.keys()].sort());
      for (const [file, text] of output.files) {
        assert.equal(read(path.join(done, file)), `${text}\n`, file);
        assert.equal(read(path.join(done, file)), read(path.join(source, file)), file);
      }
    });
  });
}

test("worker preserves streamed TLC bytes and writes a Lean string as one value", async () => {
  await temporary((dir) => {
    stageOutput(dir, new Map<string, string | Uint8Array[]>([
      ["tlc.out", [Buffer.from("TLC α"), Buffer.from("\nnext")]],
      ["report.md", "Lean λ ∀ n, n = n\nClean."],
    ]));
    assert.equal(read(path.join(dir, "done/tlc.out")), "TLC α\nnext\n");
    assert.equal(read(path.join(dir, "done/report.md")), "Lean λ ∀ n, n = n\nClean.\n");
  });
});

test("real CLI rejects invalid and mixed modes before creating output", async () => {
  await temporary((dir) => {
    const out = path.join(dir, "out");
    const cases = [
      [], ["Proof.txt"], ["Proof.lean"], ["Proof.lean", "main", "extra"],
      ["Proof.tla", "main"], ["Proof.tla", "--tactics"],
      ["Proof.lean", "main", "--config", "Proof.cfg"],
      ["Proof.lean", "main", "--unknown"], ["Proof.lean", "main", "--view", ""],
    ];
    for (const args of cases) {
      const result = cli([...args, "--out", out]);
      assert.equal(result.status, 2, `${JSON.stringify(args)}\n${result.stderr}`);
      assert.match(result.stderr, /Usage: statechart/);
      assert.doesNotMatch(result.stdout, /Wrote /);
      assert.deepEqual(fs.readdirSync(dir), []);
    }
  });
});

test("real CLI help and skill document the supported Lean view exports without changing TLC colors", () => {
  const result = cli([]);
  assert.equal(result.status, 2, result.stderr);
  const help = result.stderr.split("Checks SPEC.tla");
  assert.equal(help.length, 2);
  const skill = read(path.join(root, "skills/statechart/SKILL.md"));
  const leanSection = skill.split("## Inspect a Lean theorem")[1].split("## Write the spec")[0];
  const exports = ["title", "lemma()", "group()", "branch()", "caseLabel()"];
  for (const name of exports) {
    assert.ok(help[0].includes(name), `Lean CLI help omits ${name}`);
    assert.ok(leanSection.includes(`\`${name}\``), `Lean skill omits ${name}`);
  }
  assert.doesNotMatch(help[0], /\bcolors\b/);
  assert.doesNotMatch(leanSection, /`colors`/);
  assert.match(help[1], /--view FILE\s+TLA only\. A module that exports state\(vars\) and, if you want, step\(action, from, to\),\s+group\(vars\), colors, and title\./);
  assert.match(help[1], /colors \(TLA\) gives each group blue, orange, purple, yellow, teal, tan, or pink/);
  assert.match(skill.split("## Pick the chart")[1], /`colors` gives each group name a color class/);
  assert.doesNotMatch(result.stdout, /Wrote /);
});

test("real Lean CLI fails closed for absent, wrong, relative and incomplete approved toolchains", async () => {
  await temporary((dir) => {
    const file = path.join(dir, "Clean.lean");
    fs.copyFileSync(path.join(leanCorpus, "Clean/Clean.lean"), file);
    const out = path.join(dir, "out");
    const incomplete = path.join(dir, "incomplete");
    fs.mkdirSync(path.join(incomplete, "bin"), { recursive: true });
    fs.writeFileSync(path.join(incomplete, "bin", process.platform === "win32" ? "lean.exe" : "lean"), "never executed");
    for (const [sysroot, error] of [
      ["", /approved Lean v4\.34\.1/],
      [path.join(dir, "missing"), /LEAN_SYSROOT=.*does not exist/],
      ["relative", /approved Lean v4\.34\.1/],
      [incomplete, /missing bin\/lake/],
    ] as const) {
      const result = cli([file, "main", "--tactics", "--out", out], {
        LEAN_SYSROOT: sysroot,
        STATECHART_LEAN_REPLAY: path.join(leanCorpus, "Clean"),
        STATECHART_LEAN_EXTRACT_CMD: path.join(leanCorpus, "Clean/facts.json"),
      });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, error);
      assert.doesNotMatch(result.stderr, /TLC config|Cannot find TLC/);
      assert.equal(fs.existsSync(out), false);
      assert.deepEqual(fs.readdirSync(dir).sort(), ["Clean.lean", "incomplete"]);
    }
    fs.writeFileSync(path.join(dir, "lean-toolchain"), "leanprover/lean4:v4.32.2\n");
    const result = cli([file, "main", "--out", out]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Unsupported Lean toolchain v4\.32\.2/);
    assert.equal(fs.existsSync(out), false);
  });
});

test("real CLI protects files, nonempty folders, broken links and empty output on Lean failure", async () => {
  await temporary((dir) => {
    const file = path.join(leanCorpus, "Clean/Clean.lean");
    const occupied = path.join(dir, "occupied");
    fs.mkdirSync(occupied);
    fs.writeFileSync(path.join(occupied, ".keep"), "user data");
    const plainFile = path.join(dir, "file");
    fs.writeFileSync(plainFile, "user data");
    const broken = path.join(dir, "broken");
    fs.symlinkSync(path.join(dir, "absent"), broken, "junction");
    const empty = path.join(dir, "empty");
    fs.mkdirSync(empty);
    for (const [out, error] of [
      [occupied, /is not empty/], [plainFile, /cannot be the output folder/],
      [broken, /cannot be the output folder/], [empty, /approved Lean v4\.34\.1/],
    ] as const) {
      const result = cli([file, "main", "--out", out]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, error);
      assert.doesNotMatch(result.stdout, /Wrote /);
    }
    assert.equal(read(path.join(occupied, ".keep")), "user data");
    assert.equal(read(plainFile), "user data");
    assert.ok(fs.lstatSync(broken).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(empty), []);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["broken", "empty", "file", "occupied"]);
  });
});

for (const [name, exit] of [["Login", 0], ["FirstRule", 1]] as const) {
  test(`real TLC CLI still publishes complete output for exit ${exit}: ${name}`, async () => {
    await temporary((dir) => {
      const source = path.join(corpus, name);
      const out = path.join(dir, "out");
      fs.mkdirSync(out);
      const view = path.join(source, "view.mjs");
      const result = cli([
        path.join(source, `${name}.tla`),
        ...(fs.existsSync(view) ? ["--view", view] : []), "--out", out,
      ], { JAVA: path.join(scripts, "test/java.ts"), TLA2TOOLS: "tla2tools.jar", STATECHART_REPLAY: source });
      assert.equal(result.status, exit, result.stderr);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /Wrote /);
      for (const file of ["report.md", "chart.mmd"])
        assert.equal(read(path.join(out, file)), read(path.join(source, file)));
      assert.deepEqual(fs.readdirSync(dir), ["out"]);
    });
  });
}

test("a file that appears during the worker run survives and prevents publication", async () => {
  await temporary((dir) => {
    const source = path.join(corpus, "Login");
    const out = path.join(dir, "out");
    const view = path.join(dir, "view.mjs");
    fs.writeFileSync(view, [
      'import fs from "node:fs";',
      `fs.mkdirSync(${JSON.stringify(out)});`,
      `fs.writeFileSync(${JSON.stringify(path.join(out, "keep"))}, "arrived during check");`,
      `export * from ${JSON.stringify(pathToFileURL(path.join(source, "view.mjs")).href)};`,
    ].join("\n"));
    const result = cli([path.join(source, "Login.tla"), "--view", view, "--out", out], {
      JAVA: path.join(scripts, "test/java.ts"), TLA2TOOLS: "tla2tools.jar", STATECHART_REPLAY: source,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /appeared while the check ran/);
    assert.doesNotMatch(result.stdout, /Wrote /);
    assert.deepEqual(fs.readdirSync(out), ["keep"]);
    assert.equal(read(path.join(out, "keep")), "arrived during check");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["out", "view.mjs"]);
  });
});

test("canceling a real Lean CLI during view loading kills its worker and publishes nothing", { timeout: 30_000 }, async () => {
  await temporary(async (dir) => {
    const marker = path.join(dir, "worker.pid");
    const out = path.join(dir, "out");
    const view = path.join(dir, "view.mjs");
    fs.writeFileSync(view, [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
      "await new Promise(() => {});",
    ].join("\n"));
    const child = spawn(process.execPath, [
      ...runtime, path.join(scripts, "statechart.ts"), path.join(leanCorpus, "Clean/Clean.lean"),
      "main", "--view", view, "--out", out,
    ], { cwd: root, env: env(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const closed = once(child, "close");
    let worker: number | undefined;
    try {
      const deadline = Date.now() + 15_000;
      while (!fs.existsSync(marker) && child.exitCode === null && Date.now() < deadline) await sleep(25);
      assert.ok(fs.existsSync(marker), stderr);
      worker = Number(read(marker));
      child.kill("SIGTERM");
      const [code, signal] = await closed;
      if (process.platform === "win32") assert.equal(signal, "SIGTERM");
      else {
        assert.equal(code, 143, stderr);
        assert.match(stderr, /SIGTERM stopped the check/);
      }
      const alive = () => {
        try { process.kill(worker!, 0); return true; } catch { return false; }
      };
      const cleaned = () => !alive() && !fs.readdirSync(dir).some((name) => name.includes(".statechart-"));
      const cleanupDeadline = Date.now() + 10_000;
      while (!cleaned() && Date.now() < cleanupDeadline) await sleep(25);
      assert.ok(cleaned(), `worker ${worker} or its staged output survived cancellation`);
      assert.equal(fs.existsSync(out), false);
      assert.doesNotMatch(stdout, /Wrote /);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await closed; }
      if (worker !== undefined) { try { process.kill(worker, "SIGKILL"); } catch {} }
    }
  });
});
