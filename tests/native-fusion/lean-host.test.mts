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
import { approvedToolchain } from "../../skills/statechart/scripts/lean/toolchain.ts";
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
// A real TLC invocation pays a JVM start plus the full model check: about 24 s on a Windows
// runner, so the 30 s default leaves almost no headroom. Callers that run real TLC pass the
// wider budget; every other invocation keeps the fast failure bound.
const CLI_TIMEOUT = 30_000;
const TLC_TIMEOUT = 120_000;
const cli = (args: string[], extra: NodeJS.ProcessEnv = {}, timeout = CLI_TIMEOUT) => spawnSync(
  process.execPath, [...runtime, path.join(scripts, "statechart.ts"), ...args],
  { cwd: root, env: env(extra), encoding: "utf8", timeout },
);
const temporary = async (fn: (dir: string) => unknown | Promise<unknown>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omc-lean-host-"));
  try { await fn(dir); } finally { cleanup(dir); }
};

if (process.env.STATECHART_LEAN_LIVE === "1") {
  test("prepared local Lake package supplies setup artifacts and imported declarations", { timeout: 180_000 }, async () => {
    await temporary((dir) => {
      const toolchain = approvedToolchain();
      fs.writeFileSync(path.join(dir, "lean-toolchain"), "leanprover/lean4:v4.34.1\n");
      fs.writeFileSync(path.join(dir, "lakefile.toml"), 'name = "prepared"\n[[lean_lib]]\nname = "Imported"\n[[lean_lib]]\nname = "Proof"\n');
      fs.writeFileSync(path.join(dir, "Imported.lean"), "namespace Imported\ntheorem identity (n : Nat) : n = n := rfl\nend Imported\n");
      const file = path.join(dir, "Proof.lean");
      fs.writeFileSync(file, "import Imported\nnamespace Proof\ntheorem main (n : Nat) : n = n := Imported.identity n\nend Proof\n");
      // Preparation is explicit test setup; the proof-checking CLI must never build.
      for (const args of [["--offline", "--no-cache", "update"], ["--offline", "--no-cache", "build", "Imported"]]) {
        const result = spawnSync(toolchain.lake, args, {
          cwd: dir, env: toolchain.env, encoding: "utf8", timeout: 60_000,
        });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      }
      const manifest = path.join(dir, "lake-manifest.json");
      const artifact = path.join(dir, ".lake/build/lib/lean/Imported.olean");
      assert.ok(fs.existsSync(manifest));
      assert.ok(fs.existsSync(artifact));
      const before = { manifest: read(manifest), artifact: fs.readFileSync(artifact), mtime: fs.statSync(artifact).mtimeMs };
      const out = path.join(dir, "out");
      const result = cli([file, "Proof.main", "--out", out], { LEAN_SYSROOT: toolchain.sysroot });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /Wrote /);
      const facts = parseFacts(read(path.join(out, "facts.json")));
      assert.equal(facts.file, "Proof.lean");
      assert.equal(facts.target, "Proof.main");
      assert.ok(facts.decls.find((decl) => decl.name === "Proof.main")?.uses.includes("Imported.identity"));
      assert.equal(facts.decls.find((decl) => decl.name === "Imported.identity")?.module, "Imported");
      assert.equal(read(manifest), before.manifest);
      assert.deepEqual(fs.readFileSync(artifact), before.artifact);
      assert.equal(fs.statSync(artifact).mtimeMs, before.mtime);

      fs.unlinkSync(artifact);
      const failedOut = path.join(dir, "failed-out");
      const failed = cli([file, "Proof.main", "--out", failedOut], { LEAN_SYSROOT: toolchain.sysroot });
      assert.equal(failed.status, 2, failed.stderr);
      assert.match(failed.stderr, /lake setup-file failed without building or downloading|Lean extraction failed/);
      assert.doesNotMatch(failed.stdout, /Wrote /);
      assert.equal(fs.existsSync(failedOut), false);
      assert.equal(fs.existsSync(artifact), false, "checking must not rebuild a missing import");
      assert.equal(read(manifest), before.manifest);
    });
  });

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

