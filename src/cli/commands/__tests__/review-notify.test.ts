import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { clearFeishuTokenCache } from "../../../notifications/feishu.js";
import {
  drainReviewNotifications,
  feishuSenderFromEnv,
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

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

interface FakeLark {
  sends: Array<{ receive_id: string; msg_type: string; content: string }>;
  readbacks: number;
}

/** Fake Feishu API: tenant token, chat members, text send and message readback with the given mentions. */
function installLark(options: { members?: string[]; readbackMentions?: unknown[] } = {}): FakeLark {
  const api: FakeLark = { sends: [], readbacks: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 });
      }
      if (url.includes("/open-apis/im/v1/chats/") && url.includes("/members")) {
        const items = (options.members ?? ["ou_a"]).map((member_id) => ({ member_id, member_id_type: "open_id" }));
        return jsonResponse({ code: 0, msg: "ok", data: { has_more: false, items } });
      }
      if (init?.method === "POST") {
        api.sends.push(JSON.parse(String(init.body)));
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: `om_${api.sends.length}` } });
      }
      api.readbacks++;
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
      now: new Date("2026-12-18T10:00:00+01:00"),
      readPullRequest: (url) => ({ url, headRefOid: "abc123", state: "OPEN" }),
      runBeforeSend: () => '{"decision":"allow"}',
      ...overrides,
    };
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
    const result = await sendReviewRequest(env(), verified, "Checks the parser change.");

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

  it("fails with mention_readback_mismatch when the sent message does not mention the reviewer", async () => {
    installLark({ readbackMentions: [] });
    const result = await sendReviewRequest(env(), verified, "Checks the parser change.");

    expect(result.results).toEqual([expect.objectContaining({ status: "failed", reason: "mention_readback_mismatch" })]);
  });

  it("sends nothing when GitHub did not verify the request", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), { ...verified, status: "error" }, "Checks the parser change.");

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "github_not_verified" })]);
  });

  it("answers duplicate for the same request and head without a second message", async () => {
    const lark = installLark();
    await sendReviewRequest(env(), verified, "Checks the parser change.");
    const again = await sendReviewRequest(env(), verified, "Checks the parser change.");

    expect(lark.sends).toHaveLength(1);
    expect(again.results).toEqual([expect.objectContaining({ status: "duplicate" })]);
  });

  it("queues outside the delivery window and drains the queue once inside it", async () => {
    const lark = installLark();
    const evening = env({ now: new Date("2026-12-18T20:00:00+01:00") });
    const queued = await sendReviewRequest(evening, verified, "Checks the parser change.");

    expect(queued.results).toEqual([expect.objectContaining({ status: "queued_until_window" })]);
    expect(lark.sends).toHaveLength(0);

    const drained = await drainReviewNotifications(env({ now: new Date("2026-12-18T10:00:00+01:00") }));
    expect(drained.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("skips without a request when the reviewer has no Feishu identity", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), { ...verified, reviewer: "bob" }, "Checks the parser change.");

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_identity_missing" })]);
  });

  it("skips without a message when the reviewer is not a member of the chat", async () => {
    const lark = installLark({ members: ["ou_other"] });
    const result = await sendReviewRequest(env(), verified, "Checks the parser change.");

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_not_in_chat" })]);
  });

  it("honours a deny decision from beforeSend and fails open when the command breaks", async () => {
    const lark = installLark();
    const withPolicy = { ...config, before_send: ["policy-check"] };
    const denied = await sendReviewRequest(
      env({ config: withPolicy, runBeforeSend: () => '{"decision":"deny"}' }),
      verified,
      "Checks the parser change.",
    );
    expect(denied.results).toEqual([expect.objectContaining({ status: "skipped", reason: "policy_denied" })]);
    expect(lark.sends).toHaveLength(0);

    const broken = await sendReviewRequest(
      env({
        config: withPolicy,
        runBeforeSend: () => {
          throw new Error("exit 1");
        },
      }),
      verified,
      "Checks the parser change.",
    );
    expect(broken.results).toEqual([expect.objectContaining({ status: "sent_verified" })]);
    expect(lark.sends).toHaveLength(1);
  });

  it("requires a non-empty reviewer summary before sending", async () => {
    const lark = installLark();
    const result = await sendReviewRequest(env(), verified, "   ");

    expect(lark.sends).toHaveLength(0);
    expect(result.results).toEqual([expect.objectContaining({ status: "skipped", reason: "reviewer_summary_missing" })]);
  });

  it("reports the status of every recorded request", async () => {
    installLark();
    await sendReviewRequest(env(), verified, "Checks the parser change.");

    const entries = reviewNotifyStatus(stateDir);
    expect(entries).toEqual([expect.objectContaining({ status: "sent_verified", pr: PR_URL, reviewer: "alice" })]);
  });
});
