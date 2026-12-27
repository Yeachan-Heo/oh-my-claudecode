import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideAdapterMessage, senderAllowed, type AdapterDecision } from "../../platforms/inbound.js";
import {
  runSimplexInbound,
  sendSimplex,
  simplexAdapter,
  simplexSettings,
  type SimplexSettings,
} from "../../platforms/simplex.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import type { InboundMessage } from "../../inbound-router.js";
import type { NotificationPayload } from "../../types.js";

type Frame = Record<string, unknown>;

interface SocketScript {
  /** Frames delivered after the socket opens; the socket closes after the last one. Omit to keep it open. */
  frames?: Frame[];
  /** Answer each command that carries a corrId, as the daemon does for /_send. */
  replies?: boolean;
  /** resp.type of those answers; newChatItems when omitted. */
  replyType?: string;
  /** Answer with the type at the top level of the frame, without the resp envelope. */
  bareReply?: boolean;
  /** Send a refusal for another corrId before the real answer. */
  strayFirst?: boolean;
  /** Refuse the connection: the socket reports an error and closes before it opens. */
  refuse?: boolean;
  /** Id of the chat item the /_send answer reports; the answer has no item when omitted. */
  replyItemId?: number;
}

/** Replace the global WebSocket with a fake; returns the sockets created, in order. */
function installFakeSocket(script: SocketScript): { url: string; sent: string[] }[] {
  const created: { url: string; sent: string[] }[] = [];
  class FakeWebSocket extends EventTarget {
    readonly sent: string[] = [];
    constructor(readonly url: string) {
      super();
      created.push(this);
      queueMicrotask(() => {
        if (script.refuse) {
          this.dispatchEvent(new Event("error"));
          this.dispatchEvent(new Event("close"));
          return;
        }
        this.dispatchEvent(new Event("open"));
        if (script.frames === undefined) return;
        setTimeout(() => {
          for (const frame of script.frames ?? []) {
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
          }
          this.dispatchEvent(new Event("close"));
        }, 0);
      });
    }
    send(data: string): void {
      this.sent.push(data);
      if (!script.replies) return;
      const { corrId } = JSON.parse(data) as { corrId: string };
      queueMicrotask(() => {
        if (script.strayFirst) {
          this.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify({ corrId: "unrelated", resp: { type: "chatCmdError" } }) }),
          );
        }
        const type = script.replyType ?? "newChatItems";
        const chatItems =
          script.replyItemId === undefined ? [] : [{ chatItem: { meta: { itemId: script.replyItemId } } }];
        const reply = script.bareReply ? { corrId, type, chatItems } : { corrId, resp: { type, chatItems } };
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) }));
      });
    }
    close(): void {
      this.dispatchEvent(new Event("close"));
    }
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);
  return created;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const pairingFile = join(mkdtempSync(join(tmpdir(), "simplex-")), "allow-simplex.json");

function gateWith(env: NodeJS.ProcessEnv) {
  return (senderId: string) => senderAllowed("simplex", senderId, env, pairingFile);
}

function decide(message: InboundMessage, allowed: (senderId: string) => boolean): AdapterDecision {
  return decideAdapterMessage(message, {
    routes: [],
    allowed: (_platform, senderId) => allowed(senderId),
    firstSeen: () => true,
    lookupReply: () => null,
    paneOfSession: () => undefined,
  });
}

function directItem(contact: Record<string, unknown>, itemId: number, text: string): Frame {
  return {
    type: "newChatItems",
    chatItems: [
      {
        chatInfo: { type: "direct", contact },
        chatItem: {
          meta: { itemId },
          chatDir: { type: "directRcv" },
          content: { type: "rcvMsgContent", msgContent: { type: "text", text } },
        },
      },
    ],
  };
}

function groupItem(itemId: number, text: string): Frame {
  return {
    type: "newChatItems",
    chatItems: [
      {
        chatInfo: { type: "group", groupInfo: { groupId: 12 } },
        chatItem: {
          meta: { itemId },
          chatDir: { type: "groupRcv", groupMember: { memberId: "m1" } },
          content: { type: "rcvMsgContent", msgContent: { type: "text", text } },
        },
      },
    ],
  };
}

