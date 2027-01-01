import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withWriteOrigin } from "../../lib/write-origin.js";
import { _getAllToolNamesForTests, createOmcToolsServer } from "../omc-tools-server.js";

vi.mock("../../lib/write-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/write-origin.js")>();
  return { ...actual, withWriteOrigin: vi.fn(actual.withWriteOrigin) };
});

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

  describe("write origin of in-process tool calls", () => {
    let root: string;

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-tool-origin-")));
      vi.mocked(withWriteOrigin).mockClear();
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    type RegisteredTool = { handler: (args: unknown, extra: unknown) => Promise<unknown> };
    const toolOf = (server: ReturnType<typeof createOmcToolsServer>): RegisteredTool => {
      const registered = (server.instance as unknown as { _registeredTools: Record<string, RegisteredTool> })
        ._registeredTools;
      const tool = registered.notepad_read;
      expect(tool).toBeDefined();
      return tool;
    };

    it("writes from the session directory when the call has no workingDirectory", async () => {
      const session = join(root, "session");
      const server = createOmcToolsServer({ workingDirectory: session });

      await toolOf(server).handler({}, {});

      expect(withWriteOrigin).toHaveBeenCalledWith(resolve(session), expect.any(Function));
    });

    it("writes from the call's own workingDirectory when it has one", async () => {
      const session = join(root, "session");
      const other = join(root, "other");
      const server = createOmcToolsServer({ workingDirectory: session });

      await toolOf(server).handler({ workingDirectory: other }, {});

      expect(withWriteOrigin).toHaveBeenCalledWith(resolve(other), expect.any(Function));
      expect(withWriteOrigin).not.toHaveBeenCalledWith(resolve(session), expect.any(Function));
    });

    it("runs without a write origin when there is neither a session nor a call directory", async () => {
      const server = createOmcToolsServer();

      await toolOf(server).handler({}, {});

      expect(withWriteOrigin).not.toHaveBeenCalled();
    });
  });
});
