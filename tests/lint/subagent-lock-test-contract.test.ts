import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const PERF_GLOB = "tests/perf/**";
const QUOTED_PERF_GLOB = `"${PERF_GLOB}"`;
const PERF_TARGET = "tests/perf/subagent-lock.bench.ts";
const PERF_SCRIPT = "test:perf:subagent-lock";
const PERF_COMMAND = `npm exec vitest -- run ${PERF_TARGET} --fileParallelism=false --maxWorkers=1`;
const FUNCTIONAL_RUN = "npm test -- --run";
const SHARD_FUNCTIONAL_RUN = "npm test -- --run --shard=${{ matrix.shard }}/3";
const FUNCTIONAL_SCRIPTS = {
  test: ["vitest"],
  "test:run": ["vitest", "run"],
  "test:ui": ["vitest", "--ui"],
  "test:coverage": ["vitest", "run", "--coverage"],
} as const;
const CONTRACT_SCRIPT = "test:contracts";

function readRepoFile(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
}

function tokens(command: string): string[] {
  return command.trim().split(/\s+/);
}

function extractJob(workflow: string, jobName: string): string {
  const jobs = workflow.match(/^jobs:\s*$/m);
  expect(jobs, "workflow must define jobs").toBeTruthy();

  const start = workflow.indexOf(`  ${jobName}:`, jobs?.index);
  expect(
    start,
    `workflow must define the ${jobName} job`,
  ).toBeGreaterThanOrEqual(0);

  const remainder = workflow.slice(start);
  const nextJob = remainder.slice(1).search(/^  [\w-]+:\s*$/m);
  return nextJob < 0 ? remainder : remainder.slice(0, nextJob + 1);
}

type WorkflowStep = { raw: string; run?: string };

function extractSteps(job: string): WorkflowStep[] {
  const stepStarts = [...job.matchAll(/^      - (?=name:|uses:|run:)/gm)].map(
    (match) => match.index!,
  );
  return stepStarts.map((start, index) => {
    const raw = job.slice(start, stepStarts[index + 1]);
    const inlineRun = raw
      .match(/^        run:\s*([^\n|>][^\n]*)$/m)?.[1]
      ?.trim();
    const blockRun = raw.match(
      /^        run:\s*[>|][-+]?\s*\n((?:          .*\n?)*)/m,
    )?.[1];
    const run = inlineRun ?? blockRun?.replace(/^          /gm, "").trim();
    return { raw, run };
  });
}

function assertWorkflowCommands(
  workflow: string,
  jobName: string,
  functionalRun: string,
  release = false,
): void {
  const job = extractJob(workflow, jobName);
  expect(job).toMatch(/^    runs-on: ubuntu-latest$/m);

  const steps = extractSteps(job);
  const functional = steps.filter((step) =>
    step.run?.includes(functionalRun),
  );
  const perf = steps.filter((step) => step.run?.includes(PERF_TARGET));

  expect(
    functional,
    `${jobName} must have one functional package step`,
  ).toHaveLength(1);
  expect(perf, `${jobName} must have one serialized perf step`).toHaveLength(1);
  expect(functional[0].run).toBe(functionalRun);
  expect(perf[0].run).toBe(PERF_COMMAND);
  expect(functional[0]).not.toBe(perf[0]);
  expect(steps.indexOf(functional[0])).toBeLessThan(steps.indexOf(perf[0]));

  for (const step of [...functional, ...perf]) {
    expect(step.raw, `${jobName} test steps must block failures`).not.toMatch(
      /^        continue-on-error:\s*true\s*$/m,
    );
  }

  const commands = steps.flatMap((step) => (step.run ? [step.run] : []));
  expect(
    commands.join("\n"),
    `${jobName} must not recombine the test commands`,
  ).not.toMatch(/npm test\s+--\s+--run\s*[;&|]/);
  expect(
    job.split(PERF_COMMAND).length - 1,
    `${jobName} job must have exactly one serialized perf command`,
  ).toBe(1);
  expect(
    workflow,
    `${jobName} workflow must not invoke the removed perf package script`,
  ).not.toContain(`npm run ${PERF_SCRIPT}`);

  if (release) {
    const sideEffect = steps.findIndex(
      (step) =>
        step.raw.includes("npm publish") ||
        step.raw.includes("action-gh-release"),
    );
    expect(
      sideEffect,
      "release must retain a publish or release side effect",
    ).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(perf[0])).toBeLessThan(sideEffect);
  }
}

