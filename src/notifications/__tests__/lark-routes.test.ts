import { describe, it, expect } from "vitest";
import { ChatActivation, parseReplyRoutes, resolveRoute, type Consideration, type InboundMessage } from "../inbound-router.js";

const FEISHU_ROUTE = {
  platform: "feishu",
  appId: "cli_assistant",
  chat: "oc_group",
  target: { pane: "%5" },
  allowFrom: ["ou_owner"],
};

const CHAT = "feishu:oc_group";

function lark(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    platform: "feishu",
    appId: "cli_assistant",
    chat: "oc_group",
    senderId: "ou_owner",
    sender: "owner",
    messageId: "m-0",
    text: "hello",
    ...overrides,
  };
}

/** The texts that a consideration injects. */
const texts = (considered: Consideration): string[] => considered.injections.map((injection) => injection.text);

describe("Lark chat routes", () => {
  it("refuses a Lark route that names a thread, because the Lark reply path has no thread id", () => {
    expect(() => parseReplyRoutes([{ ...FEISHU_ROUTE, thread: "t-1" }])).toThrow(/cannot name a thread/);
  });

  it("needs the app id of a Lark route", () => {
    expect(() => parseReplyRoutes([{ ...FEISHU_ROUTE, appId: undefined }])).toThrow();
  });

  it("refuses two routes for one app and chat", () => {
    expect(() => parseReplyRoutes([FEISHU_ROUTE, { ...FEISHU_ROUTE, target: { pane: "%6" } }])).toThrow(
      /one Lark app and chat/,
    );
  });

  it("keeps 8 waiting messages and 4000 characters by default for a Lark group", () => {
    const [route] = parseReplyRoutes([FEISHU_ROUTE]);
    expect(route.historyLimit).toBe(8);
    expect(route.maxInjectChars).toBe(4000);
    expect(route.activation).toBe("mention");
  });

  it("takes only the messages of the route's app", () => {
    const [route] = parseReplyRoutes([FEISHU_ROUTE]);
    expect(resolveRoute(lark({ appId: "cli_other" }), [route], () => undefined)).toBeNull();
    expect(resolveRoute(lark({}), [route], () => undefined)?.paneId).toBe("%5");
  });

  it("does not start a turn for a reply to a human message", () => {
    const [route] = parseReplyRoutes([FEISHU_ROUTE]);
    const match = { route, key: CHAT, paneId: "%5" };
    const reply = lark({ text: "thanks", replyToBot: false, mentionsBot: false });
    expect(texts(new ChatActivation().consider(match, [reply]))).toEqual([]);
  });

  it("injects at most 8 context messages and 4000 characters after 12 long messages and a mention", () => {
    const [route] = parseReplyRoutes([FEISHU_ROUTE]);
    const match = { route, key: CHAT, paneId: "%5" };
    const activation = new ChatActivation();
    const long = "x".repeat(600);
    for (let i = 0; i < 12; i++) {
      expect(texts(activation.consider(match, [lark({ sender: `m${i}`, messageId: `m-${i}`, text: long })]))).toEqual([]);
    }
    const [injected] = texts(activation.consider(match, [
      lark({ sender: "m12", messageId: "m-12", text: "@bot status", mentionsBot: true }),
    ]));

    expect(injected.length).toBeLessThanOrEqual(4000);
    expect(injected).toContain("m12: @bot status");
    expect(injected).toContain("m11: ");
    expect(injected).not.toContain("m4: ");
  });
});
