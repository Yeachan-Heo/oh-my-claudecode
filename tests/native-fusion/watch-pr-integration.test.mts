import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  captureGithubObservation, createGhWatchReader, observeWatchStatus, runWatchStep, createWatchRun,
  type GhExecutor, type WatchIdentity,
} from "../../src/features/watch-pr/index.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const SHA = "a".repeat(40);
const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const explicit = { owner: "example", repo: "project", number: 7 };
const target = (): WatchIdentity => ({ ...explicit, baseRefName: "main", headRefName: "feature-7", headSha: SHA });

// An owned, honest transport double: it records the exact argv the reader built
// and serves GitHub-shaped JSON. It asserts nothing about GitHub's own behavior.
function transport(overrides: { view?: Record<string, unknown>; threads?: unknown; rollup?: unknown } = {}) {
  const calls: string[][] = [];
  const executor: GhExecutor = async (argv) => {
    calls.push([...argv]);
    const ok = (value: unknown) => ({ code: 0, stderr: "", stdout: JSON.stringify(value) });
    if (argv[0] === "pr" && argv[1] === "view") return ok({
      number: 7, url: "https://github.com/example/project/pull/7", state: "OPEN", isDraft: false,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
      headRefOid: SHA, headRefName: "feature-7", baseRefName: "main", mergedAt: null, ...overrides.view,
    });
    if (argv[0] === "api") {
      const query = argv.find((arg, index) => argv[index - 1] === "-f" && arg.startsWith("query=")) ?? "";
      return ok(query.includes("reviewThreads")
        ? overrides.threads ?? threadPage()
        : overrides.rollup ?? rollupPage([checkRun("ci", "COMPLETED", "SUCCESS")]));
    }
    throw new Error(`unexpected gh argv: ${argv.join(" ")}`);
  };
  return { executor, calls };
}
const threadPage = (nodes: readonly { id: string; isResolved: boolean }[] = [], head = SHA) => ({
  data: { repository: { pullRequest: { headRefOid: head, reviewThreads: {
    pageInfo: { hasNextPage: false, endCursor: null }, nodes,
  } } } },
});
const rollupPage = (nodes: readonly unknown[], head = SHA) => ({
  data: { repository: { pullRequest: { headRefOid: head, commits: { nodes: [{ commit: { oid: head,
    statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } }] } } } },
});
const checkRun = (name: string, status: string, conclusion: string | null = null) =>
  ({ __typename: "CheckRun", name, status, conclusion });

test("public barrel routes capture to status: a clear observation never authorizes merge", async () => {
  const { executor, calls } = transport();
  const observation = await captureGithubObservation({ targets: [explicit], mode: "single", now: () => NOW, executor, reviewRequired: false });
  const status = observeWatchStatus(observation);
  assert.equal(status.kind, "STATUS");
  assert.equal(status.verdict.kind, "clear");
  assert.equal(status.exitCode, 0);
  assert.equal(status.mergeAuthorized, false);
  assert.equal(status.queueComplete, false);
  // Acquisition is explicit and head-bound: no PR discovery, checks fast path, or auth call.
  for (const forbidden of ["list", "checks", "auth", "merge"]) {
    assert.equal(calls.some((argv) => argv[0] === "pr" && argv[1] === forbidden), false, forbidden);
  }
  assert.ok(calls.every((argv) => argv[0] === "pr" ? argv.includes("--repo") && argv.includes("example/project") : argv.includes("owner=example") && argv.includes("repo=project")));
  assert.equal(calls.filter((argv) => argv[0] === "pr" && argv[1] === "view").length, 1);
});

test("an unavailable surface propagates its typed failure and a nonzero status", async () => {
  const { executor } = transport({ threads: { errors: [{ message: "reviewThreads could not be resolved" }] } });
  const observation = await captureGithubObservation({ targets: [explicit], mode: "single", now: () => NOW, executor });
  const status = observeWatchStatus(observation);
  assert.equal(status.exitCode, 7);
  assert.equal(status.verdict.kind, "blocked");
  assert.equal(status.verdict.kind === "blocked" && status.verdict.failure?.kind, "missing-key");
  assert.equal(status.mergeAuthorized, false);
  // A failed read is never downgraded to configured-none or a clear verdict.
  assert.notEqual(observation.snapshots[0].state === "open" && observation.snapshots[0].checks.kind, "configured-none");
});

test("the explicit target pins identity while a moved head stays a legitimate new observation", async () => {
  const moved = "b".repeat(40);
  const { executor } = transport({ view: { headRefOid: moved }, threads: threadPage([], moved), rollup: rollupPage([checkRun("ci", "COMPLETED", "SUCCESS")], moved) });
  const reader = createGhWatchReader({ executor, reviewRequired: false });
  const [row] = await reader([target()]);
  assert.equal(row.identity.headSha, moved);
  assert.equal(row.identity.number, 7);
  const drift = transport({ view: { url: "https://github.com/other/project/pull/7" } });
  await assert.rejects(createGhWatchReader({ executor: drift.executor })([target()]),
    (error: { failure?: { kind?: string } }) => error.failure?.kind === "invalid-context");
});

