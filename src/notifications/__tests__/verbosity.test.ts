import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getTmuxTailLines,
  getVerbosity,
  isEventAllowedByVerbosity,
  shouldIncludeTmuxTail,
} from "../config.js";
import type { NotificationConfig, VerbosityLevel, NotificationEvent } from "../types.js";

describe("getVerbosity", () => {
  const baseConfig: NotificationConfig = {
    enabled: true,
  };

  beforeEach(() => {
    vi.stubEnv("OMC_NOTIFY_VERBOSITY", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 'session' by default when no config or env", () => {
    expect(getVerbosity(baseConfig)).toBe("session");
  });

  it("returns config value when set", () => {
    const config: NotificationConfig = { ...baseConfig, verbosity: "minimal" };
    expect(getVerbosity(config)).toBe("minimal");
  });

  it("returns config value 'verbose'", () => {
    const config: NotificationConfig = { ...baseConfig, verbosity: "verbose" };
    expect(getVerbosity(config)).toBe("verbose");
  });

  it("returns config value 'agent'", () => {
    const config: NotificationConfig = { ...baseConfig, verbosity: "agent" };
    expect(getVerbosity(config)).toBe("agent");
  });

  it("returns env var value when set (overrides config)", () => {
    vi.stubEnv("OMC_NOTIFY_VERBOSITY", "verbose");
    const config: NotificationConfig = { ...baseConfig, verbosity: "minimal" };
    expect(getVerbosity(config)).toBe("verbose");
  });

  it("returns 'session' for invalid env var value", () => {
    vi.stubEnv("OMC_NOTIFY_VERBOSITY", "invalid-level");
    expect(getVerbosity(baseConfig)).toBe("session");
  });

  it("returns config value when env var is invalid", () => {
    vi.stubEnv("OMC_NOTIFY_VERBOSITY", "invalid");
    const config: NotificationConfig = { ...baseConfig, verbosity: "agent" };
    expect(getVerbosity(config)).toBe("agent");
  });

  it("returns 'session' when config verbosity is invalid", () => {
    const config: NotificationConfig = {
      ...baseConfig,
      verbosity: "bogus" as VerbosityLevel,
    };
    expect(getVerbosity(config)).toBe("session");
  });
});

describe("isEventAllowedByVerbosity: events that take no session tail", () => {
  // A graph question must reach the chat at every level, or its run waits for an answer nobody was asked for;
  // a cron output is the only message of a scripted job.
  const levels: VerbosityLevel[] = ["minimal", "session", "agent", "verbose"];

  it.each(levels)("allows human-ask and cron-output at %s", (level) => {
    expect(isEventAllowedByVerbosity(level, "human-ask")).toBe(true);
    expect(isEventAllowedByVerbosity(level, "cron-output")).toBe(true);
  });
});

describe("isEventAllowedByVerbosity", () => {
  const sessionEvents: NotificationEvent[] = [
    "session-start",
    "session-end",
    "session-idle",
  ];

  describe("minimal", () => {
    it("allows session-start", () => {
      expect(isEventAllowedByVerbosity("minimal", "session-start")).toBe(true);
    });

    it("allows session-end", () => {
      expect(isEventAllowedByVerbosity("minimal", "session-end")).toBe(true);
    });

    it("allows session-idle", () => {
      expect(isEventAllowedByVerbosity("minimal", "session-idle")).toBe(true);
    });

    it("blocks ask-user-question", () => {
      expect(isEventAllowedByVerbosity("minimal", "ask-user-question")).toBe(false);
    });

    it("blocks agent-call", () => {
      expect(isEventAllowedByVerbosity("minimal", "agent-call")).toBe(false);
    });
  });

  describe("session", () => {
    it("allows all session events", () => {
      for (const event of sessionEvents) {
        expect(isEventAllowedByVerbosity("session", event)).toBe(true);
      }
    });

    it("blocks ask-user-question", () => {
      expect(isEventAllowedByVerbosity("session", "ask-user-question")).toBe(false);
    });

    it("blocks agent-call", () => {
      expect(isEventAllowedByVerbosity("session", "agent-call")).toBe(false);
    });
  });

  describe("agent", () => {
    it("allows all session events", () => {
      for (const event of sessionEvents) {
        expect(isEventAllowedByVerbosity("agent", event)).toBe(true);
      }
    });

    it("allows agent-call", () => {
      expect(isEventAllowedByVerbosity("agent", "agent-call")).toBe(true);
    });

    it("blocks ask-user-question", () => {
      expect(isEventAllowedByVerbosity("agent", "ask-user-question")).toBe(false);
    });
  });

  describe("verbose", () => {
    it("allows all events", () => {
      const allEvents: NotificationEvent[] = [
        ...sessionEvents,
        "ask-user-question",
        "agent-call",
      ];
      for (const event of allEvents) {
        expect(isEventAllowedByVerbosity("verbose", event)).toBe(true);
      }
    });
  });
});

describe("getTmuxTailLines", () => {
  const baseConfig: NotificationConfig = {
    enabled: true,
  };

  beforeEach(() => {
    vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 15 by default when no config or env", () => {
    expect(getTmuxTailLines(baseConfig)).toBe(15);
  });

  it("returns config value when set", () => {
    const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 25 };
    expect(getTmuxTailLines(config)).toBe(25);
  });

  it("returns env var value when set (overrides config)", () => {
    vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", "30");
    const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 25 };
    expect(getTmuxTailLines(config)).toBe(30);
  });

  it("ignores invalid env var values", () => {
    vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", "0");
    const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 22 };
    expect(getTmuxTailLines(config)).toBe(22);
  });

  it.each(["1e5", "30_000", "12abc", "2.5"])(
    "ignores env value %j instead of keeping the digits before the first non-digit",
    (value) => {
      vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", value);
      const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 22 };
      expect(getTmuxTailLines(config)).toBe(22);
    },
  );

  it("falls back for env integers outside the safe range", () => {
    vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", "9007199254740992");
    const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 22 };
    expect(getTmuxTailLines(config)).toBe(22);
  });

  it("trims whitespace around a valid env value", () => {
    vi.stubEnv("OMC_NOTIFY_TMUX_TAIL_LINES", " 40\n");
    expect(getTmuxTailLines(baseConfig)).toBe(40);
  });

  it("falls back to default for invalid config values", () => {
    const config: NotificationConfig = { ...baseConfig, tmuxTailLines: 0 };
    expect(getTmuxTailLines(config)).toBe(15);
  });
});

describe("shouldIncludeTmuxTail", () => {
  it("returns false for minimal", () => {
    expect(shouldIncludeTmuxTail("minimal")).toBe(false);
  });

  it("returns true for session", () => {
    expect(shouldIncludeTmuxTail("session")).toBe(true);
  });

  it("returns true for agent", () => {
    expect(shouldIncludeTmuxTail("agent")).toBe(true);
  });

  it("returns true for verbose", () => {
    expect(shouldIncludeTmuxTail("verbose")).toBe(true);
  });
});
