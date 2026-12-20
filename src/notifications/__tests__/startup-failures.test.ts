import { describe, expect, it } from "vitest";
import {
  MAX_STARTUP_FAILURES,
  recordStartupFailure,
  startupVerdict,
  type StartupFailure,
} from "../startup-failures.js";

describe("startup failure report", () => {
  it("records the platform and a reason with the token masked", () => {
    const failures = recordStartupFailure(
      [],
      "slack",
      "Slack rejected xapp-1-A1B2C3D4E5F6 during the socket handshake",
    );

    expect(failures).toHaveLength(1);
    expect(failures[0].platform).toBe("slack");
    expect(failures[0].reason).toContain("socket handshake");
    expect(JSON.stringify(failures)).not.toContain("A1B2C3D4E5F6");
  });

  it("keeps at most 64 failures and 512 code points per reason", () => {
    let failures: StartupFailure[] = [];
    for (let i = 0; i < MAX_STARTUP_FAILURES + 6; i++) {
      failures = recordStartupFailure(failures, "discord", "😀".repeat(600));
    }

    expect(failures).toHaveLength(MAX_STARTUP_FAILURES);
    expect(Array.from(failures[0].reason)).toHaveLength(512);
  });

  it("reports partial while some configured platforms work and all-failed when none do", () => {
    const configured = ["telegram", "slack"] as const;

    expect(startupVerdict(configured, [])).toBe("ok");

    const slackOnly = recordStartupFailure([], "slack", "invalid_auth");
    expect(startupVerdict(configured, slackOnly)).toBe("partial");

    const both = recordStartupFailure(slackOnly, "telegram", "HTTP 401");
    expect(startupVerdict(configured, both)).toBe("all-failed");
  });

  it("ignores failures from platforms that are not configured", () => {
    const failures = recordStartupFailure([], "discord", "HTTP 401");
    expect(startupVerdict(["telegram"], failures)).toBe("ok");
  });
});
