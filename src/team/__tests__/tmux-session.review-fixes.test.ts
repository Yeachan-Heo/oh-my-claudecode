import { describe, expect, it, vi } from "vitest";
import {
  providerForTeamTarget,
  proveWorkerPaneOwnership,
  redactBoundedDiagnostic,
  verifyTeamTargetOwnership,
} from "../tmux-session.js";
import type { MailboxNotificationTarget } from "../mailbox-notification-guard.js";

describe("redactBoundedDiagnostic secret shapes", () => {
  it("redacts a bare secret environment assignment", () => {
    expect(
      redactBoundedDiagnostic(new Error("API_KEY=sk-live-secret123")),
    ).toBe("<redacted>");
  });

  it("redacts a suffixed secret variable", () => {
    expect(
      redactBoundedDiagnostic(new Error("GITHUB_TOKEN_2=xyz9")),
    ).not.toContain("xyz9");
  });

  it("redacts a quoted secret value that contains spaces", () => {
    expect(
      redactBoundedDiagnostic(new Error("OPENAI_API_KEY='part1 secret_part2'")),
    ).toBe("<redacted>");
  });

  it("redacts a bare JSON secret key", () => {
    expect(
      redactBoundedDiagnostic(new Error('{"API_KEY": "sk-json-secret"}')),
    ).not.toContain("sk-json-secret");
  });

  it("redacts a bare JSON secret value that contains an escaped quote", () => {
    expect(
      redactBoundedDiagnostic(new Error('{"API_KEY": "ab\\"cd"}')),
    ).toBe('{"API_KEY": "<redacted>"}');
  });

  it("redacts a shell-quoted secret that nests an apostrophe escape", () => {
    expect(
      redactBoundedDiagnostic(
        new Error(`OPENAI_API_KEY='"'"'sk-abc123'"'"' codex`),
      ),
    ).toBe("<redacted> codex");
    expect(
      redactBoundedDiagnostic(
        new Error(`OPENAI_API_KEY='sk abc'"'"'tail' codex`),
      ),
    ).toBe("<redacted> codex");
  });
});

describe("providerForTeamTarget with a cmux session and a tmux pane", () => {
  it("returns tmux for a cmux:N session paired with a %N pane", () => {
    expect(providerForTeamTarget("cmux:1", "%5")).toBe("tmux");
  });

  it("still returns cmux for a cmux session with an opaque surface id", () => {
    expect(providerForTeamTarget("cmux:ws", "surface-1")).toBe("cmux");
  });
});

describe("verifyTeamTargetOwnership cross-provider targets", () => {
  const dependencies = { tmuxExec: vi.fn(), cmuxExec: vi.fn() };

  it("reports provider_mismatch for a herdr session paired with a tmux pane", async () => {
    const target: MailboxNotificationTarget = {
      provider: "tmux",
      providerTarget: "herdr:w1",
      recipient: "worker",
      recipientRole: "worker",
      paneId: "%1",
    };
    await expect(
      verifyTeamTargetOwnership(target, dependencies),
    ).resolves.toEqual({ kind: "provider_mismatch" });
  });

  it("reports provider_mismatch for a cmux workspace paired with a herdr pane", async () => {
    const target: MailboxNotificationTarget = {
      provider: "cmux",
      providerTarget: "cmux:w2",
      recipient: "worker",
      recipientRole: "worker",
      paneId: "w2FQ:p16",
    };
    await expect(
      verifyTeamTargetOwnership(target, dependencies),
    ).resolves.toEqual({ kind: "provider_mismatch" });
  });
});

