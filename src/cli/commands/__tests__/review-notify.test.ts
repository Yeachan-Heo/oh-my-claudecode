import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { delimiter, dirname, join, relative } from "path";
import { acquireFileLockSync, releaseFileLockSync } from "../../../lib/file-lock.js";
import { clearWorktreeCache, getOmcRoot } from "../../../lib/worktree-paths.js";
import { clearFeishuTokenCache } from "../../../notifications/feishu.js";
import {
  drainReviewNotifications,
  feishuSenderFromEnv,
  inDeliveryWindow,
  loadReviewNotifyConfig,
  reviewNotifyDrainCommand,
  reviewNotifyStatus,
  sendReviewRequest,
  type ReviewNotifyConfig,
  type ReviewNotifyEnv,
} from "../review-notify.js";

const PR_URL = "https://github.com/o/r/pull/12";
const CHAT = "oc_chat1";

const config: ReviewNotifyConfig = {
  delivery_policy: {
    timezone: "Europe/Berlin",
    allowed_local_time: { start: "09:00", end: "17:00" },
    outside_window: "queue_without_send",
  },
  sinks: [
    {
      sink_kind: "lark_chat",
      sink_instance_key: "review-lane",
      destination_id: CHAT,
      reviewer_identities: { alice: "ou_a" },
    },
  ],
};

const verified = { status: "requested_verified", pr: PR_URL, reviewer: "alice" };
const SUMMARY = "Checks the parser change.";
const MORNING = new Date("2026-12-18T10:00:00+01:00");
const EVENING = new Date("2026-12-18T20:00:00+01:00");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

interface LarkOptions {
  members?: string[];
  /** Members split into pages; page N is requested with page_token "page-N". */
  memberPages?: string[][];
  readbackMentions?: unknown[];
  /** The readback request fails. */
  failReadback?: boolean;
  /** The first N sends fail with sendErrorCode (default 230001). */
  failSends?: number;
  sendErrorCode?: number;
}

interface FakeLark {
  sends: Array<{ receive_id: string; msg_type: string; content: string }>;
  /** Every POST the fake received, failed ones included. */
  attempts: Array<{ receive_id: string; msg_type: string; content: string; uuid?: string }>;
  readbacks: number;
  tokenRequests: number;
  memberRequests: number;
  failedSends: number;
}

/** Fake Feishu API: tenant token, chat members, text send and message readback with the given mentions. */
function installLark(options: LarkOptions = {}): FakeLark {
  const api: FakeLark = { sends: [], attempts: [], readbacks: 0, tokenRequests: 0, memberRequests: 0, failedSends: 0 };
  const pages = options.memberPages ?? [options.members ?? ["ou_a"]];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        api.tokenRequests++;
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 });
      }
      if (url.includes("/open-apis/im/v1/chats/") && url.includes("/members")) {
        api.memberRequests++;
        const index = Number((new URL(url).searchParams.get("page_token") ?? "page-0").replace("page-", ""));
        const hasMore = index + 1 < pages.length;
        const items = (pages[index] ?? []).map((member_id) => ({ member_id, member_id_type: "open_id" }));
        return jsonResponse({
          code: 0,
          msg: "ok",
          data: { has_more: hasMore, page_token: hasMore ? `page-${index + 1}` : undefined, items },
        });
      }
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as FakeLark["attempts"][number];
        api.attempts.push(body);
        if (api.failedSends < (options.failSends ?? 0)) {
          api.failedSends++;
          return jsonResponse({ code: options.sendErrorCode ?? 230001, msg: "send failed" });
        }
        api.sends.push(body);
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: `om_${api.sends.length}` } });
      }
      api.readbacks++;
      if (options.failReadback) return jsonResponse({ code: 230002, msg: "readback failed" });
      const mentions = options.readbackMentions ?? [{ id: "ou_a", id_type: "open_id", name: "alice" }];
      return jsonResponse({
        code: 0,
        msg: "ok",
        data: { items: [{ message_id: "om_1", msg_type: "text", body: { content: "{}" }, mentions }] },
      });
    }),
  );
  return api;
}

