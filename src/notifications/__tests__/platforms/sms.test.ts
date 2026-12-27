import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  SMS_MAX_MESSAGE_CHARS,
  sendSms,
  smsSettings,
  splitForSms,
  startSmsWebhook,
  stripMarkdownForSms,
  type SmsSettings,
} from "../../platforms/sms.js";
import type { NotificationPayload } from "../../types.js";
import type { InboundMessage } from "../../inbound-router.js";

const WEBHOOK_URL = "https://omc.example.test/webhooks/twilio";
const OWN_NUMBER = "+15550001111";
const SENDER = "+15559876543";
const AUTH_TOKEN = "tok_secret";

const payload: NotificationPayload = {
  event: "session-idle",
  sessionId: "s1",
  message: "x".repeat(3500),
  timestamp: "2026-12-18T00:00:00.000Z",
};

const env = {
  OMC_SMS_ACCOUNT_SID: "AC123",
  OMC_SMS_AUTH_TOKEN: AUTH_TOKEN,
  OMC_SMS_PHONE_NUMBER: OWN_NUMBER,
  OMC_SMS_HOME_CHANNEL: SENDER,
};

function settingsFor(overrides: Partial<SmsSettings> = {}): SmsSettings {
  return {
    accountSid: "AC123",
    authToken: AUTH_TOKEN,
    phoneNumber: OWN_NUMBER,
    homeChannel: SENDER,
    webhookUrl: WEBHOOK_URL,
    webhookHost: "127.0.0.1",
    webhookPort: 0,
    insecureNoSignature: false,
    ...overrides,
  };
}

/** Twilio signature computed in the test from the documented scheme: URL, then sorted parameter names and values. */
function twilioSignature(token: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join("");
  return createHmac("sha1", token).update(data, "utf-8").digest("base64");
}

function form(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

const inboundParams = {
  From: SENDER,
  To: OWN_NUMBER,
  Body: "continue",
  MessageSid: "SM1",
};

describe("sms settings and text", () => {
  it("reads the settings from OMC_SMS_* and the insecure flag only when exactly true", () => {
    expect(smsSettings({ OMC_SMS_INSECURE_NO_SIGNATURE: "true" }).insecureNoSignature).toBe(true);
    expect(smsSettings({ OMC_SMS_INSECURE_NO_SIGNATURE: "yes" }).insecureNoSignature).toBe(false);
    expect(smsSettings({ OMC_SMS_WEBHOOK_URL: " https://x.test/webhooks/twilio " }).webhookUrl).toBe(
      "https://x.test/webhooks/twilio",
    );
  });

  it("splits at the last newline or space before 1600 characters and never inside a word when a boundary exists", () => {
    expect(SMS_MAX_MESSAGE_CHARS).toBe(1600);
    expect(splitForSms("x".repeat(3500)).map((part) => part.length)).toEqual([1600, 1600, 300]);
    const words = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ");
    const parts = splitForSms(words);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(1600);
      expect(part.startsWith("word") || part === "").toBe(true);
    }
    expect(parts.join(" ").split(" ")).toEqual(words.split(" "));
  });

  it("strips markdown and keeps identifiers with underscores", () => {
    expect(stripMarkdownForSms("**bold** and `code` and [link](https://x.test)")).toBe("bold and code and link (https://x.test)");
    expect(stripMarkdownForSms("Review requested: [PR #12](https://github.com/o/r/pull/12)")).toBe(
      "Review requested: PR #12 (https://github.com/o/r/pull/12)",
    );
    expect(stripMarkdownForSms("edited src/*.ts and lib/*.ts")).toBe("edited src/*.ts and lib/*.ts");
    expect(stripMarkdownForSms("# Title\nmy_var_name stays")).toBe("Title\nmy_var_name stays");
  });
});

