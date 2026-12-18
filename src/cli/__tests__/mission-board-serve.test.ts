import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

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

  it("exits 1 for a non-loopback host without --token", async () => {
    process.env.OMC_MISSION_BOARD_SERVE = "1";

    const result = await runMissionBoardServe(["--serve", "--host", "0.0.0.0"]);

    expect(result.exitCode).toBe(1);
    expect(result.errors.join("\n")).toContain("token");
  });
});
