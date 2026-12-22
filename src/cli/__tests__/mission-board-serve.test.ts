import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { MissionBoardServeOptions, MissionBoardServer } from "../../hud/mission-board-serve.js";

// The servers the command starts, kept so that the test can answer requests and close them.
const startedServers = vi.hoisted(() => [] as MissionBoardServer[]);
const startedOptions = vi.hoisted(() => [] as Array<MissionBoardServeOptions | undefined>);
vi.mock("../../hud/mission-board-serve.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../hud/mission-board-serve.js")>();
  return {
    ...actual,
    startMissionBoardServer: async (...args: Parameters<typeof actual.startMissionBoardServer>) => {
      startedOptions.push(args[1]);
      const board = await actual.startMissionBoardServer(...args);
      startedServers.push(board);
      return board;
    },
  };
});

// The CLI program is one shared object, so parsed option values persist between parses.
// The --serve checks live in their own file, which vitest loads in a fresh module graph.
const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
const originalServeSwitch = process.env.OMC_MISSION_BOARD_SERVE;
process.env.OMC_CLI_SKIP_PARSE = "1";

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
});

afterEach(() => {
  if (originalServeSwitch === undefined) delete process.env.OMC_MISSION_BOARD_SERVE;
  else process.env.OMC_MISSION_BOARD_SERVE = originalServeSwitch;
  process.exitCode = undefined;
});

async function runMissionBoardServe(
  args: string[],
): Promise<{ errors: string[]; exitCode: typeof process.exitCode }> {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { buildProgram } = await import("../index.js");
    await buildProgram().parseAsync(["node", "omc", "mission-board", ...args]);
    return {
      errors: error.mock.calls.map((call) => String(call[0])),
      exitCode: process.exitCode,
    };
  } finally {
    error.mockRestore();
  }
}

describe("mission-board --serve", () => {
  it("refuses to serve unless OMC_MISSION_BOARD_SERVE=1", async () => {
    delete process.env.OMC_MISSION_BOARD_SERVE;

    const result = await runMissionBoardServe(["--serve"]);

    expect(result.exitCode).toBe(1);
    expect(result.errors.join("\n")).toContain("OMC_MISSION_BOARD_SERVE=1");
  });

  it("passes --session to the live server", async () => {
    process.env.OMC_MISSION_BOARD_SERVE = "1";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const before = startedOptions.length;
    try {
      const result = await runMissionBoardServe(["--serve", "--session", "sessionA"]);
      expect(result.exitCode).toBeUndefined();
      expect(startedOptions[before]).toMatchObject({ session: "sessionA" });
      expect(startedServers.length).toBeGreaterThan(0);
    } finally {
      log.mockRestore();
      await Promise.all(startedServers.splice(0).map((server) => server.close()));
    }
  });

  it("exits 1 for a non-loopback host without --token", async () => {
    process.env.OMC_MISSION_BOARD_SERVE = "1";

    const result = await runMissionBoardServe(["--serve", "--host", "0.0.0.0"]);

    expect(result.exitCode).toBe(1);
    expect(result.errors.join("\n")).toContain("token");
  });

  it("serves with the --token it was given: a request without it is refused, one with it is answered", async () => {
    process.env.OMC_MISSION_BOARD_SERVE = "1";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await runMissionBoardServe(["--serve", "--port", "0", "--token", "t-secret"]);
      expect(result.exitCode).toBeUndefined();
      const board = startedServers[0] as MissionBoardServer | undefined;
      expect(board).toBeDefined();
      if (board === undefined) return;
      expect(log.mock.calls.map((call) => String(call[0]))).toEqual([`Mission board: ${board.url}`]);
      expect((await fetch(`${board.url}snapshot`)).status).toBe(401);
      expect((await fetch(`${board.url}snapshot`, { headers: { authorization: "Bearer t-secret" } })).status).toBe(200);
    } finally {
      log.mockRestore();
      await Promise.all(startedServers.splice(0).map((server) => server.close()));
    }
  });
});
