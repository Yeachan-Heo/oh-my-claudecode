/**
 * Unit tests for the Herdr team runtime backend (src/team/herdr-session.ts)
 * and the provider classification helpers (src/team/tmux-session.ts).
 *
 * The Herdr CLI is faked through the injectable execFn — no binary needed.
 * Live integration lives in herdr-session-realherdr.test.ts.
 */

import { describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTeamConfig } from "../../config/loader.js";
import * as core from "../herdr-core.js";
import {
  HerdrError,
  HERDR_TEAM_WORKSPACE_LABEL_PREFIX,
  buildPaneReadArgs,
  buildTabCreateArgs,
  buildWorkspaceCreateArgs,
  captureHerdrWorkerPane,
  destroyHerdrTeam,
  herdrCreateTeamWorkspace,
  herdrCreateWorkerTab,
  herdrPaneWorkspaceMembership,
  herdrRunPaneCommand,
  herdrSendKey,
  herdrSendPrompt,
  herdrWorkspaceIdFromPaneId,
  herdrWorkspaceIdFromSessionTarget,
  isHerdrWorkerAlive,
  listHerdrCoreAgents,
  listHerdrTeams,
  parseHerdrEnvelope,
  resolveHerdrBinary,
  teardownHerdrWorker,
} from "../herdr-session.js";
import {
  createTeamSession,
  isHerdrPaneId,
  isHerdrSessionTarget,
  providerForTeamTarget,
  resolveTeamMultiplexer,
  sendTeamPaneKey,
} from "../tmux-session.js";

const { spawnCalls } = vi.hoisted(() => ({ spawnCalls: [] as unknown[][] }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => {
    spawnCalls.push(args);
    return { on: () => undefined, unref: () => undefined };
  },
}));

function envelope(id: string, result: unknown): string {
  return JSON.stringify({ id, result });
}

/** Fake exec implementation scripting replies by argv inspection. */
function fakeExec(
  script: (args: string[]) => {
    stdout?: string;
    stderr?: string;
    fail?: Error & { stderr?: string };
  },
) {
  const calls: string[][] = [];
  const fn = (_bin: string, args: string[]) => {
    calls.push(args);
    const reply = script(args);
    if (reply.fail) return Promise.reject(reply.fail);
    return Promise.resolve({
      stdout: reply.stdout ?? "",
      stderr: reply.stderr ?? "",
    });
  };
  return { fn: fn as never, calls };
}

