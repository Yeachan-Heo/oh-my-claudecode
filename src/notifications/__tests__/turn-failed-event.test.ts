import { describe, it, expect } from "vitest";
import { formatNotification } from "../formatter.js";
import { isEventAllowedByVerbosity } from "../config.js";
import type { NotificationPayload } from "../types.js";

const REASON = "The turn stopped on an API error.";

const PAYLOAD: NotificationPayload = {
  event: "turn-failed",
  sessionId: "session-a",
  message: "",
  timestamp: new Date("2026-12-31T12:00:00Z").toISOString(),
  projectPath: "/work/project-alpha",
  reason: REASON,
};

describe("turn-failed formatting", () => {
  it("gives the heading, the reason sentence and the project footer", () => {
    expect(formatNotification(PAYLOAD)).toBe(
      ["# Turn Failed", "", REASON, "", "**project:** `project-alpha`"].join("\n"),
    );
  });

  it("names the tmux session in the footer when there is one", () => {
    expect(formatNotification({ ...PAYLOAD, tmuxSession: "omc-main" })).toBe(
      ["# Turn Failed", "", REASON, "", "**tmux:** `omc-main` | **project:** `project-alpha`"].join("\n"),
    );
  });

  it("uses unknown as the reason when the payload has none", () => {
    expect(formatNotification({ ...PAYLOAD, reason: undefined }).split("\n")[2]).toBe("unknown");
  });
});

describe("turn-failed verbosity", () => {
  it.each(["minimal", "session", "agent"] as const)(
    "is kept at the %s verbosity level",
    (verbosity) => {
      expect(isEventAllowedByVerbosity(verbosity, "turn-failed")).toBe(true);
    },
  );
});
