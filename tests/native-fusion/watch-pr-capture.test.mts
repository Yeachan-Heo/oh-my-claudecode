import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(root, "src/features/watch-pr/capture-cli.ts");
const require = createRequire(import.meta.url);
const tsx = pathToFileURL(require.resolve("tsx")).href;
const SHA = "a".repeat(40);

interface Scenario {
  readonly view?: Record<number, string>;
  readonly threads?: Record<number, readonly string[]>;
  readonly rollup?: Record<number, readonly string[]>;
  readonly delayMs?: number;
}
// An owned gh fixture: an honest transport double that records its exact argv and
// serves canned GitHub-shaped JSON. It asserts nothing about GitHub's behavior.
// GH_BINARY is this Node binary; the child cwd holds `pr` and `api` entry scripts,
// so `node pr view 7` runs the fixture with the exact argv the reader built, with
// no shell and no shebang (which Windows cannot spawn).
function writeGh(dir: string): void {
  for (const entry of ["pr", "api"]) writeFileSync(path.join(dir, entry), 'import "./gh-fixture.mjs";\n');
  writeFileSync(path.join(dir, "gh-fixture.mjs"), `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(path.join(dir, "fixture.pid"))}, String(process.pid));
const log = process.env.GH_FIXTURE_LOG;
const argv = [process.argv[1].split(/[\\\\/]/).pop(), ...process.argv.slice(2)];
appendFileSync(log, JSON.stringify(argv) + "\\n");
const scenario = JSON.parse(readFileSync(${JSON.stringify(path.join(dir, "scenario.json"))}, "utf8"));
if (scenario.delayMs) await new Promise((resolve) => setTimeout(resolve, scenario.delayMs));
const out = (body) => process.stdout.write(body);
const fail = (code, body = "") => { process.stderr.write(body); process.exit(code); };
if (argv[0] === "pr" && argv[1] === "view") {
  const body = (scenario.view ?? {})[argv[2]];
  body === undefined ? fail(1, "no pull requests found") : out(body);
} else if (argv[0] === "api" && argv[1] === "graphql") {
  const fields = {};
  for (let i = 2; i < argv.length; i += 2) {
    const [key, ...rest] = argv[i + 1].split("=");
    fields[key] = rest.join("=");
  }
  const source = fields.query.includes("reviewThreads") ? scenario.threads : scenario.rollup;
  const pages = (source ?? {})[fields.pr] ?? [];
  const index = fields.after === undefined ? 0 : Number(fields.after.replace("page-", ""));
  const body = pages[index];
  if (body === undefined) fail(1, "no such page");
  out(body);
} else {
  fail(64, "unexpected argv " + argv.join(" "));
}
`);
}
function run(
  dir: string, scenario: Scenario, args: readonly string[], extraEnv: Record<string, string> = {}, entry = cli,
) {
  writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(scenario));
  const log = path.join(dir, "argv.log");
  writeFileSync(log, "");
  writeGh(dir);
  const result = spawnSync(process.execPath, ["--import", tsx, entry, ...args], {
    // The CLI child runs from the fixture dir so `pr` and `api` resolve as the
    // gh binary's argv[0]; the CLI is loaded by absolute path and tsx by URL.
    cwd: dir, encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", GH_BINARY: process.execPath, GH_FIXTURE_LOG: log, ...extraEnv },
  });
  assert.ifError(result.error);
  return { result, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line: string) => JSON.parse(line) as string[]) };
}
const view = (number: number, overrides: Record<string, unknown> = {}) => JSON.stringify({
  number, url: `https://github.com/example/project/pull/${number}`, state: "OPEN", isDraft: false,
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
  headRefOid: SHA, headRefName: `feature-${number}`, baseRefName: "main", mergedAt: null, ...overrides,
});
const threadPage = (ids: readonly string[], endCursor: string | null = null, head = SHA) => JSON.stringify({
  data: { repository: { pullRequest: { headRefOid: head, reviewThreads: {
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
    nodes: ids.map((id) => ({ id, isResolved: false })),
  } } } },
});
const rollupPage = (name: string, endCursor: string | null = null, state: "pass" | "pending" = "pass", head = SHA) => JSON.stringify({
  data: { repository: { pullRequest: { headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: {
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
    nodes: [{ __typename: "CheckRun", name, status: state === "pending" ? "IN_PROGRESS" : "COMPLETED", conclusion: state === "pending" ? null : "SUCCESS" }],
  } } } }] } } } },
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`capture CLI drains a detached gh ignoring TERM on ${signal}`, { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-interrupt-"));
    try {
      // Signal only after the child is ready, without a startup timing guess.
      const entry = signal === "SIGINT" ? "pr" : "api";
      if (entry === "api") writeFileSync(path.join(dir, "pr"), `console.log(${JSON.stringify(view(7))});`);
      writeFileSync(path.join(dir, entry), `
        require("node:fs").writeFileSync("pid", String(process.pid));
        process.on("SIGTERM", () => {});
        setTimeout(() => process.exit(2), 15000);
        process.kill(process.ppid, "${signal}");
      `);
      const result = spawnSync(process.execPath, ["--import", tsx, cli, "--repo", "example/project", "--pr", "7"], {
        cwd: dir, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL",
        env: { ...process.env, GH_BINARY: process.execPath },
      });
      assert.ifError(result.error);
      const pid = Number(readFileSync(path.join(dir, "pid"), "utf8"));
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
        assert.fail(`gh still running after ${signal}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      assert.equal(result.status, 1, result.stderr);
      assert.equal(JSON.parse(result.stdout).failure.code, 130);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("capture CLI emits one validated ordered observation for explicit repeated targets", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    const { result, calls } = run(dir, {
      view: { 7: view(7), 8: view(8, { headRefName: "feature-8" }) },
      threads: { 7: [threadPage(["T7a"], "page-1"), threadPage(["T7b"])], 8: [threadPage([])] },
      rollup: { 7: [rollupPage("ci-7a", "page-1"), rollupPage("ci-7b")], 8: [rollupPage("ci-8", null, "pending")] },
    }, ["--repo", "example/project", "--pr", "7", "--pr", "8", "--mode", "stack", "--timeout", "15"]);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const observation = JSON.parse(lines[0]);
    assert.deepEqual(observation.targets.map((row: { number: number }) => row.number), [7, 8]);
    assert.deepEqual(observation.snapshots.map((row: { checks: { kind: string; checks: { state: string }[] } }) => row.checks.checks.map((check) => check.state)), [["pass", "pass"], ["pending"]]);
    assert.equal(observation.snapshots[0].checks.source, "graphql-rollup");
    // Every acquisition is head-bound: the SHA-less gh pr checks call is never made.
    assert.equal(calls.filter((argv: string[]) => argv[0] === "pr" && argv[1] === "checks").length, 0);
    assert.deepEqual(observation.snapshots[0].threads.threads.map((thread: { id: string }) => thread.id), ["T7a", "T7b"]);
    assert.equal(observation.mode, "stack");
    assert.equal(observation.schemaVersion, 1);
    // Repeated --pr flags stay explicit: no PR list or discovery call is ever made.
    assert.equal(calls.filter((argv: string[]) => argv[0] === "pr" && argv[1] === "list").length, 0);
    assert.equal(calls.filter((argv: string[]) => argv[0] === "pr" && argv[1] === "view").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI returns failure on a read error or unknown target", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    for (const scenario of [
      { view: {}, checks: {}, threads: {}, rollup: {} },
      { view: { 7: view(7, { mergeStateStatus: "NONSENSE" }) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] } },
    ] satisfies Scenario[]) {
      const { result } = run(dir, scenario, ["--repo", "example/project", "--pr", "7"]);
      assert.notEqual(result.status, 0);
      // One JSON object on stdout and nothing partial: no observation is ever emitted on failure.
      const lines = result.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1);
      const failure = JSON.parse(lines[0]);
      assert.equal(failure.kind, "ERROR");
      assert.equal(failure.reason, "read-failure");
      assert.equal(failure.mergeAuthorized, false);
      assert.equal(failure.queueComplete, false);
      assert.ok(failure.failure.kind);
    }
    // A missing thread page is a typed unavailable surface, never a partial list.
    const { result } = run(dir, {
      view: { 7: view(7) },
      threads: { 7: [threadPage(["T"], "page-1")] }, rollup: { 7: [rollupPage("ci")] },
    }, ["--repo", "example/project", "--pr", "7"]);
    assert.equal(result.status, 0);
    const observation = JSON.parse(result.stdout.trim());
    assert.deepEqual(observation.snapshots[0].threads, {
      kind: "unavailable", failure: { kind: "command-exit", retryable: true, code: 1, detail: "no such page" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI rejects bad arguments and duplicate targets without spawning gh", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    for (const args of [
      ["--pr", "7"],
      ["--repo", "example/project"],
      ["--repo", "example/project", "--pr", "7", "--pr", "7"],
      ["--repo", "example/project", "--pr", "0"],
      ["--repo", "exampleproject", "--pr", "7"],
      ["--repo", "example/project", "--pr", "7", "--pr", "8"],
      ["--repo", "example/project", "--pr", "7", "--timeout", "0"],
      ["--repo", "example/project", "--pr", "7", "--bogus"],
    ]) {
      const { result, calls } = run(dir, { view: { 7: view(7) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] } }, args);
      assert.equal(result.status, 1, args.join(" "));
      assert.deepEqual(calls, [], args.join(" "));
      assert.equal(JSON.parse(result.stdout.trim()).reason, "invalid-arguments");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI forwards SIGINT shutdown to the detached gh process tree", { timeout: 20_000 }, async (t) => {
  if (process.platform === "win32") return t.skip("POSIX signals only");
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-sigint-"));
  let descendantPid = 0;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const pidFile = path.join(dir, "descendant.pid");
    writeFileSync(path.join(dir, "pr"), [
      'import { spawn } from "node:child_process";',
      // The descendant writes its own pid once it ignores SIGTERM, so only the SIGKILL escalation can end it.
      String.raw`spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.GH_CHILD_PID, String(process.pid)); setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      'setInterval(() => {}, 1000);',
    ].join("\n"));
    child = spawn(process.execPath, ["--import", tsx, cli, "--repo", "example/project", "--pr", "7"], {
      cwd: dir, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", GH_BINARY: process.execPath, GH_CHILD_PID: pidFile },
    });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    const deadline = Date.now() + 10_000;
    // The file exists before the fixture has written the pid into it, so wait for the pid itself.
    while (!(descendantPid > 0)) {
      if (Date.now() > deadline) throw new Error(`gh fixture did not write its descendant pid: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (existsSync(pidFile)) descendantPid = Number(readFileSync(pidFile, "utf8"));
    }
    const exited = new Promise<void>((resolve) => child!.once("close", () => resolve()));
    const killer = setTimeout(() => { child?.kill("SIGKILL"); }, 10_000);
    try {
      child.kill("SIGINT");
      await exited;
    } finally {
      clearTimeout(killer);
    }
    // The CLI cannot wait for a process that is not its child: a killed descendant stays visible until init reaps it.
    let alive = true;
    const reapDeadline = Date.now() + 2_000;
    while (alive) {
      try { process.kill(descendantPid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (!alive || Date.now() > reapDeadline) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(alive, false, `descendant ${descendantPid} survived capture shutdown: ${output}`);
  } finally {
    if (descendantPid > 0) try { process.kill(descendantPid, "SIGKILL"); } catch { /* already gone */ }
    if (child && child.exitCode === null && child.signalCode === null) try { child.kill("SIGKILL"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI bounds a slow gh with its timeout and reports a typed failure", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  const pidFile = path.join(dir, "fixture.pid");
  // Kills the fixture by the pid it wrote; a no-op until the fixture has started.
  const killFixture = () => {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) process.kill(pid, "SIGKILL");
    } catch { /* not started yet, or already gone */ }
  };
  let child: ReturnType<typeof spawn> | undefined;
  let killer: NodeJS.Timeout | undefined;
  try {
    // The fixture never finishes on its own, so only the CLI timeout ends it. The timeout starts
    // at spawn and must outlast the fixture's node startup (a 1 s bound raced it on windows-2022,
    // leaving no pid file). The wait below is on events: the fixture's pid file appearing, or the
    // CLI exiting without one.
    writeFileSync(path.join(dir, "scenario.json"), JSON.stringify({
      view: { 7: view(7) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] },
      delayMs: 60_000,
    }));
    const log = path.join(dir, "argv.log");
    writeFileSync(log, "");
    writeGh(dir);
    child = spawn(process.execPath, ["--import", tsx, cli, "--repo", "example/project", "--pr", "7", "--timeout", "5"], {
      cwd: dir, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", GH_BINARY: process.execPath, GH_FIXTURE_LOG: log },
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const exited = new Promise<number | null>((resolve) => child!.once("close", (code) => resolve(code)));
    // One deadline covers the pid wait and the settlement: a CLI that stalls before spawning gh
    // or never settles is killed at 20 s, and its fixture with it.
    killer = setTimeout(() => { child?.kill("SIGKILL"); killFixture(); }, 20_000);
    while (!existsSync(pidFile) && child.exitCode === null && child.signalCode === null) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(existsSync(pidFile), `gh fixture never started before the CLI settled: ${stderr}`);
    const code = await exited;
    assert.notEqual(code, 0, stdout);
    const failure = JSON.parse(stdout.trim());
    assert.equal(failure.kind, "ERROR");
    assert.equal(failure.reason, "read-failure");
    assert.equal(failure.failure.kind, "command-exit");
    assert.equal(failure.failure.code, 124);
    // Settlement must not outlive the killed gh fixture or leave a killer pinned
    // to this directory: its pid is already gone and the temp dir is removable.
    const pid = Number(readFileSync(path.join(dir, "fixture.pid"), "utf8"));
    assert.ok(pid > 0);
    let alive = true;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
    }
    assert.equal(alive, false, `timed-out gh fixture ${pid} outlived capture settlement`);
    assert.doesNotThrow(() => rmSync(dir, { recursive: true, force: true }));
  } finally {
    clearTimeout(killer);
    if (child && child.exitCode === null && child.signalCode === null) try { child.kill("SIGKILL"); } catch { /* already gone */ }
    killFixture();
    // A cleanup failure must not replace the assertion that already failed.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* the body asserted removal */ }
  }
});

test("capture CLI preserves retryable type for oversized GraphQL errors", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    const { result } = run(dir, {
      view: { 7: view(7) }, threads: { 7: [threadPage([])] },
      rollup: { 7: [JSON.stringify({ errors: [{ message: "x".repeat(5000) }] })] },
    }, ["--repo", "example/project", "--pr", "7"]);
    assert.equal(result.status, 0, result.stderr);
    const { checks } = JSON.parse(result.stdout.trim()).snapshots[0];
    assert.equal(checks.kind, "unavailable");
    assert.equal(checks.failure.kind, "missing-key");
    assert.equal(checks.failure.retryable, true);
    assert.equal(checks.failure.detail.length, 4096);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI runs through a plugin-cache directory symlink", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    const aliasDir = path.join(dir, "plugin-cache");
    symlinkSync(path.join(root, "src/features/watch-pr"), aliasDir, process.platform === "win32" ? "junction" : "dir");
    const { result } = run(dir, {
      view: { 7: view(7) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] },
    }, ["--repo", "example/project", "--pr", "7"], {}, path.join(aliasDir, "capture-cli.ts"));
    assert.equal(result.status, 0, result.stderr);
    const observation = JSON.parse(result.stdout.trim());
    assert.equal(observation.schemaVersion, 1);
    assert.equal(observation.snapshots.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status CLI runs through a plugin-cache directory symlink", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    const captured = run(dir, {
      view: { 7: view(7) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] },
    }, ["--repo", "example/project", "--pr", "7"]);
    assert.equal(captured.result.status, 0, captured.result.stderr);
    const observation = JSON.parse(captured.result.stdout.trim());
    const aliasDir = path.join(dir, "plugin-cache");
    symlinkSync(path.join(root, "src/features/watch-pr"), aliasDir, process.platform === "win32" ? "junction" : "dir");
    const result = spawnSync(process.execPath, ["--import", tsx, path.join(aliasDir, "cli.ts"), "--status-only"], {
      cwd: dir, input: JSON.stringify(observation), encoding: "utf8", timeout: 20_000,
      env: { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).verdict.kind, "clear");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capture CLI releases the timed-out fixture working directory before settling", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-capture-"));
  try {
    // The timeout starts at spawn and must outlast the fixture's node startup. The fixture runs
    // 10 s after its own start, past the 5 s timeout, so the timeout (not a normal exit) settles the CLI.
    const { result } = run(dir, {
      view: { 7: view(7) }, threads: { 7: [threadPage([])] }, rollup: { 7: [rollupPage("ci")] },
      delayMs: 10_000,
    }, ["--repo", "example/project", "--pr", "7", "--timeout", "5"]);
    // On Windows an unawaited taskkill keeps its inherited working directory
    // locked after timeout; settlement must wait until the process tree exits.
    assert.notEqual(result.status, 0);
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
