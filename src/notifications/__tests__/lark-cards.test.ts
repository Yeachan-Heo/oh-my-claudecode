import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { approvalDigest, handleCardAction, patchResultCard, readCard, sendApprovalCard, type ApprovalRef } from "../lark-cards.js";

const TOKEN = "t-test";
const APP = "cli_steward";
const CHAT = "oc_group";
const CARD = "om_card_1";
const OWNER = "ou_owner";
const NOW = Date.parse("2026-12-19T10:00:00+01:00");
const REF: ApprovalRef = { runsRoot: "/runs", runId: "run-1", activationId: "act-1" };

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function installLark(readbackOk = true): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/open-apis/im/v1/messages?")) {
        return jsonResponse({ code: 0, msg: "ok", data: { message_id: CARD } });
      }
      if (init?.method === "PATCH") return jsonResponse({ code: 0, msg: "ok", data: {} });
      if (url.endsWith(`/messages/${CARD}`)) {
        const items = readbackOk ? [{ message_id: CARD, msg_type: "interactive" }] : [];
        return jsonResponse({ code: 0, msg: "ok", data: { items } });
      }
      return jsonResponse({ code: 0, msg: "ok", data: {} });
    }),
  );
}

function click(overrides: { eventId?: string; appId?: string; operator?: string; digest?: string; chat?: string; decision?: string } = {}) {
  const digest = overrides.digest ?? approvalDigest(REF, "Approval requested");
  return {
    header: { event_id: overrides.eventId ?? "ev-1", app_id: overrides.appId ?? APP, event_type: "card.action.trigger" },
    event: {
      operator: { open_id: overrides.operator ?? OWNER },
      action: { value: { kind: "approval", decision: overrides.decision ?? "approve", digest } },
      context: { open_chat_id: overrides.chat ?? CHAT, open_message_id: CARD },
    },
  };
}

describe("Lark approval cards", () => {
  let stateDir: string;
  let decide: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), "omc-lark-cards-"));
    installLark();
    await sendApprovalCard({
      stateDir,
      domain: "lark",
      token: TOKEN,
      appId: APP,
      chatId: CHAT,
      operators: [OWNER],
      approvalRef: REF,
      title: "Approval requested",
      summary: "Deploy the parser change?",
      nowMs: NOW,
    });
    decide = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function handle(payload: unknown, nowMs = NOW) {
    return handleCardAction(payload, { stateDir, appId: APP, nowMs, decide: decide as never });
  }

  it("stores the sent card with its digest and operators", () => {
    expect(readCard(stateDir, CARD)).toEqual(
      expect.objectContaining({ messageId: CARD, appId: APP, chatId: CHAT, operators: [OWNER], digest: approvalDigest(REF, "Approval requested") }),
    );
  });

  it("decides nothing for an operator outside the list", () => {
    expect(handle(click({ operator: "ou_stranger" }))).toEqual({ status: "ignored", reason: "operator not listed" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("decides the gate once when the same event id arrives twice", () => {
    expect(handle(click({ eventId: "ev-7" }))).toEqual({ status: "decided", decision: "approved", messageId: CARD });
    expect(handle(click({ eventId: "ev-7" })).status).toBe("ignored");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(REF, "approved");
  });

  it("decides the gate once when the same decision comes with another event id", () => {
    expect(handle(click({ eventId: "ev-1", decision: "approve" }))).toEqual({ status: "decided", decision: "approved", messageId: CARD });
    expect(handle(click({ eventId: "ev-2", decision: "approve" }))).toEqual({ status: "ignored", reason: "already decided" });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("keeps the card open when decide throws, so a click with another event id decides it", () => {
    decide.mockImplementationOnce(() => {
      throw new Error("the run directory is gone");
    });
    expect(() => handle(click({ eventId: "ev-1" }))).toThrow("the run directory is gone");
    expect(handle(click({ eventId: "ev-2" }))).toEqual({ status: "decided", decision: "approved", messageId: CARD });
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("decides the gate once when a second click with another event id arrives", () => {
    expect(handle(click({ eventId: "ev-1", decision: "approve" }))).toEqual({ status: "decided", decision: "approved", messageId: CARD });
    expect(handle(click({ eventId: "ev-2", decision: "deny" }))).toEqual({ status: "ignored", reason: "already decided" });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(REF, "approved");
  });

  it("refuses a click of another app, another chat, a changed digest, an expired card or an unknown button", () => {
    expect(handle(click({ appId: "cli_other" }))).toEqual({ status: "ignored", reason: "another app" });
    expect(handle(click({ chat: "oc_other" }))).toEqual({ status: "ignored", reason: "another chat" });
    expect(handle(click({ digest: "tampered" }))).toEqual({ status: "ignored", reason: "digest changed" });
    expect(handle(click({ eventId: "ev-e" }), NOW + 25 * 60 * 60 * 1000)).toEqual({ status: "ignored", reason: "card expired" });
    expect(handle(click({ eventId: "ev-u", decision: "later" }))).toEqual({ status: "ignored", reason: "unknown button" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("reads the result card back before it counts as shown", async () => {
    expect(await patchResultCard({ domain: "lark", token: TOKEN, messageId: CARD, decision: "approved" })).toBe(true);

    installLark(false);
    expect(await patchResultCard({ domain: "lark", token: TOKEN, messageId: CARD, decision: "denied" })).toBe(false);
  });
});
