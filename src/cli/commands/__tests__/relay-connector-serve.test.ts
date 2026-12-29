/**
 * `omc relay connector serve`: the platform config file must be owner-only, except on Windows, where the mode bits do not
 * say who can read a file. A set enrollment-token variable must hold a token before the connector starts.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { connectorSecretFile } from "../../../relay/connector.js";
import { writeRelaySecret } from "../../../relay/secret-file.js";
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

describe("connector serve with a stored secret", () => {
  it("does not ask for the enrollment token again, so a busy port is the error", async () => {
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeRelaySecret(connectorSecretFile(stateDir), ["relay", "stored", "secret"].join("-"));
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
    const { port } = busy.address() as AddressInfo;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await connectorServeCommand(
        { config: platformsFile(0o600), enrollTokenEnv: "RELAY_ENROLL_TOKEN", stateDir, host: "127.0.0.1", port },
        {},
      );
      expect(code).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringMatching(/EADDRINUSE|address already in use/i));
      expect(errors).not.toHaveBeenCalledWith(expect.stringContaining("RELAY_ENROLL_TOKEN"));
    } finally {
      busy.close();
    }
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

describe("connector serve without a secret or a token variable", () => {
  it("refuses to start, since no agent could enroll", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await connectorServeCommand({ config: platformsFile(0o600), stateDir: join(dir, "state"), port: 0 }, {});
    expect(code).toBe(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("--enroll-token-env"));
  });
});
