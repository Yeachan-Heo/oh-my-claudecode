import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { dispatchNotifications, sendFeishu, sendWebhook } from "../dispatcher.js";
import { clearFeishuTokenCache } from "../feishu.js";
import { registerPlatform, type PlatformAdapter } from "../platforms/registry.js";
import type { NotificationConfig, NotificationPayload } from "../types.js";

// Shaped like a GitHub personal access token. It must never leave the machine in clear text.
const SECRET = "ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const ADAPTER_ID = "fake-chat";
const WEBHOOK = { enabled: true, url: "https://hooks.example.com/omc" };
const CONFIG = { enabled: true } as NotificationConfig;

function payloadWithSecret(): NotificationPayload {
  return {
    event: "ask-user-question",
    sessionId: "adapter-sess",
    message: `Waiting for input\n\nexport GITHUB_TOKEN=${SECRET}`,
    timestamp: "2026-12-31T10:00:00.000Z",
    question: `Use ${SECRET} here?`,
    askUserQuestionPrompts: [
      {
        question: `Use ${SECRET} here?`,
        header: `Token ${SECRET}`,
        options: [{ label: SECRET, description: `key ${SECRET}` }],
        multiSelect: false,
      },
    ],
  };
}

/** Registers a fake chat adapter that records every payload it is sent. */
function registerFakeChat(): NotificationPayload[] {
  const received: NotificationPayload[] = [];
  const adapter: PlatformAdapter = {
    id: ADAPTER_ID,
    send: async (payload) => {
      received.push(payload);
      return { platform: ADAPTER_ID, success: true };
    },
  };
  registerPlatform(adapter);
  return received;
}

/** The body the built-in generic webhook sends for a payload: the reference for what a built-in platform sends. */
async function webhookBody(payload: NotificationPayload): Promise<Record<string, unknown>> {
  const fetchMock: ReturnType<typeof vi.fn> = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await sendWebhook(WEBHOOK, payload);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  return JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
}

describe("chat adapters receive the text the built-in platforms send", () => {
  beforeEach(() => {
    vi.stubEnv("OMC_FAKE_CHAT", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("gets the masked message, and the caller's payload is left unchanged", async () => {
    const received = registerFakeChat();
    const payload = payloadWithSecret();
    const body = await webhookBody(payload);

    const result = await dispatchNotifications(CONFIG, "ask-user-question", payload, undefined, [ADAPTER_ID]);

    expect(result.results).toEqual([{ platform: ADAPTER_ID, success: true }]);
    expect(received).toHaveLength(1);
    expect(received[0].message).toBe(body.message);
    expect(received[0].message).not.toContain(SECRET);
    expect(payload.message).toContain(SECRET);
  });

  it("gets the question and every string of the prompts masked, as the webhook body carries them", async () => {
    const received = registerFakeChat();
    const payload = payloadWithSecret();
    const body = await webhookBody(payload);

    await dispatchNotifications(CONFIG, "ask-user-question", payload, undefined, [ADAPTER_ID]);

    expect(received[0].question).toBe(body.question);
    expect(received[0].askUserQuestionPrompts).toEqual(body.ask_user_question_prompts);
    expect(JSON.stringify(received[0].askUserQuestionPrompts)).not.toContain(SECRET);
    expect(payload.askUserQuestionPrompts?.[0].options[0].label).toBe(SECRET);
  });

  it("masks a message given for this platform alone", async () => {
    const received = registerFakeChat();
    const platformMessages = new Map([[ADAPTER_ID, `Template ${SECRET}`]]);

    await dispatchNotifications(CONFIG, "session-idle", payloadWithSecret(), platformMessages, [ADAPTER_ID]);

    expect(received[0].message).toMatch(/^Template /);
    expect(received[0].message).not.toContain(SECRET);
  });
});

describe("the Feishu approval card carries the masked message", () => {
  const TARGET = { enabled: true, appId: "cli_test", appSecret: "secret_test", chatId: "oc_chat1", authorizedOpenIds: ["ou_alice"] };
  const REF = { runsRoot: "/runs", runId: "run-1", activationId: "act-1" };
  let home: string;
  let project: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omc-adapter-redaction-home-"));
    project = mkdtempSync(join(tmpdir(), "omc-adapter-redaction-project-"));
    vi.stubEnv("OMC_HOME", home);
    vi.stubEnv("OMC_FEISHU_PROVIDER", "0");
    vi.stubEnv("OMC_FEISHU_CONSUME", "0");
    clearFeishuTokenCache();
    vi.spyOn(process, "cwd").mockReturnValue(project);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }

  /** Fake Feishu: the token request and each message send; the sent bodies are kept. */
  function installFeishuSends(): Array<{ msg_type: string; content: string }> {
    const sends: Array<{ msg_type: string; content: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, msg: "ok", tenant_access_token: "t-test", expire: 7200 });
        }
        sends.push(JSON.parse(String(init?.body)) as { msg_type: string; content: string });
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: "om_sent_1" } });
      }),
    );
    return sends;
  }

  it("shows the same masked text as the Feishu text message, and no clear-text secret", async () => {
    const sends = installFeishuSends();
    const payload: NotificationPayload = {
      event: "approval-request",
      sessionId: "feishu-sess",
      message: `Deploy with ${SECRET} now?`,
      timestamp: "2026-12-31T10:00:00.000Z",
      approval: REF,
    };

    await sendFeishu(TARGET, payload);
    vi.stubEnv("OMC_FEISHU_PROVIDER", "1");
    vi.stubEnv("OMC_FEISHU_CONSUME", "1");
    await sendFeishu(TARGET, payload);

    expect(sends).toHaveLength(2);
    expect(sends[0].msg_type).toBe("text");
    expect(sends[1].msg_type).toBe("interactive");
    const textMessage = (JSON.parse(sends[0].content) as { text: string }).text;
    expect(textMessage).not.toContain(SECRET);
    expect(sends[1].content).not.toContain(SECRET);
    expect(JSON.parse(sends[1].content).elements).toContainEqual({
      tag: "div",
      text: { tag: "plain_text", content: textMessage },
    });
  });
});
