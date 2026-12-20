import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { larkDocsReplyCommand, larkDocsSyncCommand, larkInboxAckCommand, larkInboxCatchUpCommand, larkInboxListCommand, larkInboxReplyCommand, larkKanbanSyncCommand } from "../lark.js";
import { syncKanban } from "../../../notifications/lark-kanban.js";
import { listTasks } from "../../../team/state/tasks.js";

vi.mock("../../../team/state/tasks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../team/state/tasks.js")>()),
  listTasks: vi.fn(),
}));
vi.mock("../../../notifications/lark-kanban.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../notifications/lark-kanban.js")>()),
  syncKanban: vi.fn(async () => ({ created: 1, updated: 0, unchanged: 0, failed: 0 })),
}));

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
    process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS = "ou_owner";
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const codes = [
      await larkInboxListCommand("project"),
      await larkInboxReplyCommand({ route: "project", message: "om_1", text: "ok" }),
      await larkInboxAckCommand({ route: "project", message: "om_1" }),
      await larkInboxCatchUpCommand({ route: "project", chat: "oc_group", start: "2026-08-01T00:00:00Z", execute: true }),
      await larkDocsSyncCommand({ route: "docs", fileToken: "doccn1" }),
      await larkDocsReplyCommand({ fileToken: "doccn1", comment: "c1", text: "ok" }),
      await larkKanbanSyncCommand({ team: "t", appToken: "bas", tableId: "tbl" }),
    ];

    expect(codes).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(stderr.mock.calls.filter(([text]) => String(text).includes("the Lark provider is off"))).toHaveLength(7);
    expect(fetch).not.toHaveBeenCalled();
    expect(syncKanban).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it("sends each task to the Base table with its subject, status and owner only", async () => {
    process.env.OMC_FEISHU_PROVIDER = "1";
    process.env.OMC_FEISHU_APP_ID = "cli_assistant";
    process.env.OMC_FEISHU_APP_SECRET = "secret-a";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 }), { status: 200, headers: { "Content-Type": "application/json" } })));
    vi.mocked(listTasks).mockResolvedValueOnce([
      { id: "t1", subject: "Write parser", status: "pending", owner: "worker-1", description: "private notes", result: "private result" },
    ] as never);

    expect(await larkKanbanSyncCommand({ team: "t", appToken: "bas", tableId: "tbl" })).toBe(0);

    const sent = vi.mocked(syncKanban).mock.calls[0][0].tasks;
    expect(sent).toEqual([{ id: "t1", subject: "Write parser", status: "pending", owner: "worker-1" }]);
    expect(JSON.stringify(sent)).not.toContain("private");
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
