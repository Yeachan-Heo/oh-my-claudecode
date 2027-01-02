import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

  describe("OMC_ONLY_TOOLS in the in-process server", () => {
    const VARIABLES = ["OMC_ONLY_TOOLS", "OMC_MEMORY", "OMC_MEMORY_PROJECT"];
    const REPLY = { content: [{ type: "text" as const, text: "ok" }], isError: false };
    const saved = new Map<string, string | undefined>();
    let base: string;
    let project: string;
    let other: string;

    /** Sets the variables, then loads the memory tool and the server afresh, so both read that environment. */
    async function loadWith(env: Record<string, string>) {
      Object.assign(process.env, env);
      vi.resetModules();
      const memory = await import("../../tools/memory-save.js");
      const server = await import("../omc-tools-server.js");
      return { memory, server };
    }

    type Registered = { handler: (args: unknown, extra: unknown) => Promise<unknown> };
    const registeredTool = (server: { instance: unknown }, name: string): Registered => {
      const registered = (server.instance as unknown as { _registeredTools: Record<string, Registered> })._registeredTools[name];
      expect(registered).toBeDefined();
      return registered;
    };

    /** The directory each call of the spied handler received as its workingDirectory, in call order. */
    const directoriesOf = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map(([input]) => (input as { workingDirectory?: string }).workingDirectory);

    beforeEach(() => {
      for (const key of VARIABLES) {
        saved.set(key, process.env[key]);
        delete process.env[key];
      }
      base = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-tool-group-")));
      project = join(base, "project");
      other = join(base, "other");
      mkdirSync(project);
      mkdirSync(other);
    });

    afterEach(() => {
      for (const key of VARIABLES) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      vi.resetModules();
      rmSync(base, { recursive: true, force: true });
    });

    it("lists only the memory group", async () => {
      const { server } = await loadWith({ OMC_ONLY_TOOLS: "memory" });

      expect(server._getAllToolNamesForTests().sort()).toEqual([
        "mcp__t__memory_entry",
        "mcp__t__memory_save",
        "mcp__t__recall_search",
      ]);
    }, 30_000);

    it("binds each call of the group to the directory of its server, whatever workingDirectory the call gives", async () => {
      const { memory, server } = await loadWith({ OMC_ONLY_TOOLS: "memory" });
      const save = vi.spyOn(memory.memorySaveTool, "handler").mockResolvedValue(REPLY);
      const inProcess = server.createOmcToolsServer({ workingDirectory: project });

      await registeredTool(inProcess, "memory_save").handler({ title: "Cache", content: "Use Redis.", workingDirectory: other }, {});

      expect(directoriesOf(save)).toEqual([project]);
    }, 30_000);

    it("writes each server's calls to its own project", async () => {
      const { memory, server } = await loadWith({ OMC_ONLY_TOOLS: "memory" });
      const save = vi.spyOn(memory.memorySaveTool, "handler").mockResolvedValue(REPLY);
      const first = server.createOmcToolsServer({ workingDirectory: project });
      const second = server.createOmcToolsServer({ workingDirectory: other });
      const args = { title: "Cache", content: "Use Redis." };

      await registeredTool(first, "memory_save").handler(args, {});
      await registeredTool(second, "memory_save").handler(args, {});

      expect(directoriesOf(save)).toEqual([project, other]);
    }, 30_000);

    it("refuses a call of the group when OMC_MEMORY_PROJECT names no project, and runs nothing", async () => {
      const { memory, server } = await loadWith({ OMC_ONLY_TOOLS: "memory", OMC_MEMORY_PROJECT: join(base, "missing") });
      const save = vi.spyOn(memory.memorySaveTool, "handler").mockResolvedValue(REPLY);
      const inProcess = server.createOmcToolsServer({ workingDirectory: project });

      const result = await registeredTool(inProcess, "memory_save").handler({ title: "Cache", content: "Use Redis." }, {});

      expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("Memory refused") }] });
      expect(save).not.toHaveBeenCalled();
    }, 30_000);

    it("refuses to load with an unknown group, naming it", async () => {
      Object.assign(process.env, { OMC_ONLY_TOOLS: "nosuchgroup" });
      vi.resetModules();

      await expect(import("../omc-tools-server.js")).rejects.toThrow("nosuchgroup");
    }, 30_000);

    it("lists the full set of tools without OMC_ONLY_TOOLS, and no memory tool without OMC_MEMORY=1", async () => {
      const { server } = await loadWith({});
      const names = server._getAllToolNamesForTests();

      expect(names).toContain("mcp__t__notepad_read");
      expect(names).not.toContain("mcp__t__memory_save");
    }, 30_000);
  });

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