describe("verifyTeamTargetOwnership cmux pane scan", () => {
  it("keeps checking later panes after an earlier pane has no surfaces", async () => {
    const cmuxExec = vi.fn(async (args: string[]) => {
      if (args.includes("list-panes")) {
        return {
          stdout: JSON.stringify({ panes: [{ id: "pane-1" }, { id: "pane-2" }] }),
          stderr: "",
        };
      }
      const pane = args[args.indexOf("--pane") + 1];
      const surfaces = pane === "pane-2" ? [{ id: "surf-2" }] : [];
      return { stdout: JSON.stringify({ surfaces }), stderr: "" };
    });
    const target: MailboxNotificationTarget = {
      provider: "cmux",
      providerTarget: "cmux:ws-1",
      recipient: "worker",
      recipientRole: "worker",
      paneId: "surf-2",
    };
    await expect(
      verifyTeamTargetOwnership(target, {
        tmuxExec: vi.fn(),
        cmuxExec,
      }),
    ).resolves.toMatchObject({ kind: "owned", provider: "cmux" });
    expect(cmuxExec).toHaveBeenCalledTimes(3);
  });

  describe("unreadable or empty pane listings", () => {
    const target: MailboxNotificationTarget = {
      provider: "cmux",
      providerTarget: "cmux:ws-1",
      recipient: "worker",
      recipientRole: "worker",
      paneId: "surf-2",
    };
    // Maps each pane id to the raw list-pane-surfaces stdout for that pane.
    const verifyWithPanes = (listings: Record<string, string>) =>
      verifyTeamTargetOwnership(target, {
        tmuxExec: vi.fn(),
        cmuxExec: vi.fn(async (args: string[]) => {
          if (args.includes("list-panes")) {
            return {
              stdout: JSON.stringify({
                panes: Object.keys(listings).map((id) => ({ id })),
              }),
              stderr: "",
            };
          }
          const pane = args[args.indexOf("--pane") + 1] ?? "";
          return { stdout: listings[pane] ?? "", stderr: "" };
        }),
      });

    it("does not report foreign after an unreadable pane listing", async () => {
      await expect(
        verifyWithPanes({
          "pane-1": "not json",
          "pane-2": JSON.stringify([{ id: "surf-1" }]),
        }),
      ).resolves.toEqual({ kind: "unavailable" });
    });

    it("reports owned when the target is in a later pane after an unreadable listing", async () => {
      await expect(
        verifyWithPanes({
          "pane-1": "not json",
          "pane-2": JSON.stringify([{ id: "surf-2" }]),
        }),
      ).resolves.toMatchObject({ kind: "owned", provider: "cmux" });
    });

    it("reports foreign only when every pane is readable and lacks the target", async () => {
      await expect(
        verifyWithPanes({
          "pane-1": JSON.stringify([{ id: "surf-1" }]),
          "pane-2": JSON.stringify([{ id: "surf-3" }]),
        }),
      ).resolves.toEqual({ kind: "foreign" });
    });

    it("does not report foreign for a listing whose entries lack an id", async () => {
      await expect(
        verifyWithPanes({
          "pane-1": JSON.stringify([{ ref: "surface:12" }]),
        }),
      ).resolves.toEqual({ kind: "unavailable" });
    });

    it("does not report foreign for an empty pane listing", async () => {
      await expect(
        verifyWithPanes({
          "pane-1": JSON.stringify({ surfaces: [] }),
        }),
      ).resolves.toEqual({ kind: "unavailable" });
    });
  });
});

describe("proveWorkerPaneOwnership pane id shape", () => {
  const constraints = {
    providerTarget: "herdr:w1",
    leaderPaneId: "w1:p1",
    reservedPaneIds: [],
  };

  it("rejects a malformed herdr pane id", () => {
    expect(
      proveWorkerPaneOwnership(
        {
          commandSucceeded: true,
          provider: "herdr",
          splitTarget: "w1:p1",
          direction: "right",
          rawOutput: "",
          stderr: "",
          paneId: "not-a-herdr-pane",
        },
        constraints,
      ),
    ).toMatchObject({ ok: false, reason: "pane_id_malformed" });
  });

  it("rejects a herdr-format pane id proved as a cmux pane", () => {
    expect(
      proveWorkerPaneOwnership(
        {
          commandSucceeded: true,
          provider: "cmux",
          splitTarget: "surf-1",
          direction: "right",
          rawOutput: "",
          stderr: "",
          paneId: "w2FQ:p16",
        },
        { ...constraints, providerTarget: "cmux:ws-1", leaderPaneId: "surf-1" },
      ),
    ).toMatchObject({ ok: false, reason: "pane_id_malformed" });
  });
});
