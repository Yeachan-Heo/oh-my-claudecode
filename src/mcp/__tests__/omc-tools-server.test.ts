import { describe, expect, it, vi } from "vitest";
import { _getAllToolNamesForTests } from "../omc-tools-server.js";

const RETIRED_MERGE_READINESS_TOOLS = [
  "merge_readiness_start",
  "merge_readiness_set_content",
  "merge_readiness_record_answer",
  "merge_readiness_report",
  "merge_readiness_cancel",
];

describe("OMC tools MCP server", () => {
  it("does not register retired merge-readiness tools", () => {
    const toolNames = _getAllToolNamesForTests();

    for (const name of RETIRED_MERGE_READINESS_TOOLS) {
      expect(toolNames).not.toContain(`mcp__t__${name}`);
    }
  });

  it("does not register the skill MCP tools on the in-process server", async () => {
    const saved = process.env.OMC_SKILL_MCP;
    process.env.OMC_SKILL_MCP = "1";
    try {
      vi.resetModules();
      const registry = await import("../tool-registry.js");
      expect(registry.allTools.map((t) => t.name)).toContain("skill_mcp_call");

      const inProcess = await import("../omc-tools-server.js");
      expect(inProcess._getAllToolNamesForTests()).not.toContain("mcp__t__skill_mcp_call");
      expect(inProcess._getAllToolNamesForTests()).not.toContain("mcp__t__skill_mcp_list");
    } finally {
      if (saved === undefined) delete process.env.OMC_SKILL_MCP;
      else process.env.OMC_SKILL_MCP = saved;
    }
  }, 30_000);
});
