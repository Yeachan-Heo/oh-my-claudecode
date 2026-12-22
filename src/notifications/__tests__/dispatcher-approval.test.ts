import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { sendFeishu } from "../dispatcher.js";
import { clearFeishuTokenCache } from "../feishu.js";
import type { NotificationPayload } from "../types.js";

const CHAT = "oc_chat1";
const REF = { runsRoot: "/runs", runId: "run-1", activationId: "act-1" };
const PAYLOAD: NotificationPayload = {
  event: "approval-request",
  sessionId: "session-1",
  message: "Deploy?",
  timestamp: "2026-12-20T10:00:00.000Z",
  approval: REF,
};

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Feishu: the token request and each message send; the sent bodies are kept. */
function installSends(): Array<{ msg_type: string; receive_id: string; content: string }> {
  const sends: Array<{ msg_type: string; receive_id: string; content: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-test", expire: 7200 });
      }
      sends.push(JSON.parse(String(init?.body)));
      return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_sent_1" } });
    }),
  );
  return sends;
}

describe("Feishu approval gates in the dispatcher", () => {
  const savedEnv = new Map<string, string | undefined>();
  const ENV_KEYS = ["OMC_HOME", "OMC_FEISHU_PROVIDER", "OMC_FEISHU_CONSUME"] as const;
  let home: string;
  let project: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
    home = mkdtempSync(join(tmpdir(), "omc-dispatch-home-"));
    project = mkdtempSync(join(tmpdir(), "omc-dispatch-project-"));
    process.env.OMC_HOME = home;
    delete process.env.OMC_FEISHU_PROVIDER;
    delete process.env.OMC_FEISHU_CONSUME;
    clearFeishuTokenCache();
    vi.spyOn(process, "cwd").mockReturnValue(project);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  const target = { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: CHAT, authorizedOpenIds: ["ou_alice"] };

  it("sends the approval as text and writes no card while the provider switch is off", async () => {
    const sends = installSends();

    const result = await sendFeishu(target, PAYLOAD);

    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });
    expect(sends).toHaveLength(1);
    expect(sends[0].msg_type).toBe("text");
    expect(existsSync(join(home, "state", "lark", "cards"))).toBe(false);
  });

  it("sends an interactive card and stores it under the global state root, not the project directory", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    const sends = installSends();

    const result = await sendFeishu(target, PAYLOAD);

    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });
    expect(sends[0].msg_type).toBe("interactive");
    expect(existsSync(join(home, "state", "lark", "cards", "om_sent_1.json"))).toBe(true);
    expect(existsSync(join(project, ".omc"))).toBe(false);
  });

  it("sends the approval as text while only the provider is on, because no click would be read", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    const sends = installSends();

    const result = await sendFeishu(target, PAYLOAD);

    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });
    expect(sends[0].msg_type).toBe("text");
    expect(existsSync(join(home, "state", "lark", "cards"))).toBe(false);
  });

  it("puts the configured mention in its own lark_md element, where an <at> tag notifies the person, and the message in plain_text", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_CONSUME = "1";
    const sends = installSends();

    await sendFeishu({ ...target, mention: "<at id=ou_ops></at>" }, PAYLOAD);

    const card = JSON.parse(sends[0].content) as { elements: unknown[] };
    expect(card.elements).toEqual([
      { tag: "div", text: { tag: "lark_md", content: "<at id=ou_ops></at>" } },
      { tag: "div", text: { tag: "plain_text", content: "Deploy?" } },
      { tag: "action", actions: expect.any(Array) },
    ]);
  });

  it("sends the approval as text when no operator is listed, because no card button could be pressed", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    const sends = installSends();

    const result = await sendFeishu({ ...target, authorizedOpenIds: [] }, PAYLOAD);

    expect(result).toEqual({ platform: "feishu", success: true, messageId: "om_sent_1" });
    expect(sends[0].msg_type).toBe("text");
    expect(existsSync(join(home, "state", "lark", "cards"))).toBe(false);
  });
});
