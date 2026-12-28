import { afterEach, describe, expect, it, vi } from "vitest";
import { presenceCommand } from "../commands/presence.js";

describe("omc presence", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function captureLog(): string[] {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    return lines;
  }

  it("prints the state, idle seconds and source as JSON", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 30");
    const lines = captureLog();

    expect(await presenceCommand({ json: true })).toBe(0);
    expect(lines).toEqual(['{"state":"active","idleSeconds":30,"source":"cmd"}']);
  });

  it("registers presence on the root CLI and prints --json through it", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 30");
    vi.stubEnv("OMC_CLI_SKIP_PARSE", "1");
    const lines = captureLog();
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.resetModules();
    const { buildProgram } = await import("../index.js");

    await buildProgram().parseAsync(["node", "omc", "presence", "--json"], { from: "node" });

    expect(lines).toEqual(['{"state":"active","idleSeconds":30,"source":"cmd"}']);
  });

  it("prints the state and source as text", async () => {
    vi.stubEnv("OMC_PRESENCE_CMD", "echo 900");
    const lines = captureLog();

    expect(await presenceCommand({ json: false })).toBe(0);
    expect(lines).toEqual(["state: away (idle 900s)", "source: cmd"]);
  });
});
