/**
 * `omc relay connector serve`: the platform config file must be owner-only, except on Windows, where the mode bits do not
 * say who can read a file. A set enrollment-token variable must hold a token before the connector starts.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectorServeCommand, readConnectorPlatforms } from "../relay.js";

const realPlatform = process.platform;
const posix = realPlatform !== "win32";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-serve-"));
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function platformsFile(mode: number): string {
  const file = join(dir, "platforms.json");
  writeFileSync(file, JSON.stringify({ telegram: { enabled: true, botToken: ["123", "abc"].join(":"), chatId: "42" } }));
  chmodSync(file, mode);
  return file;
}

describe("readConnectorPlatforms file mode", () => {
  it.skipIf(!posix)("accepts an owner-only file", () => {
    expect(readConnectorPlatforms(platformsFile(0o600)).telegram?.chatId).toBe("42");
  });

  it.skipIf(!posix)("refuses a file that other users can read", () => {
    expect(() => readConnectorPlatforms(platformsFile(0o644))).toThrow("mode 0600");
  });

  it("does not check the mode bits on win32", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(readConnectorPlatforms(platformsFile(0o644)).telegram?.chatId).toBe("42");
  });
});

describe("connector serve enrollment token", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "   "],
  ] as Array<[string, string | undefined]>)("refuses to start when the token variable is %s", async (_label, value) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { RELAY_ENROLL_TOKEN: value };
    const stateDir = join(dir, "state");
    const code = await connectorServeCommand(
      { config: platformsFile(0o600), enrollTokenEnv: "RELAY_ENROLL_TOKEN", stateDir, port: 0 },
      env,
    );
    expect(code).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("RELAY_ENROLL_TOKEN is unset or blank"));
    expect(existsSync(stateDir)).toBe(false);
  });
});