async function runInbound(
  frames: Frame[],
  settings: SimplexSettings,
  env: NodeJS.ProcessEnv,
  allowed: (senderId: string) => boolean = gateWith(env),
): Promise<{ received: InboundMessage[]; sent: string[] }> {
  const controller = new AbortController();
  const received: InboundMessage[] = [];
  const sockets = installFakeSocket({ frames });
  await runSimplexInbound({
    settings,
    signal: controller.signal,
    log: () => {},
    allowed,
    sleep: async () => controller.abort(),
    onMessage: (message) => {
      received.push(message);
    },
  });
  return { received, sent: sockets[0].sent };
}

describe("SimpleX settings and registration", () => {
  it("reads the group list and the files folder from the environment", () => {
    expect(
      simplexSettings({ OMC_SIMPLEX_GROUP_ALLOWED: "12, 34", OMC_SIMPLEX_FILES_FOLDER: "/srv/simplex/files" }),
    ).toEqual({ groupAllowed: ["12", "34"], filesFolder: "/srv/simplex/files" });
    expect(simplexSettings({})).toEqual({ groupAllowed: [], filesFolder: undefined });
  });

  it("is registered as simplex and active only with OMC_SIMPLEX=1", () => {
    expect(platformAdapter("simplex")).toBe(simplexAdapter);
    expect(isAdapterActivated("simplex", { OMC_SIMPLEX: "1" })).toBe(true);
    expect(isAdapterActivated("simplex", {})).toBe(false);
  });
});

