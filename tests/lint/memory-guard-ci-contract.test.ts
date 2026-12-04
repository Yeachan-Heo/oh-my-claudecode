import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const TEST_TARGET = "tests/tools/memory-guard.test.ts";
const TEST_COMMAND = `npm exec vitest -- run ${TEST_TARGET} --fileParallelism=false --maxWorkers=1`;

function readRepoFile(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf8");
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
  const nextJob = remainder.slice(1).search(/^ {2}[\w-]+:\s*$/m);
  return nextJob < 0 ? remainder : remainder.slice(0, nextJob + 1);
}

type WorkflowStep = { raw: string; run?: string };

function extractSteps(job: string): WorkflowStep[] {
  const stepStarts = [...job.matchAll(/^ {6}- (?=name:|uses:|run:)/gm)].map(
    (match) => match.index!,
  );
  return stepStarts.map((start, index) => {
    const raw = job.slice(start, stepStarts[index + 1]);
    const inlineRun = raw
      .match(/^ {8}run:\s*([^\n|>][^\n]*)$/m)?.[1]
      ?.trim();
    const blockRun = raw.match(
      /^ {8}run:\s*[>|][-+]?\s*\n((?: {10}.*\n?)*)/m,
    )?.[1];
    const run = inlineRun ?? blockRun?.replace(/^ {10}/gm, "").trim();
    return { raw, run };
  });
}

describe("memory-guard test contract", () => {
  it("keeps CI and release as ordered, excluding memory-guard from functional and running it serially", () => {
    const ci = readRepoFile(".github/workflows/ci.yml");

    for (const jobName of ["test", "release"]) {
      const job = extractJob(ci, jobName);
      expect(job).toMatch(/^ {4}runs-on: ubuntu-latest$/m);

      const steps = extractSteps(job);
      const functional = steps.filter((step) =>
        step.run?.includes("npm test -- --run"),
      );
      const memoryGuard = steps.filter((step) =>
        step.run?.includes(TEST_TARGET),
      );

      expect(
        functional,
        `${jobName} must have one functional package step`,
      ).toHaveLength(1);
      expect(
        memoryGuard,
        `${jobName} must have one serialized memory-guard step`,
      ).toHaveLength(1);
      expect(functional[0].run).toContain("npm test -- --run");
      expect(memoryGuard[0].run).toBe(TEST_COMMAND);
      expect(functional[0]).not.toBe(memoryGuard[0]);
      expect(steps.indexOf(functional[0])).toBeLessThan(
        steps.indexOf(memoryGuard[0]),
      );

      // Verify memory-guard step does not continue on error
      expect(
        memoryGuard[0].raw,
        `${jobName} memory-guard step must block failures`,
      ).not.toMatch(/^ {8}continue-on-error:\s*true\s*$/m);

      // Verify functional tests have EXCLUDE_MEMORY_GUARD env var
      expect(
        functional[0].raw,
        `${jobName} functional tests must set EXCLUDE_MEMORY_GUARD=true`,
      ).toContain("EXCLUDE_MEMORY_GUARD: 'true'");

      // Verify the command is not recombined
      const commands = steps.flatMap((step) => (step.run ? [step.run] : []));
      expect(
        commands.join("\n"),
        `${jobName} must not recombine the test commands`,
      ).not.toMatch(/npm test\s+--\s+--run\s*[;&|]/);

      // Verify exactly one memory-guard command
      expect(
        job.split(TEST_COMMAND).length - 1,
        `${jobName} job must have exactly one serialized memory-guard command`,
      ).toBe(1);
    }
  });

  it("excludes memory-guard tests from functional vitest runs locally", () => {
    const vitestConfig = readRepoFile("vitest.config.ts");
    expect(vitestConfig).toContain("EXCLUDE_MEMORY_GUARD");
    expect(vitestConfig).toContain("tests/tools/memory-guard.test.ts");
  });
});
