import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { _openclaw, processHook, resetSkipHooksCache, type HookInput } from "../bridge.js";
import { setOffRecord } from "../../../scripts/lib/off-record-gate.mjs";

describe("_openclaw.wake", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is a no-op when OMC_OPENCLAW is not set", () => {
    vi.stubEnv("OMC_OPENCLAW", "");
    // Should return undefined without doing anything
    const result = _openclaw.wake("session-start", { sessionId: "sid-1" });
    expect(result).toBeUndefined();
  });

  it("is a no-op when OMC_OPENCLAW is not '1'", () => {
    vi.stubEnv("OMC_OPENCLAW", "true");
    const result = _openclaw.wake("session-start", { sessionId: "sid-1" });
    expect(result).toBeUndefined();
  });

  it("triggers the dynamic import when OMC_OPENCLAW === '1'", async () => {
    vi.stubEnv("OMC_OPENCLAW", "1");

    // Mock the dynamic import of openclaw/index.js
    const mockWakeOpenClaw = vi.fn().mockResolvedValue({ gateway: "test", success: true });
    vi.doMock("../../openclaw/index.js", () => ({
      wakeOpenClaw: mockWakeOpenClaw,
    }));

    _openclaw.wake("session-start", { sessionId: "sid-1", projectPath: "/home/user/project" });

    // Give the microtask queue time to process the dynamic import
    await new Promise((resolve) => setTimeout(resolve, 10));

    vi.doUnmock("../../openclaw/index.js");
  });

  it("logs when wakeOpenClaw rejects but does not throw", async () => {
    vi.stubEnv("OMC_OPENCLAW", "1");
    vi.resetModules();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.doMock("../../openclaw/index.js", () => ({
      wakeOpenClaw: vi.fn().mockRejectedValue(new Error('gateway down')),
    }));

    const { _openclaw: freshOpenClaw } = await import("../bridge.js");

    expect(() => {
      freshOpenClaw.wake("session-start", { sessionId: "sid-1" });
    }).not.toThrow();

    for (let attempt = 0; attempt < 20 && warnSpy.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(warnSpy).toHaveBeenCalledWith(
      '[omc] hooks.bridge openclaw wake failed for session-start: gateway down',
    );

    vi.doUnmock("../../openclaw/index.js");
  });

  it("does not throw when OMC_OPENCLAW === '1' and import fails", async () => {
    vi.stubEnv("OMC_OPENCLAW", "1");

    // Even if the dynamic import fails, _openclaw.wake should not throw
    expect(() => {
      _openclaw.wake("session-start", {});
    }).not.toThrow();

    // Give time for the promise chain to settle
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it("accepts all supported hook event types", () => {
    vi.stubEnv("OMC_OPENCLAW", "");
    // These should all be callable without type errors (no-op since OMC_OPENCLAW not set)
    expect(() => _openclaw.wake("session-start", {})).not.toThrow();
    expect(() => _openclaw.wake("session-end", {})).not.toThrow();
    expect(() => _openclaw.wake("pre-tool-use", { toolName: "Bash" })).not.toThrow();
    expect(() => _openclaw.wake("post-tool-use", { toolName: "Bash" })).not.toThrow();
    expect(() => _openclaw.wake("stop", {})).not.toThrow();
    expect(() => _openclaw.wake("keyword-detector", { prompt: "hello" })).not.toThrow();
    expect(() => _openclaw.wake("ask-user-question", { question: "what?" })).not.toThrow();
  });

  it("sends no wake for an off-record session, and wakes it once the session is back on record", async () => {
    const jevLogs = mkdtempSync(join(tmpdir(), "omc-bridge-off-record-"));
    vi.stubEnv("OMC_OPENCLAW", "1");
    vi.stubEnv("OMC_OFF_RECORD", "1");
    vi.stubEnv("OMC_JEV_LOG_DIR", jevLogs);
    const wakeOpenClaw = vi.fn().mockResolvedValue(null);
    vi.resetModules();
    vi.doMock("../../openclaw/index.js", () => ({ wakeOpenClaw }));
    try {
      setOffRecord({ sessionId: "sid-off", offRecord: true });
      const { _openclaw: fresh } = await import("../bridge.js");

      fresh.wake("stop", { sessionId: "sid-off" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(wakeOpenClaw).not.toHaveBeenCalled();

      setOffRecord({ sessionId: "sid-off", offRecord: false });
      fresh.wake("stop", { sessionId: "sid-off" });
      for (let attempt = 0; attempt < 20 && wakeOpenClaw.mock.calls.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(wakeOpenClaw).toHaveBeenCalledWith("stop", expect.objectContaining({ sessionId: "sid-off" }));
    } finally {
      vi.doUnmock("../../openclaw/index.js");
      rmSync(jevLogs, { recursive: true, force: true });
    }
  });

  it("passes context fields through to wakeOpenClaw", async () => {
    vi.stubEnv("OMC_OPENCLAW", "1");

    const mockWakeOpenClaw = vi.fn().mockResolvedValue(null);
    vi.doMock("../../openclaw/index.js", () => ({
      wakeOpenClaw: mockWakeOpenClaw,
    }));

    const context = { sessionId: "sid-123", projectPath: "/home/user/project", toolName: "Read" };
    _openclaw.wake("pre-tool-use", context);

    // Wait for async import
    await new Promise((resolve) => setTimeout(resolve, 10));

    vi.doUnmock("../../openclaw/index.js");
  });
});

describe("bridge-level regression tests", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.DISABLE_OMC;
    delete process.env.OMC_SKIP_HOOKS;
    delete process.env.OMC_OPENCLAW;
    delete process.env.OMC_NOTIFY;
    resetSkipHooksCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetSkipHooksCache();
  });

  it("keyword-detector injects translation message for non-Latin prompts", async () => {
    const input: HookInput = {
      sessionId: "test-session",
      prompt: "이 코드를 수정해줘",
      directory: "/tmp/test",
    };

    const result = await processHook("keyword-detector", input);

    // The result should contain the PROMPT_TRANSLATION_MESSAGE
    expect(result.message).toBeDefined();
    expect(result.message).toContain("[PROMPT TRANSLATION]");
    expect(result.message).toContain("Non-English input detected");
  });

  it("keyword-detector does NOT inject translation message for Latin prompts", async () => {
    const input: HookInput = {
      sessionId: "test-session",
      prompt: "fix the bug in auth.ts",
      directory: "/tmp/test",
    };

    const result = await processHook("keyword-detector", input);

    // Should not contain translation message for English text
    const msg = result.message || "";
    expect(msg).not.toContain("[PROMPT TRANSLATION]");
  });

  it("keyword-detector sends no wake for the off-record command prompt, and wakes for other prompts", async () => {
    const jevLogs = mkdtempSync(join(tmpdir(), "omc-bridge-off-record-cmd-"));
    vi.stubEnv("OMC_OPENCLAW", "1");
    vi.stubEnv("OMC_OFF_RECORD", "1");
    vi.stubEnv("OMC_JEV_LOG_DIR", jevLogs);
    // The spy replaces the wake, so only the call-site gate in processKeywordDetector decides whether it is called.
    const wakeSpy = vi.spyOn(_openclaw, "wake").mockImplementation(() => undefined);
    try {
      await processHook("keyword-detector", { sessionId: "sid-cmd", prompt: "omc: off-record", directory: "/tmp/test" });
      expect(wakeSpy).not.toHaveBeenCalledWith("keyword-detector", expect.anything());

      await processHook("keyword-detector", { sessionId: "sid-cmd", prompt: "fix the bug in auth.ts", directory: "/tmp/test" });
      expect(wakeSpy).toHaveBeenCalledWith("keyword-detector", expect.objectContaining({ sessionId: "sid-cmd" }));
    } finally {
      wakeSpy.mockRestore();
      vi.unstubAllEnvs();
      rmSync(jevLogs, { recursive: true, force: true });
    }
  });

  it("pre-tool-use emits only the dedicated ask-user-question OpenClaw signal", async () => {
    process.env.OMC_OPENCLAW = "1";
    process.env.OMC_NOTIFY = "0"; // suppress real notifications

    const wakeSpy = vi.spyOn(_openclaw, "wake");

    const input: HookInput = {
      sessionId: "test-session",
      toolName: "AskUserQuestion",
      toolInput: {
        questions: [{ question: "What should I do next?" }],
      },
      directory: "/tmp/test",
    };

    await processHook("pre-tool-use", input);

    expect(wakeSpy).toHaveBeenCalledWith(
      "ask-user-question",
      expect.objectContaining({
        sessionId: "test-session",
        question: "What should I do next?",
      }),
    );
    expect(wakeSpy.mock.calls.some((call) => call[0] === "pre-tool-use")).toBe(false);

    wakeSpy.mockRestore();
  });

  it("post-tool-use skips generic OpenClaw emission for AskUserQuestion", async () => {
    process.env.OMC_OPENCLAW = "1";
    const wakeSpy = vi.spyOn(_openclaw, "wake");

    await processHook("post-tool-use", {
      sessionId: "test-session",
      toolName: "AskUserQuestion",
      toolInput: { questions: [{ question: "Need approval?" }] },
      toolOutput: '{"answers":{"0":"yes"}}',
      directory: "/tmp/test",
    });

    expect(wakeSpy).not.toHaveBeenCalled();
    wakeSpy.mockRestore();
  });
});