describe("SimpleX inbound", () => {
  it("delivers a numeric contactId from the list and drops one outside it", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const { received } = await runInbound(
      [directItem({ contactId: 4, localDisplayName: "alice" }, 101, "hi"), directItem({ contactId: 7 }, 102, "hi")],
      simplexSettings(env),
      env,
    );
    expect(received.map((message) => message.senderId)).toEqual(["4", "7"]);
    expect(received[0].messageId).toBe("4:101");
    expect(decide(received[0], gateWith(env))).toEqual({ action: "none" });
    expect(decide(received[1], gateWith(env))).toEqual({ action: "drop", reason: "sender-not-allowed" });
  });

  it("does not identify a sender by display name alone", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "alice" };
    const { received } = await runInbound(
      [
        directItem({ contactId: 4, localDisplayName: "alice" }, 101, "hi"),
        directItem({ localDisplayName: "alice" }, 102, "hi"),
      ],
      simplexSettings(env),
      env,
    );
    expect(received.map((message) => message.senderId)).toEqual(["4"]);
    expect(decide(received[0], gateWith(env))).toEqual({ action: "drop", reason: "sender-not-allowed" });
  });

  it("delivers a received file with its path under the files folder", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const fileComplete: Frame = {
      type: "rcvFileComplete",
      chatItem: {
        chatInfo: { type: "direct", contact: { contactId: 4 } },
        chatItem: {
          meta: { itemId: 202 },
          chatDir: { type: "directRcv" },
          content: { type: "rcvMsgContent", msgContent: { type: "image", text: "look" } },
          file: { fileId: 5, fileSource: { filePath: "photo.jpg" } },
        },
      },
    };
    const { received } = await runInbound(
      [fileComplete],
      simplexSettings({ ...env, OMC_SIMPLEX_FILES_FOLDER: "/srv/simplex/files" }),
      env,
    );
    expect(received).toHaveLength(1);
    expect(received[0].text).toBe("look /srv/simplex/files/photo.jpg");
  });

  it("does not deliver a file path that leaves the files folder", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const escaping: Frame = {
      type: "rcvFileComplete",
      chatItem: {
        chatInfo: { type: "direct", contact: { contactId: 4 } },
        chatItem: {
          meta: { itemId: 203 },
          chatDir: { type: "directRcv" },
          content: { type: "rcvMsgContent", msgContent: { type: "file", text: "" } },
          file: { fileId: 6, fileSource: { filePath: "../secret.txt" } },
        },
      },
    };
    const { received } = await runInbound(
      [escaping],
      simplexSettings({ ...env, OMC_SIMPLEX_FILES_FOLDER: "/srv/simplex/files" }),
      env,
    );
    expect(received).toHaveLength(0);
  });

  it("requests the download only for an allowed sender", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const ready = (contactId: number, fileId: number): Frame => ({
      type: "rcvFileDescrReady",
      rcvFileTransfer: { fileId },
      chatItem: {
        chatInfo: { type: "direct", contact: { contactId } },
        chatItem: { meta: { itemId: 300 + fileId }, chatDir: { type: "directRcv" }, content: {} },
      },
    });
    const { received, sent } = await runInbound([ready(4, 5), ready(7, 6)], simplexSettings(env), env);
    expect(received).toHaveLength(0);
    const commands = sent.map((frame) => (JSON.parse(frame) as { cmd: string }).cmd);
    expect(commands).toEqual(["/freceive 5"]);
  });

  it("ignores group messages without OMC_SIMPLEX_GROUP_ALLOWED and takes them with it", async () => {
    const env = {};
    const none = await runInbound([groupItem(301, "hi")], simplexSettings(env), env, () => true);
    expect(none.received).toHaveLength(0);

    const open = { OMC_SIMPLEX_GROUP_ALLOWED: "*" };
    const taken = await runInbound([groupItem(302, "hi")], simplexSettings(open), open, () => true);
    expect(taken.received.map((message) => [message.chat, message.senderId, message.messageId])).toEqual([
      ["group:12", "m1", "group:12:302"],
    ]);
  });

  it("takes a file caption from the completion event, not from the item that announced the file", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const contact = { contactId: 4 };
    const announced: Frame = {
      type: "newChatItems",
      chatItems: [
        {
          chatInfo: { type: "direct", contact },
          chatItem: {
            meta: { itemId: 202 },
            chatDir: { type: "directRcv" },
            content: { type: "rcvMsgContent", msgContent: { type: "image", text: "look" } },
            file: { fileId: 5 },
          },
        },
      ],
    };
    const completed: Frame = {
      type: "rcvFileComplete",
      chatItem: {
        chatInfo: { type: "direct", contact },
        chatItem: {
          meta: { itemId: 202 },
          chatDir: { type: "directRcv" },
          content: { type: "rcvMsgContent", msgContent: { type: "image", text: "look" } },
          file: { fileId: 5, fileSource: { filePath: "photo.jpg" } },
        },
      },
    };
    const { received } = await runInbound(
      [announced, completed],
      simplexSettings({ ...env, OMC_SIMPLEX_FILES_FOLDER: "/srv/simplex/files" }),
      env,
    );
    expect(received.map((message) => message.text)).toEqual(["look /srv/simplex/files/photo.jpg"]);
  });

  it("reads a quoted item as replyTo, in the id format the send reply returns", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const quoting: Frame = {
      type: "newChatItems",
      chatItems: [
        {
          chatInfo: { type: "direct", contact: { contactId: 4 } },
          chatItem: {
            meta: { itemId: 500 },
            chatDir: { type: "directRcv" },
            content: { type: "rcvMsgContent", msgContent: { type: "text", text: "yes" } },
            quotedItem: { itemId: 321 },
          },
        },
      ],
    };
    const { received } = await runInbound([quoting], simplexSettings(env), env);
    expect(received.map((message) => message.replyTo)).toEqual(["4:321"]);
  });

  it("logs a missing WebSocket once and does not retry", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const logs: string[] = [];
    const controller = new AbortController();
    // A retry would reach the sleep; the sleep ends the loop, so a failing run cannot spin forever.
    const sleep = vi.fn(async () => controller.abort());
    await runSimplexInbound({
      settings: simplexSettings({}),
      signal: controller.signal,
      log: (message) => {
        logs.push(message);
      },
      sleep,
      onMessage: () => {},
    });
    expect(sleep).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("--experimental-websocket");
  });

  it("does not deliver the daemon's own sent messages", async () => {
    const env = { OMC_SIMPLEX_ALLOWED_USERS: "4" };
    const own: Frame = {
      type: "newChatItems",
      chatItems: [
        {
          chatInfo: { type: "direct", contact: { contactId: 4 } },
          chatItem: {
            meta: { itemId: 400 },
            chatDir: { type: "directSnd" },
            content: { type: "sndMsgContent", msgContent: { type: "text", text: "mine" } },
          },
        },
      ],
    };
    const { received } = await runInbound([own], simplexSettings(env), env);
    expect(received).toHaveLength(0);
  });
});