describe("subagent-lock test contract", () => {
  it("keeps all functional Vitest scripts explicitly out of perf", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      scripts: Record<string, string>;
    };

    for (const [name, expectedPrefix] of Object.entries(FUNCTIONAL_SCRIPTS)) {
      const command = pkg.scripts[name];
      expect(command, `missing ${name}`).toBeTypeOf("string");
      const commandTokens = tokens(command);
      expect(commandTokens.slice(0, expectedPrefix.length)).toEqual(
        expectedPrefix,
      );
      const excludeIndexes = commandTokens.flatMap((token, index) =>
        token === "--exclude" ? [index] : [],
      );
      expect(
        excludeIndexes,
        `${name} must have exactly one perf exclusion`,
      ).toHaveLength(1);
      expect(commandTokens[excludeIndexes[0] + 1]).toBe(QUOTED_PERF_GLOB);
      expect(
        commandTokens.filter((token) => token.includes(PERF_GLOB)),
      ).toEqual([QUOTED_PERF_GLOB]);
      expect(command).not.toMatch(
        new RegExp(`(?:${PERF_TARGET}|${PERF_SCRIPT}|--ci|threshold)`, "i"),
      );
    }

    for (const [name, command] of Object.entries(pkg.scripts)) {
      if (/(?:^|\s)vitest(?:\s|$)/.test(command)) {
        expect(
          [...Object.keys(FUNCTIONAL_SCRIPTS), CONTRACT_SCRIPT],
          `unclassified Vitest script: ${name}`,
        ).toContain(name);
      }
    }
  });

  it("keeps the contract script out of perf and its paths existing", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      scripts: Record<string, string>;
    };
    const command = pkg.scripts[CONTRACT_SCRIPT];
    expect(command).toMatch(/^vitest run /);
    expect(command).toContain(`--exclude ${QUOTED_PERF_GLOB}`);

    // Vitest skips a path that matches no file without an error, so a renamed test would drop out unnoticed.
    const paths = tokens(command)
      .slice(2)
      .filter((token) => !token.startsWith("--") && token !== QUOTED_PERF_GLOB);
    expect(paths.filter((path) => !existsSync(join(REPO_ROOT, path)))).toEqual([]);
  });

  it("does not publish a subagent-lock benchmark script", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      scripts: Record<string, string>;
    };

    expect(pkg.scripts).not.toHaveProperty(PERF_SCRIPT);
  });

  it("keeps CI and release as ordered, blocking functional and serialized perf gates", () => {
    const ci = readRepoFile(".github/workflows/ci.yml");

    assertWorkflowCommands(ci, "test-shard", SHARD_FUNCTIONAL_RUN);
    const shardJob = extractJob(ci, "test-shard");
    expect(shardJob).toMatch(/^        shard: \[1, 2, 3\]$/m);
    const shardPerf = extractSteps(shardJob).find(
      (step) => step.run === PERF_COMMAND,
    );
    expect(shardPerf?.raw, "perf step must run only in shard 1, and only after a successful install").toMatch(
      /^        if: \$\{\{ !cancelled\(\) && steps\.install\.outcome == 'success' && matrix\.shard == 1 \}\}$/m,
    );
    assertWorkflowCommands(ci, "release", FUNCTIONAL_RUN, true);
    // Build reports its own failures early. "Test" is a required check of its own on dev, so failed tests still block a merge there.
    expect(extractJob(ci, "build")).toMatch(/^    needs: lint-and-typecheck$/m);
    const required = extractJob(ci, "test");
    expect(required).toMatch(/^    name: Test$/m);
    expect(required).toMatch(/^    needs: \[test-shard, sqlite-fallback, team-restart-tmux\]$/m);
    expect(required).toContain('"${{ needs.sqlite-fallback.result }}" = "success"');
    expect(required).toContain('"${{ needs.team-restart-tmux.result }}" = "success"');
    expect(required).toMatch(/^    if: always\(\)/m);
    expect(required).toContain('"${{ needs.test-shard.result }}" = "success"');
  });
});
