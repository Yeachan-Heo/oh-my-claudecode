import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const mockBackgroundNotify = vi.fn();
vi.mock("../background-notifications.js", () => ({
  dispatchNotificationInBackground: (...args: unknown[]) => mockBackgroundNotify(...args),
}));

import { processPostCompact, type PostCompactInput } from "../post-compact/index.js";

const SUMMARY_TEXT = "SECRET-SUMMARY-BODY";

describe("PostCompact compact-end dispatch", () => {
  let cwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    cwd = mkdtempSync(join(tmpdir(), "omc-post-compact-"));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("dispatches compact-end with the summary length and without its text", async () => {
    const input: PostCompactInput = {
      session_id: "s1",
      cwd,
      trigger: "auto",
      hook_event_name: "PostCompact",
      compact_summary: `${SUMMARY_TEXT}${"x".repeat(5000 - SUMMARY_TEXT.length)}`,
    };
    await processPostCompact(input);
    expect(mockBackgroundNotify).toHaveBeenCalledTimes(1);
    const [event, data] = mockBackgroundNotify.mock.calls[0];
    expect(event).toBe("compact-end");
    expect(data).toMatchObject({ sessionId: "s1", compactSummaryChars: 5000, projectPath: cwd });
    expect(JSON.stringify(data)).not.toContain(SUMMARY_TEXT);
  });

  it("reports zero characters when the host sends no summary", async () => {
    await processPostCompact({ session_id: "s1", cwd, trigger: "manual", hook_event_name: "PostCompact" });
    expect(mockBackgroundNotify).toHaveBeenCalledWith(
      "compact-end",
      expect.objectContaining({ sessionId: "s1", compactSummaryChars: 0 }),
    );
  });
});