describe("review-notify", () => {
  let stateDir: string;

  function env(overrides: Partial<ReviewNotifyEnv> = {}): ReviewNotifyEnv {
    return {
      stateDir,
      config,
      feishu: { appId: "cli_test", appSecret: "secret_test", domain: "lark" },
      now: MORNING,
      readPullRequest: (url) => ({ url, headRefOid: "abc123", state: "OPEN" }),
      runBeforeSend: () => '{"decision":"allow"}',
      ...overrides,
    };
  }

  /** Queues the request outside the delivery window; nothing is sent. */
  async function queueInTheEvening(): Promise<void> {
    const queued = await sendReviewRequest(env({ now: EVENING }), verified, SUMMARY);
    expect(queued.results).toEqual([expect.objectContaining({ status: "queued_until_window" })]);
  }

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omc-review-notify-test-"));
    clearFeishuTokenCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("sends one mention and records sent_verified after the readback names the reviewer", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
    expect(lark.sends[0].receive_id).toBe(CHAT);
    expect(JSON.parse(lark.sends[0].content).text).toContain('<at user_id="ou_a">alice</at>');
    expect(lark.readbacks).toBe(1);
  });

  it("sends the reviewer notification with the steward token when the steward is configured", async () => {
    const tokensRequested: string[] = [];
    const sentWith: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
          const { app_id } = JSON.parse(String(init?.body)) as { app_id: string };
          tokensRequested.push(app_id);
          return jsonResponse({ code: 0, msg: "ok", tenant_access_token: `t-${app_id}`, expire: 7200 });
        }
        if (url.includes("/members")) {
          return jsonResponse({ code: 0, msg: "ok", data: { has_more: false, items: [{ member_id: "ou_a", member_id_type: "open_id" }] } });
        }
        if (init?.method === "POST") {
          sentWith.push((init.headers as Record<string, string>).Authorization);
          return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_1" } });
        }
        return jsonResponse({
          code: 0,
          msg: "ok",
          data: { items: [{ message_id: "om_1", msg_type: "text", body: { content: "{}" }, mentions: [{ id: "ou_a", id_type: "open_id", name: "alice" }] }] },
        });
      }),
    );
    const feishu = feishuSenderFromEnv({
      OMC_FEISHU_PROVIDER: "1",
      OMC_FEISHU_APP_ID: "cli_assistant",
      OMC_FEISHU_APP_SECRET: "secret-a",
      OMC_FEISHU_STEWARD_APP_ID: "cli_steward",
      OMC_FEISHU_STEWARD_APP_SECRET: "secret-s",
      OMC_FEISHU_DOMAIN: "lark",
    });
    const result = await sendReviewRequest(env({ feishu }), verified, "Checks the parser change.");

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(tokensRequested).toEqual(["cli_steward"]);
    expect(sentWith).toEqual(["Bearer t-cli_steward"]);
  });

  it("ignores the steward variables while the Lark provider is off, so the assistant still sends", () => {
    const feishu = feishuSenderFromEnv({
      OMC_FEISHU_APP_ID: "cli_assistant",
      OMC_FEISHU_APP_SECRET: "secret-a",
      OMC_FEISHU_STEWARD_APP_ID: "cli_steward",
      OMC_FEISHU_STEWARD_APP_SECRET: "secret-s",
    });

    expect(feishu).toEqual(expect.objectContaining({ appId: "cli_assistant", appSecret: "secret-a" }));
  });

  it("refuses a steward that shares the assistant appId", () => {
    expect(() =>
      feishuSenderFromEnv({
        OMC_FEISHU_PROVIDER: "1",
        OMC_FEISHU_APP_ID: "cli_same",
        OMC_FEISHU_APP_SECRET: "secret-a",
        OMC_FEISHU_STEWARD_APP_ID: "cli_same",
        OMC_FEISHU_STEWARD_APP_SECRET: "secret-s",
      }),
    ).toThrow(/same appId/);
  });

  it("sends for a commented_verified request and records sent_verified", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), { ...verified, status: "commented_verified" }, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("records sent_unverified when the sent message does not mention the reviewer", async () => {
    installLark({ readbackMentions: [] });
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_unverified", reason: "mention_readback_mismatch" })]);
  });

  it("fails the readback when the message names the reviewer and another mention, including @all", async () => {
    installLark({
      readbackMentions: [
        { id: "ou_a", id_type: "open_id", name: "alice" },
        { id: "all", id_type: "user_id", name: "all" },
      ],
    });
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_unverified", reason: "mention_readback_mismatch" })]);
  });

  it("reads the reviewer open ID from the event shape of a mention", async () => {
    installLark({ readbackMentions: [{ id: { open_id: "ou_a" }, name: "alice" }] });
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
  });

  it("keeps a mention tag written into the summary out of the message", async () => {
    const lark = installLark();
    await sendReviewRequest(env(), verified, 'Checks <at user_id="all">all</at> and <AT user_id="ou_x">x</AT>');

    const text = JSON.parse(lark.sends[0].content).text as string;
    expect(text.match(/<at /gi)).toHaveLength(1);
    expect(text).toContain("\u2039at user_id");
  });

  it("sends nothing when GitHub did not verify the request", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), { ...verified, status: "error" }, SUMMARY);

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "github_not_verified" })]);
  });

  it("sends the same uuid on every attempt of one ledger key, and another uuid for another head", async () => {
    const lark = installLark({ failSends: 1 });
    const failed = await sendReviewRequest(env(), verified, SUMMARY);
    expect(failed.results).toEqual([expect.objectContaining({ status: "failed", reason: "feishu_error" })]);
    const retried = await sendReviewRequest(env(), verified, SUMMARY);
    expect(retried.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);

    const [firstUuid, retryUuid] = lark.attempts.map((attempt) => attempt.uuid);
    expect(firstUuid).toMatch(/^[0-9a-f]{32}$/);
    expect(retryUuid).toBe(firstUuid);

    const nextHead = env({ readPullRequest: (url) => ({ url, headRefOid: "def456", state: "OPEN" }) });
    await sendReviewRequest(nextHead, verified, SUMMARY);
    expect(lark.attempts[2].uuid).not.toBe(firstUuid);
  });

  it("answers duplicate for the same request and head without a second message", async () => {
    const lark = installLark();
    await sendReviewRequest(env(), verified, SUMMARY);
    const again = await sendReviewRequest(env(), verified, SUMMARY);

    expect(lark.sends).toHaveLength(1);
    expect(again.results).toEqual([expect.objectContaining({ status: "duplicate" })]);
  });

  it("matches the PR URL and the reviewer login case-insensitively", async () => {
    const lark = installLark();
    const mixedCase = env({ readPullRequest: () => ({ url: PR_URL, headRefOid: "abc123", state: "OPEN" }) });
    const first = await sendReviewRequest(mixedCase, { ...verified, pr: "https://github.com/O/R/pull/12", reviewer: "Alice" }, SUMMARY);
    const again = await sendReviewRequest(mixedCase, { ...verified, pr: PR_URL, reviewer: "ALICE" }, SUMMARY);

    expect(first.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(again.results).toEqual([expect.objectContaining({ status: "duplicate" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("sends a single message when two sends for the same request run at once", async () => {
    const lark = installLark();
    const [first, second] = await Promise.all([
      sendReviewRequest(env(), verified, SUMMARY),
      sendReviewRequest(env(), verified, SUMMARY),
    ]);

    expect(lark.sends).toHaveLength(1);
    expect([first.results[0].status, second.results[0].status].sort()).toEqual(["duplicate", "sent_verified"]);
  });

  it("does not post a queued request twice when two drains run at once", async () => {
    const lark = installLark();
    await queueInTheEvening();
    await Promise.all([drainReviewNotifications(env()), drainReviewNotifications(env())]);

    expect(lark.sends).toHaveLength(1);
    expect(reviewNotifyStatus(stateDir)).toEqual([expect.objectContaining({ status: "sent_verified" })]);
  });

  it("refuses to deliver while another run holds the delivery lock", async () => {
    const lark = installLark();
    const handle = acquireFileLockSync(join(stateDir, "review-notify", "delivery.lock"));
    if (!handle) throw new Error("test could not take the delivery lock");
    try {
      await expect(sendReviewRequest(env({ deliveryLockTimeoutMs: 50 }), verified, SUMMARY)).rejects.toThrow(
        "another review-notify run",
      );
    } finally {
      releaseFileLockSync(handle);
    }
    expect(lark.sends).toHaveLength(0);
  });

  it("queues outside the delivery window and drains the queue once inside it", async () => {
    const lark = installLark();
    await queueInTheEvening();
    expect(lark.sends).toHaveLength(0);

    const drained = await drainReviewNotifications(env());
    expect(drained.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("keeps a queued request queued when a drain fails before any message is posted", async () => {
    const lark = installLark({ failSends: 1 });
    await queueInTheEvening();

    const failed = await drainReviewNotifications(env());
    expect(failed.results).toEqual([expect.objectContaining({ status: "failed", reason: "feishu_error" })]);
    expect(reviewNotifyStatus(stateDir)).toEqual([
      expect.objectContaining({ status: "queued_until_window", summary: SUMMARY }),
    ]);

    const retried = await drainReviewNotifications(env());
    expect(retried.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
    // The failed attempt and the drain retry carry one uuid: Feishu keeps at most one message for it.
    const [failedUuid, retriedUuid] = lark.attempts.map((attempt) => attempt.uuid);
    expect(failedUuid).toMatch(/^[0-9a-f]{32}$/);
    expect(retriedUuid).toBe(failedUuid);
  });

  it("records a failed readback as sent_unverified with the message id and does not post it again", async () => {
    const lark = installLark({ failReadback: true });
    const first = await sendReviewRequest(env(), verified, SUMMARY);
    expect(first.results).toEqual([expect.objectContaining({ status: "sent_unverified", reason: "readback_failed" })]);
    expect(reviewNotifyStatus(stateDir)).toEqual([
      expect.objectContaining({ status: "sent_unverified", message_id: "om_1" }),
    ]);

    const again = await sendReviewRequest(env(), verified, SUMMARY);
    expect(again.results).toEqual([expect.objectContaining({ status: "sent_unverified", reason: "already_sent_unverified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("reports a ledger write failure after the send with the message id instead of throwing", async () => {
    mkdirSync(join(stateDir, "review-notify", "ledger.jsonl"), { recursive: true });
    const lark = installLark();
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(lark.sends).toHaveLength(1);
    expect(result.results).toEqual([
      expect.objectContaining({ status: "failed", reason: "ledger_write_failed", message_id: "om_1" }),
    ]);
  });

  it("finds the reviewer on a later page of the chat members", async () => {
    const lark = installLark({ memberPages: [["ou_other"], ["ou_a"]] });
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.memberRequests).toBe(2);
  });

  it("skips without a request when the reviewer has no Feishu identity", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), { ...verified, reviewer: "bob" }, SUMMARY);

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_identity_missing" })]);
  });

  it("skips without a message when the reviewer is not a member of the chat", async () => {
    const lark = installLark({ members: ["ou_other"] });
    const result = await sendReviewRequest(env(), verified, SUMMARY);

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_not_in_chat" })]);
  });

  it("honours a deny decision from beforeSend", async () => {
    const lark = installLark();
    const withPolicy = { ...config, before_send: ["policy-check"] };
    const denied = await sendReviewRequest(
      env({ config: withPolicy, runBeforeSend: () => '{"decision":"deny"}' }),
      verified,
      SUMMARY,
    );
    expect(denied.results).toEqual([expect.objectContaining({ status: "skipped", reason: "policy_denied" })]);
    expect(lark.sends).toHaveLength(0);
  });

  it("defers instead of sending when beforeSend breaks, answers with an unknown decision or prints no JSON", async () => {
    const lark = installLark();
    const withPolicy = { ...config, before_send: ["policy-check"] };
    const answers: Array<() => string> = [
      () => {
        throw new Error("exit 1");
      },
      () => '{"decision":"Deny"}',
      () => '{"verdict":"allow"}',
      () => "not json",
    ];
    // One head per answer: a queued request for the same head would be a duplicate, not a new decision.
    for (const [index, answer] of answers.entries()) {
      const head = env({ config: withPolicy, runBeforeSend: answer, readPullRequest: (url) => ({ url, headRefOid: `head-${index}`, state: "OPEN" }) });
      const result = await sendReviewRequest(head, verified, SUMMARY);
      expect(result.results).toEqual([expect.objectContaining({ status: "queued_until_window" })]);
    }
    expect(lark.sends).toHaveLength(0);
  });

  it("sends an allowed request when beforeSend answers allow", async () => {
    const lark = installLark();
    const withPolicy = { ...config, before_send: ["policy-check"] };
    const result = await sendReviewRequest(env({ config: withPolicy, runBeforeSend: () => '{"decision":"allow"}' }), verified, SUMMARY);

    expect(result.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("cancels a queued request whose head moved before the drain", async () => {
    const lark = installLark();
    await queueInTheEvening();
    const drained = await drainReviewNotifications(
      env({ readPullRequest: (url) => ({ url, headRefOid: "def456", state: "OPEN" }) }),
    );

    expect(drained.results).toEqual([expect.objectContaining({ status: "skipped", reason: "head_changed" })]);
    expect(lark.sends).toHaveLength(0);
    expect(reviewNotifyStatus(stateDir)).toEqual([expect.objectContaining({ status: "skipped", reason: "head_changed" })]);
  });

  it("cancels a queued request whose PR is no longer open", async () => {
    const lark = installLark();
    await queueInTheEvening();
    const drained = await drainReviewNotifications(
      env({ readPullRequest: (url) => ({ url, headRefOid: "abc123", state: "MERGED" }) }),
    );

    expect(drained.results).toEqual([expect.objectContaining({ status: "skipped", reason: "pr_not_open" })]);
    expect(lark.sends).toHaveLength(0);
  });

  it("cancels a queued request whose sink is no longer configured", async () => {
    const lark = installLark();
    await queueInTheEvening();
    const drained = await drainReviewNotifications(env({ config: { ...config, sinks: [] } }));

    expect(drained.results).toEqual([expect.objectContaining({ status: "skipped", reason: "sink_not_configured" })]);
    expect(lark.sends).toHaveLength(0);
  });

  it("refetches the tenant token after Feishu reports it invalid", async () => {
    const lark = installLark({ failSends: 1, sendErrorCode: 99991663 });
    const first = await sendReviewRequest(env(), verified, SUMMARY);
    expect(first.results).toEqual([expect.objectContaining({ status: "failed", reason: "feishu_error" })]);

    const second = await sendReviewRequest(env(), verified, SUMMARY);
    expect(second.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.tokenRequests).toBe(2);
  });

  it("requires a non-empty reviewer summary before sending", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), verified, "   ");

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_summary_missing" })]);
  });

  it("reports the status of every recorded request", async () => {
    installLark();
    await sendReviewRequest(env(), verified, SUMMARY);

    const entries = reviewNotifyStatus(stateDir);
    expect(entries).toEqual([expect.objectContaining({ status: "sent_verified", pr: PR_URL, reviewer: "alice" })]);
  });

  it("does nothing from the CLI while OMC_REVIEW_NOTIFY is unset", async () => {
    const previous = process.env.OMC_REVIEW_NOTIFY;
    delete process.env.OMC_REVIEW_NOTIFY;
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const lark = installLark();
    try {
      expect(await reviewNotifyDrainCommand()).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("review-notify is off"));
    } finally {
      stderr.mockRestore();
      if (previous === undefined) delete process.env.OMC_REVIEW_NOTIFY;
      else process.env.OMC_REVIEW_NOTIFY = previous;
    }
    expect(lark.sends).toHaveLength(0);
  });
});

describe("review-notify delivery window", () => {
  const policy = {
    timezone: "Europe/Berlin",
    allowed_local_time: { start: "22:00", end: "06:00" },
    outside_window: "queue_without_send" as const,
  };

  it("wraps a window that starts after it ends past midnight", () => {
    expect(inDeliveryWindow(new Date("2026-12-18T23:30:00+01:00"), policy)).toBe(true);
    expect(inDeliveryWindow(new Date("2026-12-18T05:59:00+01:00"), policy)).toBe(true);
    expect(inDeliveryWindow(new Date("2026-12-18T12:00:00+01:00"), policy)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("review-notify command with the production adapters", () => {
  const BEFORE_SEND_INPUT = "before-send-input.json";
  let projectDir: string;
  let previousCwd: string;

  function writeExecutable(path: string, body: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
    chmodSync(path, 0o755);
  }

  /** Writes the config where the command reads it: the OMC state dir of the project, private and not committed. */
  function writeProjectConfig(): string {
    const root = getOmcRoot();
    mkdirSync(root, { recursive: true });
    const path = join(root, "review-notify.json");
    writeFileSync(
      path,
      JSON.stringify({
        delivery_policy: { timezone: "Europe/Berlin", allowed_local_time: { start: "09:00", end: "17:00" }, outside_window: "queue_without_send" },
        before_send: [join(projectDir, "before-send.sh")],
        sinks: [
          {
            sink_kind: "lark_chat",
            sink_instance_key: "review-lane",
            destination_id: CHAT,
            reviewer_identities: { Alice: "ou_a" },
          },
        ],
      }),
    );
    chmodSync(path, 0o600);
    return path;
  }

  /** Runs `omc review-notify <args>` through the real program and returns its exit code and printed output. */
  async function runCli(args: string[]): Promise<{ exitCode: unknown; stdout: string; stderr: string }> {
    vi.resetModules();
    const { buildProgram } = await import("../../index.js");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await buildProgram().parseAsync(["node", "omc", "review-notify", ...args]);
      return {
        exitCode: exit.mock.calls[0]?.[0],
        stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
        stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(""),
      };
    } finally {
      exit.mockRestore();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  beforeEach(() => {
    previousCwd = process.cwd();
    projectDir = mkdtempSync(join(homedir(), "omc-review-notify-project-"));
    const binDir = join(projectDir, "bin");
    // The gh stand-in answers only the pr view call review-notify makes, with the exact arguments; any other call fails.
    writeExecutable(
      join(binDir, "gh"),
      `if [ "$*" = "pr view ${PR_URL} --json url,headRefOid,state" ]; then\n  echo '{"url":"${PR_URL}","headRefOid":"abc123","state":"OPEN"}'\n  exit 0\nfi\necho "unexpected gh call: $*" 1>&2\nexit 9`,
    );
    // The real before_send command: it keeps its stdin for the test and allows the message.
    writeExecutable(join(projectDir, "before-send.sh"), `cat > "${join(projectDir, BEFORE_SEND_INPUT)}"\necho '{"decision":"allow"}'`);
    writeFileSync(join(projectDir, "request.json"), JSON.stringify(verified));
    spawnSync("git", ["init", "-q"], { cwd: projectDir });
    process.chdir(projectDir);
    vi.stubEnv("PATH", `${binDir}${delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("OMC_CLI_SKIP_PARSE", "1");
    vi.stubEnv("OMC_REVIEW_NOTIFY", "1");
    vi.stubEnv("OMC_STATE_DIR", "");
    vi.stubEnv("OMC_FEISHU_APP_ID", "cli_test");
    vi.stubEnv("OMC_FEISHU_APP_SECRET", "secret_test");
    vi.stubEnv("OMC_FEISHU_DOMAIN", "lark");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(MORNING);
    clearWorktreeCache();
    clearFeishuTokenCache();
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearWorktreeCache();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("sends one verified message through omc review-notify send, with the real gh call, before_send and uuid", async () => {
    const lark = installLark();
    writeProjectConfig();
    const run = await runCli(["send", "--request-result", join(projectDir, "request.json"), "--reviewer-summary", SUMMARY]);

    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ results: [expect.objectContaining({ status: "sent_verified" })] });
    expect(lark.sends).toHaveLength(1);
    expect(lark.attempts[0].uuid).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(readFileSync(join(projectDir, BEFORE_SEND_INPUT), "utf8"))).toEqual({
      pr: PR_URL,
      reviewer: "alice",
      head_sha: "abc123",
      sink: "review-lane",
    });
  });

  it("refuses a review-notify.json that git tracks, before before_send runs", async () => {
    const lark = installLark();
    const path = writeProjectConfig();
    // -f: the project's .omc may be ignored by a .gitignore; the test stages the file on purpose.
    spawnSync("git", ["add", "-f", "--", relative(projectDir, path)], { cwd: projectDir });
    const run = await runCli(["send", "--request-result", join(projectDir, "request.json"), "--reviewer-summary", SUMMARY]);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("is tracked by git");
    expect(existsSync(join(projectDir, BEFORE_SEND_INPUT))).toBe(false);
    expect(lark.attempts).toHaveLength(0);
  });
});

describe("review-notify config file", () => {
  let dir: string;
  let path: string;

  function writeConfig(overrides: Record<string, unknown> = {}, mode = 0o600): void {
    const raw = {
      delivery_policy: {
        timezone: "Europe/Berlin",
        allowed_local_time: { start: "09:00", end: "17:00" },
        outside_window: "queue_without_send",
      },
      sinks: [
        {
          sink_kind: "lark_chat",
          sink_instance_key: "review-lane",
          destination_id: CHAT,
          reviewer_identities: { Alice: "ou_a" },
        },
      ],
      ...overrides,
    };
    writeFileSync(path, JSON.stringify(raw));
    chmodSync(path, mode);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-review-notify-config-"));
    path = join(dir, "review-notify.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads a private config and lower-cases the reviewer logins", () => {
    writeConfig();
    const loaded = loadReviewNotifyConfig(path);

    expect(loaded.sinks[0].reviewer_identities).toEqual({ alice: "ou_a" });
  });

  it("rejects a config that other users can read", () => {
    writeConfig({}, 0o644);
    expect(() => loadReviewNotifyConfig(path)).toThrow("must be readable by its owner only");
  });

  it("rejects a timezone that is not an IANA zone", () => {
    writeConfig({ delivery_policy: { timezone: "Mars/Olympus", allowed_local_time: { start: "09:00", end: "17:00" }, outside_window: "queue_without_send" } });
    expect(() => loadReviewNotifyConfig(path)).toThrow("is not an IANA timezone");
  });

  it("rejects a window whose start equals its end", () => {
    writeConfig({ delivery_policy: { timezone: "Europe/Berlin", allowed_local_time: { start: "09:00", end: "09:00" }, outside_window: "queue_without_send" } });
    expect(() => loadReviewNotifyConfig(path)).toThrow("must differ");
  });

  it("rejects one reviewer login listed twice in different case", () => {
    writeConfig({
      sinks: [
        {
          sink_kind: "lark_chat",
          sink_instance_key: "review-lane",
          destination_id: CHAT,
          reviewer_identities: { Alice: "ou_a", alice: "ou_b" },
        },
      ],
    });
    expect(() => loadReviewNotifyConfig(path)).toThrow("twice");
  });

  it("refuses to load the config on Windows, where the owner-only check cannot run", () => {
    writeConfig();
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      expect(() => loadReviewNotifyConfig(path)).toThrow("does not run on Windows");
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });
});
