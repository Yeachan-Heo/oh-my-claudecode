/**
 * The webhook body template (bodyTemplate): its strings are filled from the payload, a template replaces the fixed
 * field set only when it is set, and a template that is not a JSON object is refused before anything is sent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchNotifications, sendWebhook } from "../dispatcher.js";
import type { NotificationConfig, NotificationPayload, WebhookNotificationConfig } from "../types.js";

const URL_MAIN = "https://hooks.example.test/main";

function payload(): NotificationPayload {
  return {
    event: "session-idle",
    sessionId: "s1",
    message: "idle",
    timestamp: "2026-12-26T10:00:00.000Z",
  };
}

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>, call = 0): unknown {
  return JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webhook body template", () => {
  it("fills the template strings from the payload and keeps numbers and booleans as written", async () => {
    const projectName = 'a "b"\nc\\d';
    const fetchMock = stubFetch();

    const result = await sendWebhook(
      { enabled: true, url: URL_MAIN, bodyTemplate: { chat_id: 42, text: "{{projectName}}", on: true } },
      { ...payload(), projectName },
    );

    expect(result).toEqual({ platform: "webhook", success: true });
    expect(sentBody(fetchMock)).toEqual({ chat_id: 42, text: projectName, on: true });
  });

  it("sends the fixed field set when no template is set", async () => {
    const fetchMock = stubFetch();

    await sendWebhook({ enabled: true, url: URL_MAIN }, payload());

    expect(sentBody(fetchMock)).toMatchObject({ event: "session-idle", session_id: "s1", message: "idle" });
  });

  it.each(["{}", [], null])("refuses bodyTemplate %j without sending anything", async (bodyTemplate) => {
    const fetchMock = stubFetch();
    const config = { enabled: true, url: URL_MAIN, bodyTemplate } as unknown as WebhookNotificationConfig;

    const result = await sendWebhook(config, payload());

    expect(result).toEqual({ platform: "webhook", success: false, error: "bodyTemplate must be a JSON object" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes the top-level body template for an event that has its own url", async () => {
    const fetchMock = stubFetch();
    const config: NotificationConfig = {
      enabled: true,
      webhook: { enabled: true, url: URL_MAIN, bodyTemplate: { text: "{{projectName}}" } },
      events: {
        "session-end": { enabled: true, webhook: { enabled: true, url: "https://hooks.example.test/event" } },
      },
    };

    await dispatchNotifications(
      config,
      "session-end",
      { ...payload(), event: "session-end", projectName: "p" },
      undefined,
      ["webhook"],
    );

    expect(fetchMock.mock.calls[0][0]).toBe("https://hooks.example.test/event");
    expect(sentBody(fetchMock)).toEqual({ text: "p" });
  });

  it("keeps PUT and a custom header with a body template", async () => {
    const fetchMock = stubFetch();

    await sendWebhook(
      {
        enabled: true,
        url: URL_MAIN,
        method: "PUT",
        headers: { "X-Custom": "value" },
        bodyTemplate: { text: "{{projectName}}" },
      },
      { ...payload(), projectName: "p" },
    );

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["X-Custom"]).toBe("value");
    expect(sentBody(fetchMock)).toEqual({ text: "p" });
  });
});