describe("herdr-core team transport", () => {
  const workspace = `hc${"a".repeat(32)}`;
  const pane = `${workspace}:t1b`;

  it("keeps the core target inside tmux even with a window request", async () => {
    const create = vi.spyOn(core, "createCoreWorkspace").mockResolvedValue(workspace);
    vi.stubEnv("TMUX", "/tmp/unused,1,0");
    vi.stubEnv("TMUX_PANE", "%3");
    try {
      const session = await createTeamSession("alpha", 0, process.cwd(), {
        multiplexer: "herdr-core", newWindow: true,
      });
      expect(session.sessionName).toBe(`herdr:${workspace}`);
      expect(session.leaderPaneId).toBe("");
      expect(session.tmuxServerIdentity).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      create.mockRestore();
    }
  });

  it("reads finished terminals only within the team without treating them as live", async () => {
    const { fn, calls } = fakeExec(([cmd, ...args]) => {
      if (cmd === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (cmd === "read") return { stdout: "startup failed" };
      const terminals = args.includes("--all") && args.includes(`omc.team=${workspace}`)
        ? [{ address: "t1b", state: "finished" }] : [];
      return { stdout: JSON.stringify({ terminals }) };
    });
    const opts = { execFn: fn };
    expect(await captureHerdrWorkerPane(pane, 10, opts)).toBe("startup failed");
    expect(await isHerdrWorkerAlive(pane, opts)).toBe(false);
    await expect(herdrSendPrompt(pane, "work", opts)).rejects.toThrow(/foreign/);
    await teardownHerdrWorker(pane, opts);
    expect(calls.filter(([cmd]) => cmd !== "ls" && cmd !== "server")).toEqual([
      ["read", "core-a/t1b", "--lines", "10"],
    ]);
  });

  it("lists only live labelled team worker terminals for the rate-limit detector", async () => {
    const terminals = [
      { address: "t1b", state: "live", name: "worker-1-abcd1234", labels: { "omc.team": workspace, "omc.worker": "worker-1" } },
      { address: "t2c", state: "finished", labels: { "omc.team": workspace, "omc.worker": "worker-2" } },
      { address: "t3d", state: "live", labels: { other: "value" } },
      { address: "box/t4e", state: "live", labels: { "omc.team": workspace, "omc.worker": "worker-3" } },
      { address: "t5f", state: "live", labels: { "omc.team": "not-a-workspace", "omc.worker": "worker-4" } },
    ];
    const { fn, calls } = fakeExec(() => ({ stdout: JSON.stringify({ terminals }) }));
    await expect(listHerdrCoreAgents({ execFn: fn })).resolves.toEqual([
      { pane_id: pane, name: "worker-1-abcd1234" },
    ]);
    expect(calls).toEqual([["ls", "--json"]]);
  });

  it("binds core commands to the observed core identity", async () => {
    let currentCore = "core-a";
    const terminals = [{ address: "t1b", state: "live" }];
    const { fn, calls } = fakeExec((args) => {
      if (args[0] === "server" && args[1] === "status") {
        return { stdout: JSON.stringify({ core: { id: currentCore } }) };
      }
      if (args[0] === "ls") return { stdout: JSON.stringify({ terminals }) };
      if (args[0] === "read") {
        if (!args[1].startsWith(`${currentCore}/`)) {
          return { fail: Object.assign(new Error("machine_unknown")) };
        }
        return { stdout: "screen" };
      }
      return { fail: new Error(`unexpected hc call: ${args.join(" ")}`) };
    });
    const opts = { execFn: fn };
    expect(await captureHerdrWorkerPane(pane, 10, opts)).toBe("screen");
    expect(calls.find(([cmd]) => cmd === "read")).toEqual([
      "read",
      "core-a/t1b",
      "--lines",
      "10",
    ]);

    // If the core switches after the identity lookup, the bound address is rejected.
    const switched = fakeExec((args) => {
      if (args[0] === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (args[0] === "ls") {
        currentCore = "core-b";
        return { stdout: JSON.stringify({ terminals }) };
      }
      if (args[0] === "read") {
        return args[1].startsWith(`${currentCore}/`)
          ? { stdout: "screen" }
          : { fail: Object.assign(new Error("machine_unknown")) };
      }
      return { fail: new Error(`unexpected hc call: ${args.join(" ")}`) };
    });
    await expect(captureHerdrWorkerPane(pane, 10, { execFn: switched.fn })).rejects.toThrow(/machine_unknown/);
  });

  it.skipIf(process.platform === "win32")("routes core navigation keys through the core transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-hc-"));
    const log = join(dir, "calls.log");
    const script = join(dir, "hc");
    writeFileSync(script, [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${log}"`,
      'if [ "$1" = "server" ]; then printf \'{"core":{"id":"core-a"}}\';',
      'elif [ "$1" = "ls" ]; then printf \'{"terminals":[{"address":"t1b","state":"live"}]}\';',
      "fi",
      "",
    ].join("\n"));
    chmodSync(script, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}:${originalPath ?? ""}`;
    try {
      await sendTeamPaneKey(pane, "Down");
      await sendTeamPaneKey(pane, "Enter");
      await expect(sendTeamPaneKey(pane, "C-u")).rejects.toThrow(/core_unsupported_send_key/);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "server status --json",
        `ls --label omc.team=${workspace} --json`,
        "keys core-a/t1b down",
        "server status --json",
        `ls --label omc.team=${workspace} --json`,
        "keys core-a/t1b enter",
      ]);
    } finally {
      process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("destroys every terminal scoped to the core team workspace", async () => {
    const otherWorkspace = `hc${"b".repeat(32)}`;
    let live = [
      { workspace, address: "t1b", state: "live" },
      { workspace, address: "t2c", state: "live" },
      { workspace: otherWorkspace, address: "t3d", state: "live" },
    ];
    const { fn, calls } = fakeExec((args) => {
      if (args[0] === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (args[0] === "ls") {
        const label = args[args.indexOf("--label") + 1];
        return {
          stdout: JSON.stringify({
            terminals: live
              .filter((terminal) => label === `omc.team=${terminal.workspace}`)
              .map(({ address, state }) => ({ address, state })),
          }),
        };
      }
      if (args[0] === "kill") {
        const address = String(args[1]).split("/").at(-1);
        live = live.filter((terminal) => terminal.address !== address);
        return { stdout: "" };
      }
      return {
        fail: Object.assign(new Error(`unexpected hc call: ${args.join(" ")}`)),
      };
    });

    await destroyHerdrTeam(workspace, { execFn: fn });

    expect(calls.filter(([cmd]) => cmd === "kill")).toEqual([
      ["kill", "core-a/t1b"],
      ["kill", "core-a/t2c"],
    ]);
    expect(live).toEqual([
      { workspace: otherWorkspace, address: "t3d", state: "live" },
    ]);
    expect(calls.every(([cmd]) => cmd === "server" || cmd === "ls" || cmd === "kill")).toBe(true);
    for (const call of calls.filter(([cmd]) => cmd === "ls")) {
      expect(call).toEqual([
        "ls",
        "--label",
        `omc.team=${workspace}`,
        "--json",
      ]);
    }
  });

  it("propagates core teardown inventory and kill failures", async () => {
    const inventoryFailure = Object.assign(new Error("inventory failed"));
    const failingInventory = fakeExec(() => ({ fail: inventoryFailure }));
    await expect(
      destroyHerdrTeam(workspace, { execFn: failingInventory.fn }),
    ).rejects.toThrow(/inventory failed/);
    expect(failingInventory.calls.some(([cmd]) => cmd === "kill")).toBe(false);

    const killFailure = Object.assign(new Error("kill failed"));
    let listed = 0;
    const failingKill = fakeExec((args) => {
      if (args[0] === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (args[0] === "ls") {
        listed += 1;
        return {
          stdout: JSON.stringify({
            terminals: [
              { address: "t1b", state: "live" },
              { address: "t2c", state: "live" },
            ],
          }),
        };
      }
      if (args[0] === "kill") return { fail: killFailure };
      return { stdout: "" };
    });

    await expect(
      destroyHerdrTeam(workspace, { execFn: failingKill.fn }),
    ).rejects.toThrow(/kill failed/);
    expect(listed).toBe(2);
    expect(failingKill.calls.filter(([cmd]) => cmd === "kill")).toEqual([
      ["kill", "core-a/t1b"],
    ]);
  });

  it("aborts core teardown when the ownership inventory fails before a kill", async () => {
    const inventoryFailure = Object.assign(new Error("inventory failed"));
    let lsCalls = 0;
    const { fn, calls } = fakeExec((args) => {
      if (args[0] === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (args[0] === "ls") {
        lsCalls += 1;
        if (lsCalls === 1) {
          return {
            stdout: JSON.stringify({
              terminals: [
                { address: "t1b", state: "live" },
                { address: "t2c", state: "live" },
              ],
            }),
          };
        }
        return { fail: inventoryFailure };
      }
      if (args[0] === "kill") {
        return { fail: new Error("kill must not run without ownership proof") };
      }
      return { fail: new Error(`unexpected hc call: ${args.join(" ")}`) };
    });

    await expect(destroyHerdrTeam(workspace, { execFn: fn })).rejects.toThrow(
      /inventory failed/,
    );
    expect(lsCalls).toBe(2);
    expect(calls.filter(([cmd]) => cmd === "kill")).toEqual([]);
    expect(
      calls.filter(([cmd]) => cmd === "ls").every((call) =>
        call.includes(`omc.team=${workspace}`),
      ),
    ).toBe(true);
  });

  it("accepts herdr-core in team config without accepting the hc executable name", () => {
    expect(() => validateTeamConfig({ team: { ops: { multiplexer: "herdr-core" } } })).not.toThrow();
    const invalid = JSON.parse('{"team":{"ops":{"multiplexer":"hc"}}}');
    expect(() => validateTeamConfig(invalid)).toThrow(/team\.ops\.multiplexer/);
  });

  it("elects hc independently and preserves the transport after reload", () => {
    expect(resolveTeamMultiplexer(undefined, { OMC_TEAM_MULTIPLEXER: "herdr-core" })).toBe("herdr-core");
    expect(resolveTeamMultiplexer("herdr-core", { OMC_TEAM_MULTIPLEXER: "herdr" })).toBe("herdr-core");
    expect(herdrWorkspaceIdFromSessionTarget(`herdr:${workspace}`)).toBe(workspace);
    expect(isHerdrPaneId(pane)).toBe(true);
    expect(isHerdrPaneId(`${workspace}:worker`)).toBe(false);
    expect(providerForTeamTarget(`herdr:${workspace}`, pane)).toBe("herdr");
  });

  it("allocates a labelled terminal and uses its core-bound address for worker operations", async () => {
    const { fn, calls } = fakeExec(([cmd]) => {
      const terminal = { address: "t1b", state: "live" };
      if (cmd === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      if (cmd === "run") return { stdout: JSON.stringify(terminal) };
      if (cmd === "ls") return { stdout: JSON.stringify({ terminals: [terminal] }) };
      return { stdout: "screen" };
    });
    const opts = { execFn: fn };
    expect((await herdrCreateWorkerTab(workspace, "/repo", "worker-1", opts)).paneId).toBe(pane);
    expect(calls[0]).toEqual(expect.arrayContaining(["--bg", "--no-parent", "/repo", `omc.team=${workspace}`, "omc.worker=worker-1"]));
    expect(await herdrPaneWorkspaceMembership(pane, workspace, opts)).toBe("member");
    await herdrRunPaneCommand(pane, "exec cat", opts);
    await herdrSendPrompt(pane, "--help", opts);
    await herdrSendKey(pane, "ctrl+c", opts);
    expect(await captureHerdrWorkerPane(pane, 10, opts)).toBe("screen");
    expect(await isHerdrWorkerAlive(pane, opts)).toBe(true);
    await teardownHerdrWorker(pane, opts);
    expect(calls.slice(1).filter(([cmd]) => cmd !== "ls" && cmd !== "server")).toEqual([
      ["send", "core-a/t1b", "--", "exec bash -c 'exec cat'"],
      ["send", "core-a/t1b", "--", "--help"],
      ["keys", "core-a/t1b", "ctrl+c"],
      ["read", "core-a/t1b", "--lines", "10"],
      ["kill", "core-a/t1b"],
    ]);
  });

  it("never sends or kills outside the labelled inventory; malformed data is not death", async () => {
    const { fn, calls } = fakeExec((args) => {
      if (args[0] === "server") return { stdout: JSON.stringify({ core: { id: "core-a" } }) };
      return { stdout: '{"terminals":[]}' };
    });
    const opts = { execFn: fn };
    expect(await herdrPaneWorkspaceMembership(pane, workspace, opts)).toBe("foreign");
    await expect(herdrSendPrompt(pane, "work", opts)).rejects.toThrow(/foreign/);
    await teardownHerdrWorker(pane, opts);
    for (const call of calls) {
      if (call[0] === "server") expect(call).toEqual(["server", "status", "--json"]);
      else expect(call).toEqual(["ls", "--label", `omc.team=${workspace}`, "--json"]);
    }
    expect(calls.some(([cmd]) => cmd === "send" || cmd === "kill")).toBe(false);
    const invalid = { execFn: fakeExec(() => ({ stdout: "{}" })).fn };
    expect(await herdrPaneWorkspaceMembership(pane, workspace, invalid)).toBe("unavailable");
    await expect(isHerdrWorkerAlive(pane, invalid)).rejects.toThrow(/Invalid/);
  });
});

describe("herdr argv builders", () => {
  it("workspace create pins cwd, label, and focus", () => {
    expect(buildWorkspaceCreateArgs("/repo", "omc-team-alpha")).toEqual([
      "workspace",
      "create",
      "--cwd",
      "/repo",
      "--label",
      "omc-team-alpha",
      "--no-focus",
    ]);
  });

  it("tab create always pins the workspace and forwards env", () => {
    expect(
      buildTabCreateArgs("w5", "/repo", "worker-1", {
        OMX_TEAM_WORKER: "a/worker-1",
      }),
    ).toEqual([
      "tab",
      "create",
      "--workspace",
      "w5",
      "--cwd",
      "/repo",
      "--label",
      "worker-1",
      "--env",
      "OMX_TEAM_WORKER=a/worker-1",
      "--no-focus",
    ]);
  });

  it("pane read uses the unwrapped recent source", () => {
    expect(buildPaneReadArgs("w5:p2", 80)).toEqual([
      "pane",
      "read",
      "w5:p2",
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
    ]);
  });
});

describe("herdr envelope handling", () => {
  it("parses success and error envelopes", () => {
    expect(
      parseHerdrEnvelope('{"id":"cli:agent:list","result":{"agents":[]}}')
        .result,
    ).toEqual({ agents: [] });
    expect(
      parseHerdrEnvelope(
        '{"id":"x","error":{"code":"server_not_running","message":"down"}}',
      ).error?.code,
    ).toBe("server_not_running");
  });

  it("rejects empty and non-JSON output", () => {
    expect(() => parseHerdrEnvelope("")).toThrow(HerdrError);
    expect(() => parseHerdrEnvelope("not json")).toThrow(HerdrError);
  });

  it("maps spawn errors to typed HerdrError with the CLI error code", async () => {
    const { runHerdr } = await import("../herdr-session.js");
    const fail = Object.assign(new Error("agent_name_taken"), {
      stderr: JSON.stringify({
        error: { code: "agent_name_taken", message: "taken" },
      }),
    });
    const fake = fakeExec(() => ({ fail }));
    await expect(
      runHerdr(["agent", "start", "x"], { env: {}, execFn: fake.fn }),
    ).rejects.toThrow(/agent_name_taken/);
  });

  it("reads the JSON error envelope from stdout when stderr is empty", async () => {
    const { runHerdr } = await import("../herdr-session.js");
    const fail = Object.assign(new Error("Command failed"), {
      stderr: "",
      stdout: JSON.stringify({
        error: { code: "server_not_running", message: "herdr server is not running" },
      }),
    });
    const fake = fakeExec(() => ({ fail }));
    await expect(
      runHerdr(["agent", "list"], { env: {}, execFn: fake.fn }),
    ).rejects.toMatchObject({ code: "server_not_running" });
  });

  it("keeps spawn_failed when stderr is empty and stdout is plain text", async () => {
    const { runHerdr } = await import("../herdr-session.js");
    const fail = Object.assign(new Error("Command failed"), {
      stderr: "",
      stdout: "plain text from a crash",
    });
    const fake = fakeExec(() => ({ fail }));
    await expect(
      runHerdr(["agent", "list"], { env: {}, execFn: fake.fn }),
    ).rejects.toThrow("herdr_spawn_failed: Command failed");
  });

  it("keeps spawn_failed when stderr and stdout are both empty", async () => {
    const { runHerdr } = await import("../herdr-session.js");
    const fail = Object.assign(new Error("Command failed"), { stderr: "", stdout: "" });
    const fake = fakeExec(() => ({ fail }));
    await expect(
      runHerdr(["agent", "list"], { env: {}, execFn: fake.fn }),
    ).rejects.toThrow("herdr_spawn_failed: Command failed");
  });

  it("runs the explicit bin in runHerdr instead of resolving one from env", async () => {
    const { runHerdr } = await import("../herdr-session.js");
    const bins: string[] = [];
    const execFn = (bin: string) => {
      bins.push(bin);
      return Promise.resolve({ stdout: envelope("x", { agents: [] }), stderr: "" });
    };
    await runHerdr(["agent", "list"], {
      bin: "/opt/custom/herdr",
      env: {},
      execFn: execFn as never,
    });
    expect(bins).toEqual(["/opt/custom/herdr"]);
  });

  it("probes, spawns and polls through the explicit bin passed to ensureHerdrServer", async () => {
    const { ensureHerdrServer } = await import("../herdr-session.js");
    spawnCalls.length = 0;
    const bins: string[] = [];
    const execFn = (bin: string) => {
      bins.push(bin);
      if (bins.length === 1) {
        return Promise.reject(
          Object.assign(new Error("Command failed"), {
            stderr: "",
            stdout: JSON.stringify({
              error: { code: "server_not_running", message: "herdr server is not running" },
            }),
          }),
        );
      }
      return Promise.resolve({ stdout: envelope("x", { agents: [] }), stderr: "" });
    };
    await expect(
      ensureHerdrServer({ bin: "/opt/custom/herdr", env: {}, execFn: execFn as never }),
    ).resolves.toBe("started");
    expect(bins).toEqual(["/opt/custom/herdr", "/opt/custom/herdr"]);
    expect(spawnCalls).toEqual([["/opt/custom/herdr", ["server"], expect.anything()]]);
  });
});

describe("herdr binary resolution", () => {
  it("falls back to PATH herdr when the pin is not an existing absolute file", () => {
    expect(resolveHerdrBinary({})).toBe("herdr");
    expect(
      resolveHerdrBinary({ HERDR_BIN_PATH: "/opt/herdr/does-not-exist" }),
    ).toBe("herdr");
    expect(resolveHerdrBinary({ HERDR_BIN_PATH: "relative/herdr" })).toBe(
      "herdr",
    );
  });
});

describe("provider classification", () => {
  it("classifies herdr panes and sessions", () => {
    expect(isHerdrPaneId("w5:p2")).toBe(true);
    expect(isHerdrPaneId("%12")).toBe(false);
    expect(isHerdrPaneId("w5:")).toBe(false);
    expect(isHerdrSessionTarget("herdr:w5")).toBe(true);
    expect(isHerdrSessionTarget("cmux:workspace")).toBe(false);
  });

  it("herdr panes never fall through to the cmux branch", () => {
    expect(providerForTeamTarget("herdr:w5", "w5:p2")).toBe("herdr");
    expect(providerForTeamTarget(undefined, "w5:p2")).toBe("herdr");
    expect(providerForTeamTarget("cmux:ws", "surface-1")).toBe("cmux");
    expect(providerForTeamTarget("omc-team-x:1", "%3")).toBe("tmux");
    expect(providerForTeamTarget(undefined, undefined)).toBe("tmux");
  });

  it("resolves the multiplexer from env before config", () => {
    expect(
      resolveTeamMultiplexer(undefined, { OMC_TEAM_MULTIPLEXER: "herdr" }),
    ).toBe("herdr");
    expect(
      resolveTeamMultiplexer(undefined, { OMC_TEAM_MULTIPLEXER: "tmux" }),
    ).toBe("tmux");
    expect(
      resolveTeamMultiplexer("herdr", { OMC_TEAM_MULTIPLEXER: "tmux" }),
    ).toBe("herdr");
    expect(resolveTeamMultiplexer(undefined, {})).toBe("tmux");
  });
});

describe("herdr id derivation", () => {
  it("derives workspace ids from pane ids and session targets", () => {
    expect(herdrWorkspaceIdFromPaneId("w5:p12")).toBe("w5");
    expect(herdrWorkspaceIdFromSessionTarget("herdr:w5")).toBe("w5");
    expect(() => herdrWorkspaceIdFromPaneId("%12")).toThrow(HerdrError);
    expect(() => herdrWorkspaceIdFromSessionTarget("omc-team-x:1")).toThrow(
      HerdrError,
    );
  });
});

describe("herdr team operations", () => {
  it("creates the workspace and returns its id", async () => {
    const fake = fakeExec((args) => {
      if (args[1] === "list")
        return { stdout: envelope("cli:agent:list", { agents: [] }) };
      if (args[0] === "workspace" && args[1] === "create") {
        return {
          stdout: envelope("cli:workspace:create", {
            workspace: { workspace_id: "w9" },
          }),
        };
      }
      return { stdout: envelope("cli:ok", { type: "ok" }) };
    });
    const workspaceId = await herdrCreateTeamWorkspace(
      "/repo",
      "omc-team-alpha",
      { env: {}, execFn: fake.fn },
    );
    expect(workspaceId).toBe("w9");
  });

  it("creates a worker tab pinned to the workspace and returns its pane id", async () => {
    const fake = fakeExec((args) => {
      if (args[0] === "tab" && args[1] === "create") {
        return {
          stdout: envelope("cli:tab:create", {
            tab: { tab_id: "w9:t2" },
            root_pane: { pane_id: "w9:p2" },
          }),
        };
      }
      return { stdout: envelope("cli:ok", {}) };
    });
    const tab = await herdrCreateWorkerTab("w9", "/repo", "worker-1", {
      env: {},
      execFn: fake.fn,
    });
    expect(tab).toEqual({ paneId: "w9:p2", tabId: "w9:t2" });
    expect(fake.calls[0]).toContain("--workspace");
    expect(fake.calls[0]).toContain("w9");
  });

  it("delivers commands via pane run and prompts via agent prompt", async () => {
    const fake = fakeExec(() => ({ stdout: envelope("cli:ok", {}) }));
    await herdrRunPaneCommand("w9:p2", "env A=B claude --args", {
      env: {},
      execFn: fake.fn,
    });
    expect(fake.calls[0]).toEqual([
      "pane",
      "run",
      "w9:p2",
      "env A=B claude --args",
    ]);
    await herdrSendPrompt("w9:p2", "do the thing", {
      env: {},
      execFn: fake.fn,
    });
    expect(fake.calls[1]).toEqual(["agent", "prompt", "w9:p2", "do the thing"]);
    await herdrSendKey("w9:p2", "ctrl+c", { env: {}, execFn: fake.fn });
    expect(fake.calls[2]).toEqual(["agent", "send-keys", "w9:p2", "ctrl+c"]);
  });

  it("captures raw pane text (pane read prints plain text on the CLI)", async () => {
    const fake = fakeExec(() => ({ stdout: "line1\nline2" }));
    const text = await captureHerdrWorkerPane("w9:p2", 80, {
      env: {},
      execFn: fake.fn,
    });
    expect(text).toBe("line1\nline2");
  });

  it("proves liveness through the live-agent inventory", async () => {
    const fake = fakeExec(() => ({
      stdout: envelope("cli:agent:list", {
        agents: [{ pane_id: "w9:p2", agent: "claude" }],
      }),
    }));
    expect(
      await isHerdrWorkerAlive("w9:p2", { env: {}, execFn: fake.fn }),
    ).toBe(true);
    expect(
      await isHerdrWorkerAlive("w9:p3", { env: {}, execFn: fake.fn }),
    ).toBe(false);
  });

  it("propagates inventory failures instead of proving death", async () => {
    const fail = Object.assign(new Error("timed out"), {
      stderr: JSON.stringify({
        error: { code: "server_not_running", message: "down" },
      }),
    });
    const fake = fakeExec(() => ({ fail }));
    await expect(
      isHerdrWorkerAlive("w9:p2", { env: {}, execFn: fake.fn }),
    ).rejects.toThrow(HerdrError);
  });

  it("proves pane existence and workspace membership without a live agent", async () => {
    const { buildWorkspacePaneListArgs, herdrPaneWorkspaceMembership } =
      await import("../herdr-session.js");
    expect(buildWorkspacePaneListArgs("w9")).toEqual([
      "pane",
      "list",
      "--workspace",
      "w9",
    ]);
    const fake = fakeExec(() => ({
      stdout: envelope("cli:pane:list", {
        panes: [{ pane_id: "w9:p2", workspace_id: "w9" }],
      }),
    }));
    // No agent occupies w9:p2 in the inventory above; membership still holds.
    expect(
      await herdrPaneWorkspaceMembership("w9:p2", "w9", {
        env: {},
        execFn: fake.fn,
      }),
    ).toBe("member");
    expect(
      await herdrPaneWorkspaceMembership("w1:p1", "w9", {
        env: {},
        execFn: fake.fn,
      }),
    ).toBe("foreign");
    const failing = fakeExec(() => ({
      fail: Object.assign(new Error("boom"), {
        stderr: JSON.stringify({
          error: { code: "workspace_not_found", message: "gone" },
        }),
      }),
    }));
    expect(
      await herdrPaneWorkspaceMembership("w9:p2", "w9", {
        env: {},
        execFn: failing.fn,
      }),
    ).toBe("unavailable");
  });

  it("tears down panes directly and lists teams by label prefix", async () => {
    const fake = fakeExec((args) => {
      if (args[0] === "workspace" && args[1] === "list") {
        return {
          stdout: envelope("cli:workspace:list", {
            workspaces: [
              { workspace_id: "w1", label: "user-own" },
              {
                workspace_id: "w2",
                label: `${HERDR_TEAM_WORKSPACE_LABEL_PREFIX}alpha`,
              },
            ],
          }),
        };
      }
      return { stdout: envelope("cli:ok", { type: "ok" }) };
    });
    await teardownHerdrWorker("w9:p2", { env: {}, execFn: fake.fn });
    expect(fake.calls[0]).toEqual(["pane", "close", "w9:p2"]);
    const teams = await listHerdrTeams({ env: {}, execFn: fake.fn });
    expect(teams).toEqual([
      { workspaceId: "w2", teamName: "alpha", label: "omc-team-alpha" },
    ]);
  });


});