for (const mode of ["missing-manifest", "missing-artifacts", "setup-failure", "invalid-json", "prepared"] as const) {
  test(`Lake host contract with local tool doubles: ${mode}`, { skip: process.platform === "win32" }, async () => {
    await temporary((dir) => {
      const sysroot = path.join(dir, "sysroot");
      const pkg = path.join(dir, "package");
      const log = path.join(dir, "calls.ndjson");
      fs.mkdirSync(path.join(sysroot, "bin"), { recursive: true });
      fs.mkdirSync(pkg);
      fs.writeFileSync(path.join(pkg, "lakefile.toml"), 'name = "prepared"\n');
      fs.writeFileSync(path.join(pkg, "lean-toolchain"), "leanprover/lean4:v4.34.1\n");
      const file = path.join(pkg, "Clean.lean");
      fs.copyFileSync(path.join(leanCorpus, "Clean/Clean.lean"), file);
      const manifest = '{"version":"1.1.0","packages":[]}\n';
      if (mode !== "missing-manifest") fs.writeFileSync(path.join(pkg, "lake-manifest.json"), manifest);
      if (mode !== "missing-artifacts") fs.mkdirSync(path.join(pkg, ".lake"));
      const setup = { name: "Clean", isModule: false, importArts: { Imported: { olean: "local import.olean" } }, dynlibs: [], plugins: [], options: {} };
      const common = [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const assert = require("node:assert/strict");',
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: require("node:path").basename(process.argv[1]), args, cwd: process.cwd() }) + "\\n");`,
      ];
      fs.writeFileSync(path.join(sysroot, "bin/lean"), [...common,
        'if (args[0] === "--version") console.log("Lean (version 4.34.1, test double)");',
        `else if (args[0] === "--print-prefix") console.log(${JSON.stringify(sysroot)});`,
        'else {',
        '  assert.equal(args[0], "--run");',
        `  assert.deepEqual(JSON.parse(fs.readFileSync(args[2], "utf8")), ${JSON.stringify(setup)});`,
        '  assert.deepEqual(args.slice(4), ["Clean.lean", "Clean.main"]);',
        `  fs.writeFileSync(args[3], JSON.stringify(JSON.parse(fs.readFileSync(${JSON.stringify(path.join(leanCorpus, "Clean/facts.json"))}, "utf8"))) + "\\n");`,
        '}',
      ].join("\n"), { mode: 0o755 });
      fs.writeFileSync(path.join(sysroot, "bin/lake"), [...common,
        'if (args[0] === "--version") console.log("Lake (Lean version 4.34.1)");',
        'else {',
        '  assert.deepEqual(args, ["--offline", "--no-build", "--no-cache", "setup-file", "Clean.lean"]);',
        mode === "setup-failure"
          ? '  console.error("missing prepared import artifact"); process.exitCode = 1;'
          : `  console.log(${JSON.stringify(mode === "invalid-json" ? "not setup JSON" : JSON.stringify(setup))});`,
        '}',
      ].join("\n"), { mode: 0o755 });
      const out = path.join(dir, "out");
      const result = cli([file, "Clean.main", "--out", out], { LEAN_SYSROOT: sysroot });
      const calls = read(log).trim().split("\n").map((line) => JSON.parse(line) as { tool: string; args: string[]; cwd: string });
      assert.ok(calls.every((call) => call.cwd === pkg));
      assert.deepEqual(calls.slice(0, 3).map(({ tool, args }) => [tool, args]), [
        ["lean", ["--version"]], ["lean", ["--print-prefix"]], ["lake", ["--version"]],
      ]);
      if (mode === "prepared") {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.match(result.stdout, /Wrote /);
        assert.equal(parseFacts(read(path.join(out, "facts.json"))).target, "Clean.main");
        assert.equal(calls.length, 5);
        assert.equal(calls[4].tool, "lean");
        assert.equal(fs.existsSync(path.dirname(calls[4].args[2])), false, "temporary setup and facts must be removed");
      } else {
        assert.equal(result.status, 2, result.stderr);
        assert.doesNotMatch(result.stdout, /Wrote /);
        assert.equal(fs.existsSync(out), false);
        if (mode === "missing-manifest" || mode === "missing-artifacts") {
          assert.match(result.stderr, /Lake package is not prepared/);
          assert.equal(calls.length, 3, "unprepared packages must not invoke setup-file or extraction");
        } else {
          assert.equal(calls.length, 4, "failed setup must not invoke extraction");
          if (mode === "setup-failure") assert.match(result.stderr, /lake setup-file failed without building or downloading:\s+missing prepared import artifact/);
          else assert.match(result.stderr, /JSON/);
        }
      }
      if (calls.length > 3) assert.deepEqual(calls[3].args, ["--offline", "--no-build", "--no-cache", "setup-file", "Clean.lean"]);
      assert.deepEqual(fs.readdirSync(pkg).sort(), [
        ...(mode === "missing-artifacts" ? [] : [".lake"]), "Clean.lean",
        ...(mode === "missing-manifest" ? [] : ["lake-manifest.json"]), "lakefile.toml", "lean-toolchain",
      ]);
      if (mode !== "missing-manifest") assert.equal(read(path.join(pkg, "lake-manifest.json")), manifest);
      if (mode !== "missing-artifacts") assert.deepEqual(fs.readdirSync(path.join(pkg, ".lake")), []);
    });
  });
}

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
      ], { JAVA: path.join(scripts, "test/java.ts"), TLA2TOOLS: "tla2tools.jar", STATECHART_REPLAY: source }, TLC_TIMEOUT);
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
    }, TLC_TIMEOUT);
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
