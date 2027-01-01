/**
 * Settling the open questions of a graph run (cli/graph.ts). A remote approval gate settles its chat message when the
 * request is decided (`answered`) or aborted or timed out (`closed`). A human-ask question is settled as the runner closes
 * it: `answered` when its answer was polled, `closed` otherwise. A slow settlement never holds the run past 5 s; the clock
 * is faked for that. Telegram is answered by a fake https module that records each request, so an edit can be told apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { settleChildArgs } from "../cli/graph.js";
import type { GraphHumanAnswer } from "../graph/types.js";
import {
  createRemoteApprovalGate,
  withQuestionSettlement,
  type SettleOutcome,
} from "../graph/runtime/remote-approval.js";
import type { ApprovalRequest, HumanAskPrompter, HumanAskRequest } from "../graph/runtime/types.js";
import { addAlertMessages, openAlert, settleAlert } from "../notifications/open-alerts.js";

const telegram = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; body: Record<string, unknown> }>,
}));

vi.mock("https", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    request: (options: { path: string }, callback: (res: unknown) => void) => {
      let sent = "";
      const req = Object.assign(new Emitter(), {
        write: (chunk: string) => {
          sent += chunk;
          return true;
        },
        end: (chunk?: string) => {
          if (chunk !== undefined) sent += chunk;
          telegram.calls.push({ path: options.path, body: JSON.parse(sent || "{}") as Record<string, unknown> });
          setImmediate(() => {
            const res = Object.assign(new Emitter(), { statusCode: 200, headers: {} });
            callback(res);
            res.emit("data", Buffer.from('{"ok":true,"result":{"message_id":1}}'));
            res.emit("end");
          });
        },
        destroy: () => undefined,
      });
      return req;
    },
  };
});

const REQUEST: ApprovalRequest = {
  run_id: "run-1",
  node_id: "gate-1",
  activation_id: "act-1",
  prompt_text: "Deploy to staging?",
};

const ASK: HumanAskRequest = {
  run_id: "run-1",
  node_id: "ask-1",
  activation_id: "act-1",
  prompt_text: "Which environment?",
  fields: [],
  publish: [],
  timeout_ms: 60_000,
};

const TELEGRAM_TARGET = "123456:chat-1";
const SAVED_KEYS = ["OMC_HOME", "CLAUDE_CONFIG_DIR", "OMC_NOTIFY_OUTBOX", "OMC_TELEGRAM"] as const;

let home: string;
let saved: Record<string, string | undefined>;
const tempDirs: string[] = [];

function makeRunsRoot(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "omc-settle-ask-graph-runs-"));
  tempDirs.push(dir);
  return dir;
}

/** Sleep stub that writes an approval decision after N polls. */
function decisionAfter(runsRoot: string, afterPolls: number): (ms: number) => Promise<void> {
  let calls = 0;
  return async () => {
    calls += 1;
    if (calls === afterPolls) {
      const dir = join(runsRoot, "run-1", "approvals", "decisions");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "act-1.json"), JSON.stringify({ decision: "approved", decided_at: "2026-01-01T00:00:00Z" }));
    }
  };
}

