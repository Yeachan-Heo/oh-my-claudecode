import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { larkDocsSyncCommand, larkInboxListCommand, larkKanbanSyncCommand } from "../lark.js";

const SAVED_ENV = { ...process.env };

describe("omc lark switch", () => {
  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("OMC_FEISHU") || key === "OMC_LARK_CLI") delete process.env[key];
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("OMC_FEISHU") || key === "OMC_LARK_CLI") delete process.env[key];
    }
    Object.assign(process.env, SAVED_ENV);
  });

  it("refuses every command and calls no Lark API while OMC_FEISHU_PROVIDER is unset", async () => {
    process.env.OMC_FEISHU_APP_ID = "cli_assistant";
    process.env.OMC_FEISHU_APP_SECRET = "secret-a";

    expect(await larkInboxListCommand("project")).toBe(1);
    expect(await larkDocsSyncCommand({ route: "docs", fileToken: "doccn1" })).toBe(1);
    expect(await larkKanbanSyncCommand({ team: "t", appToken: "bas", tableId: "tbl" })).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a steward that shares the assistant appId even with the switch on", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_APP_ID = "cli_same";
    process.env.OMC_FEISHU_APP_SECRET = "secret-a";
    process.env.OMC_FEISHU_STEWARD_APP_ID = "cli_same";
    process.env.OMC_FEISHU_STEWARD_APP_SECRET = "secret-s";

    expect(await larkInboxListCommand("project")).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
  });
});