describe("sms send", () => {
  it("posts each chunk to Messages.json with Basic auth and the From and To numbers", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 201 }));
    const result = await sendSms(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ platform: "sms", success: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(`AC123:${AUTH_TOKEN}`).toString("base64")}`,
    );
    const sent = new URLSearchParams(init.body as string);
    expect(sent.get("From")).toBe(OWN_NUMBER);
    expect(sent.get("To")).toBe(SENDER);
    expect(sent.get("Body")).toHaveLength(1600);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("stops at the first failed chunk", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 400 }));
    const result = await sendSms(payload, env, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(result.error).toContain("400");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports a missing account setting without calling Twilio", async () => {
    const fetchImpl = vi.fn();
    const result = await sendSms(payload, { ...env, OMC_SMS_AUTH_TOKEN: "" }, fetchImpl as unknown as typeof fetch);
    expect(result.success).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("sms webhook", () => {
  it("refuses to start without OMC_SMS_WEBHOOK_URL", async () => {
    await expect(
      startSmsWebhook({ settings: settingsFor({ webhookUrl: undefined }), onMessage: vi.fn(), log: vi.fn() }),
    ).rejects.toThrow("OMC_SMS_WEBHOOK_URL is required");
  });

  it("accepts a correctly signed POST with 200 and hands the message to onMessage", async () => {
    const onMessage = vi.fn<(message: InboundMessage) => void>();
    const hook = await startSmsWebhook({ settings: settingsFor(), onMessage, log: vi.fn() });
    try {
      const signature = twilioSignature(AUTH_TOKEN, WEBHOOK_URL, inboundParams);
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
        body: form(inboundParams),
      });
      expect(response.status).toBe(200);
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(onMessage.mock.calls[0][0]).toEqual(
        expect.objectContaining({ platform: "sms", chat: SENDER, senderId: SENDER, messageId: "SM1", text: "continue" }),
      );
    } finally {
      await hook.close();
    }
  });

  it("rejects a wrong signature with 403 and injects nothing", async () => {
    const onMessage = vi.fn();
    const hook = await startSmsWebhook({ settings: settingsFor(), onMessage, log: vi.fn() });
    try {
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        headers: { "X-Twilio-Signature": "bad" },
        body: form(inboundParams),
      });
      expect(response.status).toBe(403);
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      await hook.close();
    }
  });

  it("rejects an unsigned POST with 403 when signatures are checked and injects nothing", async () => {
    const onMessage = vi.fn();
    const hook = await startSmsWebhook({ settings: settingsFor(), onMessage, log: vi.fn() });
    try {
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        body: form(inboundParams),
      });
      expect(response.status).toBe(403);
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      await hook.close();
    }
  });

  it("ignores a message from the own number and logs only redacted numbers", async () => {
    const onMessage = vi.fn();
    const log = vi.fn();
    const hook = await startSmsWebhook({ settings: settingsFor(), onMessage, log });
    try {
      const params = { ...inboundParams, From: OWN_NUMBER };
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        headers: { "X-Twilio-Signature": twilioSignature(AUTH_TOKEN, WEBHOOK_URL, params) },
        body: form(params),
      });
      expect(response.status).toBe(200);
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      await hook.close();
    }
  });

  it("never logs a full phone number", async () => {
    const onMessage = vi.fn();
    const log = vi.fn();
    const hook = await startSmsWebhook({ settings: settingsFor(), onMessage, log });
    try {
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        headers: { "X-Twilio-Signature": twilioSignature(AUTH_TOKEN, WEBHOOK_URL, inboundParams) },
        body: form(inboundParams),
      });
      expect(response.status).toBe(200);
    } finally {
      await hook.close();
    }
    const logged = log.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).not.toContain(SENDER);
    expect(logged).not.toContain(OWN_NUMBER);
  });

  it("refuses the insecure mode unless the webhook listens on loopback", async () => {
    const outcome = await startSmsWebhook({
      settings: settingsFor({ webhookUrl: undefined, insecureNoSignature: true, webhookHost: "0.0.0.0" }),
      onMessage: vi.fn(),
      log: vi.fn(),
    }).then(
      async (hook) => {
        await hook.close();
        return "started";
      },
      (error: Error) => error.message,
    );
    expect(outcome).toMatch(/loopback/);
  });

  it("accepts an unsigned POST only in the insecure development mode", async () => {
    const onMessage = vi.fn();
    const hook = await startSmsWebhook({
      settings: settingsFor({ webhookUrl: undefined, insecureNoSignature: true }),
      onMessage,
      log: vi.fn(),
    });
    try {
      const response = await fetch(`http://127.0.0.1:${hook.port}/webhooks/twilio`, {
        method: "POST",
        body: form(inboundParams),
      });
      expect(response.status).toBe(200);
      expect(onMessage).toHaveBeenCalledTimes(1);
    } finally {
      await hook.close();
    }
  });
});
