import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLAN_OUTPUT_DIRECTORY,
  DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE,
  resolvePlanOutputPath,
} from "../plan-output.js";

const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const skill = readFileSync(
  join(REPO_ROOT, "skills", "plan", "SKILL.md"),
  "utf8",
);
const copyStart = skill.indexOf("**Plan copy (`planOutput`)**");
const copySection = skill.slice(copyStart, skill.indexOf("</Steps>"));

// Example rows: `| kind | template | expected path with directory docs/plans |`
const exampleRows = copySection
  .split("\n")
  .filter((line) => line.startsWith("| `"))
  .map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replace(/^`|`$/g, "")),
  );

describe("plan skill copy rules", () => {
  it("sits after the final save of the plan", () => {
    expect(copyStart).toBeGreaterThan(skill.indexOf("Drafts go to"));
  });

  it("uses the defaults of plan-output.ts", () => {
    expect(skill).toContain(`\`${DEFAULT_PLAN_OUTPUT_DIRECTORY}\``);
    expect(copySection).toContain(
      `\`${DEFAULT_PLAN_OUTPUT_FILENAME_TEMPLATE}\``,
    );
  });

  it("copies only on an explicit planOutput.directory in raw config files", () => {
    expect(copySection).toContain("planOutput.directory");
    expect(copySection).toContain("Defaults do not count");
    expect(copySection).toContain(".claude/omc.jsonc");
    expect(copySection).toContain("claude-omc/config.jsonc");
  });

  it("runs in pending approval and keeps the original in .omc/plans", () => {
    expect(copySection).toContain("pending approval");
    expect(copySection).toContain("The original always stays in `.omc/plans/`");
  });

  it("rejects directories that are absolute, traversing or outside the repository", () => {
    expect(copySection).toContain("absolute");
    expect(copySection).toContain("contains `..`");
    expect(copySection).toContain("outside the repository root");
  });

  it("never overwrites another file with the same name and reports it", () => {
    expect(copySection).toContain("never overwrite");
    expect(copySection).toContain("another file holds the name");
  });

  it("lets the plan copy through the planning boundary, and only that write", () => {
    expect(copySection).toContain("This copy is the one write the planning boundary allows.");
    expect(skill).toContain("The only exception is the plan copy under `planOutput`");
    expect(skill).toContain("plus the plan copy under `planOutput`");
  });

  it("has example rows", () => {
    expect(exampleRows.length).toBeGreaterThanOrEqual(5);
  });

  it.each(exampleRows)(
    "renders kind %s with template %s as plan-output.ts does",
    (kind, template, expected) => {
      expect(
        resolvePlanOutputPath(kind, {
          planOutput: { directory: "docs/plans", filenameTemplate: template },
        }),
      ).toBe(expected);
    },
  );
});
