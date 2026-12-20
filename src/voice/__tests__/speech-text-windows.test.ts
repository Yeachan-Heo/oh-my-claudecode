import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, execFileSyncMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  execFileSyncMock: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
    execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  };
});

import { speechText } from "../speech-text.js";

class FakeChild extends EventEmitter {
  pid = 4321;
  stdout = new PassThrough();
  stdin = new PassThrough();
  kill = vi.fn();
  unref = vi.fn();
}

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

describe("speechText Windows rewrite lifecycle", () => {
  let child: FakeChild;

  beforeEach(() => {
    child = new FakeChild();
    spawnMock.mockReset();
    execFileSyncMock.mockReset();
    spawnMock.mockReturnValue(child);
    setPlatform("win32");
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.restoreAllMocks();
  });

  function env(): NodeJS.ProcessEnv {
    return { ...process.env, OMC_VOICE_REWRITE: "model" };
  }

  it("kills the cmd.exe process tree on timeout", async () => {
    const out = await speechText("Changed `src/a/b/c.ts`.", "en", { env: env(), timeoutMs: 30 });
    expect(out).toBe("Changed c.ts.");
    expect(spawnMock).toHaveBeenCalledWith(
      "cmd.exe",
      expect.any(Array),
      expect.objectContaining({ windowsVerbatimArguments: true }),
    );
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "taskkill.exe",
      ["/F", "/T", "/PID", "4321"],
      expect.objectContaining({ stdio: "ignore", windowsHide: true }),
    );
    expect(child.unref).toHaveBeenCalled();
  });

  it("kills the cmd.exe process tree when the reply exceeds the output cap", async () => {
    const pending = speechText("Changed `src/a/b/c.ts`.", "en", { env: env() });
    child.stdout.emit("data", "x".repeat(16_001));
    expect(await pending).toBe("Changed c.ts.");
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "taskkill.exe",
      ["/F", "/T", "/PID", "4321"],
      expect.objectContaining({ stdio: "ignore", windowsHide: true }),
    );
  });
});