test("an unresolved in-scope thread blocks through the same public boundary", async () => {
  const { executor } = transport({ threads: threadPage([{ id: "T1", isResolved: false }]) });
  const observation = await captureGithubObservation({ targets: [explicit], mode: "single", now: () => NOW, executor });
  const status = observeWatchStatus(observation);
  assert.equal(status.verdict.kind, "blocked");
  assert.equal(status.exitCode, 3);
  assert.equal(status.mergeAuthorized, false);
});

test("the bounded runner accepts a captured observation without scheduling anything", async () => {
  const { executor } = transport();
  const reader = createGhWatchReader({ executor, reviewRequired: false });
  const step = await runWatchStep(
    createWatchRun([target()], "single", NOW, { intervalSeconds: 10, timeoutSeconds: 600, maxAttempts: 3, maxQueryFailures: 2 }),
    { reader, now: () => NOW },
  );
  assert.equal(step.kind, "observation");
  assert.equal(step.kind === "observation" && step.status.mergeAuthorized, false);
});

test("the real capture CLI feeds the real status CLI through one subprocess round trip", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omc-watch-integration-"));
  try {
    // Owned gh fixture: this Node binary is the gh binary; `pr`/`api` entry
    // scripts run the fixture with the exact argv the reader built.
    for (const entry of ["pr", "api"]) writeFileSync(path.join(dir, entry), 'import "./gh-fixture.mjs";\n');
    writeFileSync(path.join(dir, "gh-fixture.mjs"), `import { readFileSync } from "node:fs";
const argv = [process.argv[1].split(/[\\\\/]/).pop(), ...process.argv.slice(2)];
const out = (body) => process.stdout.write(body);
if (argv[0] === "pr" && argv[1] === "view") {
  out(readFileSync(process.env.GH_FIXTURE_DIR + "/view.json", "utf8"));
} else if (argv[0] === "api" && argv[1] === "graphql") {
  const query = argv.find((arg, index) => argv[index - 1] === "-f" && arg.startsWith("query=")) ?? "";
  out(readFileSync(process.env.GH_FIXTURE_DIR + "/" + (query.includes("reviewThreads") ? "threads.json" : "rollup.json"), "utf8"));
} else {
  process.stderr.write("unexpected argv " + argv.join(" "));
  process.exit(64);
}
`);
    writeFileSync(path.join(dir, "view.json"), JSON.stringify({
      number: 7, url: "https://github.com/example/project/pull/7", state: "OPEN", isDraft: false,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
      headRefOid: SHA, headRefName: "feature-7", baseRefName: "main", mergedAt: null,
    }));
    writeFileSync(path.join(dir, "threads.json"), JSON.stringify(threadPage()));
    writeFileSync(path.join(dir, "rollup.json"), JSON.stringify(rollupPage([checkRun("ci", "COMPLETED", "SUCCESS")])));
    const require = createRequire(import.meta.url);
    const tsx = pathToFileURL(require.resolve("tsx")).href;
    const env = { ...process.env, GH_TOKEN: "", GITHUB_TOKEN: "", GH_BINARY: process.execPath, GH_FIXTURE_DIR: dir };
    const capture = spawnSync(process.execPath, ["--import", tsx, path.join(root, "src/features/watch-pr/capture-cli.ts"),
      "--repo", "example/project", "--pr", "7", "--timeout", "15"], {
      cwd: dir, encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env,
    });
    assert.ifError(capture.error);
    assert.equal(capture.status, 0, capture.stderr);
    const observation = JSON.parse(capture.stdout.trim());
    assert.equal(capture.stdout.trim().split(/\r?\n/).length, 1);
    const status = spawnSync(process.execPath, ["--import", tsx, path.join(root, "src/features/watch-pr/cli.ts"), "--status-only"], {
      cwd: root, input: capture.stdout, encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env,
    });
    assert.ifError(status.error);
    assert.equal(status.status, 0, status.stderr);
    const envelope = JSON.parse(status.stdout.trim());
    assert.equal(envelope.sequence, observation.sequence);
    assert.equal(envelope.verdict.kind, "clear");
    assert.equal(envelope.mergeAuthorized, false);
    assert.equal(envelope.queueComplete, false);
    // Failed auth stops: an exhausted gh identity is a typed read failure, never a retry or credential read.
    writeFileSync(path.join(dir, "gh-fixture.mjs"), `process.stderr.write("authentication failed"); process.exit(4);\n`);
    const denied = spawnSync(process.execPath, ["--import", tsx, path.join(root, "src/features/watch-pr/capture-cli.ts"),
      "--repo", "example/project", "--pr", "7"], { cwd: dir, encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env });
    assert.notEqual(denied.status, 0);
    const failure = JSON.parse(denied.stdout.trim());
    assert.equal(failure.kind, "ERROR");
    assert.equal(failure.mergeAuthorized, false);
    assert.equal(failure.failure.kind, "command-exit");
    assert.equal(failure.failure.code, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