/** Lets the pending promise callbacks run after the fake clock has moved. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

const method = (call: { path: string }): string => call.path.split("/").pop() ?? "";

beforeEach(() => {
  saved = Object.fromEntries(SAVED_KEYS.map((key) => [key, process.env[key]]));
  home = mkdtempSync(join(realpathSync(tmpdir()), "omc-settle-ask-graph-"));
  mkdirSync(join(home, "claude"), { recursive: true });
  process.env.OMC_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  process.env.OMC_NOTIFY_OUTBOX = "1";
  process.env.OMC_TELEGRAM = "1";
  writeFileSync(
    join(home, "claude", ".omc-config.json"),
    JSON.stringify({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "123456:TESTTOKEN", chatId: "chat-1" } },
    }),
  );
  telegram.calls.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  for (const key of SAVED_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("remote approval gate settlement", () => {
  it("settles the question as answered when the decision is read", async () => {
    const runsRoot = makeRunsRoot();
    const outcomes: Array<[string, SettleOutcome]> = [];
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: decisionAfter(runsRoot, 1),
      onSettled: async (request, outcome) => {
        outcomes.push([request.activation_id, outcome]);
      },
    });

    expect(await gate.prompt(REQUEST)).toBe("approved");
    expect(outcomes).toEqual([["act-1", "answered"]]);
  });

  it("settles the chat message with the closed note when the gate times out", async () => {
    const runsRoot = makeRunsRoot();
    const subject = "approval:run-1:act-1";
    const opened = openAlert(subject, ["run-1"]);
    expect(
      addAlertMessages(subject, opened.id, [
        { platform: "telegram", target: TELEGRAM_TARGET, event: "approval-request", messageId: "7", text: "Deploy to staging?" },
      ]),
    ).toBe(true);
    let clock = 0;
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      timeoutMs: 10_000,
      pollIntervalMs: 60_000,
      now: () => clock,
      sleep: async () => {
        clock += 60_000;
      },
      onSettled: (request, outcome) => settleAlert(`approval:${request.run_id}:${request.activation_id}`, outcome),
    });

    expect(await gate.prompt(REQUEST)).toBe("denied");

    expect(telegram.calls.map(method)).toEqual(["editMessageText"]);
    expect(telegram.calls[0].body).toMatchObject({ chat_id: "chat-1", message_id: 7 });
    expect(String(telegram.calls[0].body.text)).toMatch(/\n\nClosed\. No reply is needed\.$/);
  });

  it("returns the decision when the settlement fails", async () => {
    const runsRoot = makeRunsRoot();
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      sleep: decisionAfter(runsRoot, 1),
      onSettled: async () => {
        throw new Error("edit refused");
      },
    });

    expect(await gate.prompt(REQUEST)).toBe("approved");
  });

  it("does not hold the gate past 5 s when a settlement is slow", async () => {
    vi.useFakeTimers();
    const runsRoot = makeRunsRoot();
    let returned = false;
    const gate = createRemoteApprovalGate({
      runsRoot,
      runId: "run-1",
      timeoutMs: 0,
      sleep: async () => undefined,
      onSettled: () => new Promise<void>(() => undefined),
    });

    const decision = gate.prompt(REQUEST).then((value) => {
      returned = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(returned).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(returned).toBe(true);
    expect(await decision).toBe("denied");
  });
});

describe("human-ask settlement", () => {
  /** A prompter whose poll returns the given answer, or null while the question is unanswered. */
  function prompterPolling(answer: GraphHumanAnswer | null): HumanAskPrompter {
    return { open: () => 0, poll: () => answer, close: () => undefined };
  }

  it("settles a question answered when its answer was polled, and any other question as closed", async () => {
    const outcomes: Array<[string, SettleOutcome]> = [];
    const settle = async (request: HumanAskRequest, outcome: SettleOutcome): Promise<void> => {
      outcomes.push([request.activation_id, outcome]);
    };
    const answered = withQuestionSettlement(prompterPolling({ environment: "staging" }), settle);
    const closed = withQuestionSettlement(prompterPolling(null), settle);

    answered.prompter.poll(ASK);
    answered.prompter.close(ASK);
    closed.prompter.poll(ASK);
    closed.prompter.close({ ...ASK, activation_id: "act-2" });
    await Promise.all([answered.settled(), closed.settled()]);

    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(expect.arrayContaining([["act-1", "answered"], ["act-2", "closed"]]));
  });

  it("waits for a slow settlement at most 5 s", async () => {
    vi.useFakeTimers();
    const wrapped = withQuestionSettlement(prompterPolling(null), () => new Promise<void>(() => undefined));
    wrapped.prompter.close(ASK);
    let done = false;
    const waiting = wrapped.settled().then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(done).toBe(true);
    await waiting;
  });

  it("does not stop the run when a settlement fails", async () => {
    const wrapped = withQuestionSettlement(prompterPolling(null), async () => {
      throw new Error("edit refused");
    });
    wrapped.prompter.close(ASK);

    await expect(wrapped.settled()).resolves.toBeUndefined();
  });
});

describe("detached settlement module path", () => {
  // The child imports open-alerts.js from <package>/dist/notifications. The source file sits in dist/cli (dist build) or
  // in bridge/ (CLI bundle, where import.meta.url is the bundle). Both layouts must reach the same module.
  const LAYOUTS: Array<[string, string]> = [
    ["dist build", join("dist", "cli", "graph.js")],
    ["CLI bundle", join("bridge", "cli.cjs")],
  ];

  for (const [layout, entry] of LAYOUTS) {
    for (const name of ["package", "package with space"]) {
      it(`settles through the dist module from the ${layout} in a ${name} directory`, () => {
        const root = mkdtempSync(join(realpathSync(tmpdir()), "omc-settle-child-"));
        tempDirs.push(root);
        const pkg = join(root, name);
        // A stub in place of the real module: it records the call. The package type makes the .js stub an ES module.
        const alerts = join(pkg, "dist", "notifications", "open-alerts.js");
        mkdirSync(dirname(alerts), { recursive: true });
        writeFileSync(join(pkg, "package.json"), JSON.stringify({ type: "module" }));
        writeFileSync(
          alerts,
          [
            'import { writeFileSync } from "node:fs";',
            "export function settleAlert(subject, outcome) {",
            "  writeFileSync(process.env.SETTLE_RECORD, JSON.stringify({ subject, outcome }));",
            "}",
          ].join("\n"),
        );
        const record = join(root, "settled.json");

        const args = settleChildArgs(pathToFileURL(join(pkg, entry)).href, "ask:run-1:act-1", "answered");
        const child = spawnSync(process.execPath, args, {
          env: { ...process.env, SETTLE_RECORD: record },
          stdio: "ignore",
        });

        expect(child.status).toBe(0);
        expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ subject: "ask:run-1:act-1", outcome: "answered" });
      });
    }
  }
});