describe("SimpleX send", () => {
  it("sends one /_send per numeric contactId in the allowlist and waits for each reply", async () => {
    const sockets = installFakeSocket({ replies: true });
    const payload: NotificationPayload = {
      event: "session-idle",
      sessionId: "s1",
      message: "done",
      timestamp: "2026-12-18T00:00:00.000Z",
    };
    const result = await sendSimplex(payload, { OMC_SIMPLEX_ALLOWED_USERS: "4, alice, 9" });
    expect(result).toEqual({ platform: "simplex", success: true });
    const commands = sockets[0].sent.map((frame) => (JSON.parse(frame) as { cmd: string }).cmd);
    expect(commands).toHaveLength(2);
    expect(commands[0].startsWith("/_send @4 json ")).toBe(true);
    expect(JSON.parse(commands[0].slice("/_send @4 json ".length))).toEqual([
      { msgContent: { type: "text", text: "done" } },
    ]);
    expect(commands[1].startsWith("/_send @9 json ")).toBe(true);
  });

  it("returns the sent item as messageId, in the contact:itemId form that a quoting reply carries", async () => {
    installFakeSocket({ replies: true, replyItemId: 321 });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result).toEqual({ platform: "simplex", success: true, messageId: "4:321" });
  });

  it("gives up on a daemon that never replies after 10 s, with one limit for the whole send", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sockets = installFakeSocket({});
      const pending = sendSimplex(
        { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
        { OMC_SIMPLEX_ALLOWED_USERS: "4, 9" },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(result.success).toBe(false);
      expect(sockets[0].sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails with the Node versions that have WebSocket when the global is missing", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("--experimental-websocket");
  });

  it("fails without opening a socket when the allowlist has no numeric contactId", async () => {
    const sockets = installFakeSocket({ replies: true });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "alice" },
    );
    expect(result.success).toBe(false);
    expect(sockets).toHaveLength(0);
  });

  it("reports a failure when the daemon answers the send with chatCmdError", async () => {
    installFakeSocket({ replies: true, replyType: "chatCmdError" });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result.success).toBe(false);
    expect(result.platform).toBe("simplex");
  });

  it("resolves on a singular newChatItem reply, as the inbound side accepts it", async () => {
    installFakeSocket({ replies: true, replyType: "newChatItem" });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result).toEqual({ platform: "simplex", success: true });
  });

  it("resolves on a reply whose type is at the top level of the frame, without the resp envelope", async () => {
    installFakeSocket({ replies: true, bareReply: true });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result).toEqual({ platform: "simplex", success: true });
  });

  it("ignores a refusal for another corrId and waits for the reply to its own command", async () => {
    installFakeSocket({ replies: true, strayFirst: true });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result).toEqual({ platform: "simplex", success: true });
  });

  it("reports a refusal given without the resp envelope as a failed send", async () => {
    installFakeSocket({ replies: true, bareReply: true, replyType: "chatError" });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result.success).toBe(false);
  });

  it("reports a failure when the daemon refuses the connection", async () => {
    installFakeSocket({ refuse: true });
    const result = await sendSimplex(
      { event: "session-idle", sessionId: "s1", message: "x", timestamp: "t" },
      { OMC_SIMPLEX_ALLOWED_USERS: "4" },
    );
    expect(result.success).toBe(false);
    expect(result.platform).toBe("simplex");
  });
});
