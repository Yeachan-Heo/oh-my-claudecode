import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { recordHandbackReport, resolveSubagentReport } from "../report-source.js";

const SESSION = "sess-report-source";

describe("subagent report source", () => {
  let root: string;
  let reportsDir: string;

  beforeEach(() => {
    root = join(mkdtempSync(join(tmpdir(), "report-source-")), ".omc");
    reportsDir = join(root, "state", "sessions", SESSION, "subagent-reports");
  });

  afterEach(() => {
    rmSync(join(root, ".."), { recursive: true, force: true });
  });

  it("writes the handback report for a valid agent id with owner-only permissions", () => {
    expect(recordHandbackReport(root, SESSION, "ag-1", "## Verification Report")).toBe(true);

    const file = join(reportsDir, "ag-1.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ message: "## Verification Report" });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it.each(["", "../escape", "a/b", "a".repeat(129), "with space"])("refuses the agent id %j", (agentId) => {
    expect(recordHandbackReport(root, SESSION, agentId, "report")).toBe(false);
    expect(existsSync(reportsDir)).toBe(false);
  });

  it("prefers the handback report over last_assistant_message", () => {
    recordHandbackReport(root, SESSION, "ag-2", "handback text");
    expect(resolveSubagentReport(root, SESSION, "ag-2", { last_assistant_message: "Done." })).toEqual({
      text: "handback text",
      source: "handback",
    });
  });

  it("falls back to last_assistant_message when no handback report exists", () => {
    expect(resolveSubagentReport(root, SESSION, "ag-3", { last_assistant_message: "Done." })).toEqual({
      text: "Done.",
      source: "last_assistant_message",
    });
  });

  it("returns empty text when neither source has a report", () => {
    expect(resolveSubagentReport(root, SESSION, "ag-4", {})).toEqual({
      text: "",
      source: "last_assistant_message",
    });
  });

  it("does not read handback reports without a session id", () => {
    recordHandbackReport(root, SESSION, "ag-5", "handback text");
    expect(resolveSubagentReport(root, undefined, "ag-5", { last_assistant_message: "Done." })).toEqual({
      text: "Done.",
      source: "last_assistant_message",
    });
  });
});
