import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { larkDocsReplyCommand, larkDocsSyncCommand, larkInboxAckCommand, larkInboxCatchUpCommand, larkInboxListCommand, larkInboxReplyCommand, larkKanbanSyncCommand } from "../lark.js";
import { teamStateRoot } from "../../../team/state-paths.js";

const paths = vi.hoisted(() => ({ stateRoot: "" }));
vi.mock("../../../utils/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/paths.js")>()),
  getGlobalOmcStateRoot: () => paths.stateRoot,
}));

const SAVED_ENV = { ...process.env };

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Lark: the token endpoint answers a tenant token; every other call is answered by `answer`. */
function stubLark(answer: (url: string) => unknown = () => ({ code: 0, msg: "ok", data: {} })): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/auth/v3/tenant_access_token")) return json({ code: 0, msg: "ok", tenant_access_token: "t-1", expire: 7200 });
      return json(answer(url));
    }),
  );
}

function clearLarkEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("OMC_FEISHU") || key === "OMC_LARK_CLI") delete process.env[key];
  }
}

function providerOn(): void {
  process.env.OMC_FEISHU_PROVIDER = "1";
  process.env.OMC_FEISHU_APP_ID = "cli_assistant";
  process.env.OMC_FEISHU_APP_SECRET = "secret-a";
}

describe("omc lark switch and commands", () => {
  let project: string;

  beforeEach(() => {
    clearLarkEnv();
    paths.stateRoot = mkdtempSync(join(homedir(), "omc-lark-cli-state-"));
    project = mkdtempSync(join(homedir(), "omc-lark-cli-project-"));
    // A real team state: one task file of team "alpha" under the project directory
    const teamRoot = teamStateRoot(project, "alpha");
    mkdirSync(join(teamRoot, "tasks"), { recursive: true });
    writeFileSync(
      join(teamRoot, "tasks", "task-1.json"),
      JSON.stringify({ id: "1", subject: "Write parser", status: "pending", owner: "worker-1", description: "private notes", result: "private result" }),
    );
    vi.spyOn(process, "cwd").mockReturnValue(project);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearLarkEnv();
    Object.assign(process.env, SAVED_ENV);
    rmSync(paths.stateRoot, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });

  it("refuses every command and calls no Lark API while OMC_FEISHU_PROVIDER is unset", async () => {
    process.env.OMC_FEISHU_APP_ID = "cli_assistant";
    process.env.OMC_FEISHU_APP_SECRET = "secret-a";
    process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS = "ou_owner";
    stubLark();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const codes = [
      await larkInboxListCommand("project"),
      await larkInboxReplyCommand({ route: "project", message: "om_1", text: "ok" }),
      await larkInboxAckCommand({ route: "project", message: "om_1" }),
      await larkInboxCatchUpCommand({ chat: "oc_group", start: "2026-08-01T00:00:00Z", execute: true }),
      await larkDocsSyncCommand({ route: "docs", fileToken: "doccn1" }),
      await larkDocsReplyCommand({ route: "docs", message: "doc-rp-1", text: "ok" }),
      await larkKanbanSyncCommand({ team: "alpha", appToken: "bas", tableId: "tbl" }),
    ];

    expect(codes).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(stderr.mock.calls.filter(([text]) => String(text).includes("the Lark provider is off"))).toHaveLength(7);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("projects the team's task file into the Base table with the public fields only", async () => {
    providerOn();
    stubLark((url) => (url.includes("/bitable/") ? { code: 0, msg: "ok", data: { record: { record_id: "rec-1" } } } : {}));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    expect(await larkKanbanSyncCommand({ team: "alpha", appToken: "bas", tableId: "tbl" })).toBe(0);

    const records = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes("/bitable/"))
      .map(([, init]) => (JSON.parse(String(init?.body)) as { fields: Record<string, string> }).fields);
    expect(records).toEqual([{ title: "Write parser", status: "pending", owner: "worker-1" }]);
    expect(JSON.stringify(records)).not.toContain("private");
    expect(stdout.mock.calls.map(([text]) => String(text)).join("")).toContain('"created":1');
  });

  it("fails with no Base call when the team has no state", async () => {
    providerOn();
    stubLark();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(await larkKanbanSyncCommand({ team: "missing", appToken: "bas", tableId: "tbl" })).toBe(1);
    expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("team missing has no state");
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/bitable/"))).toBe(false);
  });

  it("exits with 1 and the first error on stderr when Base refuses the record", async () => {
    providerOn();
    stubLark((url) => (url.includes("/bitable/") ? { code: 1254001, msg: "no permission to the Base", data: {} } : {}));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    expect(await larkKanbanSyncCommand({ team: "alpha", appToken: "bas", tableId: "tbl" })).toBe(1);
    expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("no permission to the Base");
  });

  it("refuses a catch-up with no authorized open_id, and writes the route as <appId>-<chat>", async () => {
    providerOn();
    stubLark();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(await larkInboxCatchUpCommand({ chat: "oc_group", start: "2026-08-01T00:00:00Z" })).toBe(1);
    expect(stderr.mock.calls.map(([text]) => String(text)).join("")).toContain("OMC_FEISHU_AUTHORIZED_OPEN_IDS is empty");
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/im/v1/messages?"))).toBe(false);
    stderr.mockRestore();

    process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS = "ou_owner";
    stubLark((url) => (url.includes("/im/v1/messages?") ? { code: 0, msg: "ok", data: { has_more: false, items: [] } } : {}));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    expect(await larkInboxCatchUpCommand({ chat: "oc_group", start: "2026-08-01T00:00:00Z" })).toBe(0);
    expect(JSON.parse(stdout.mock.calls.map(([text]) => String(text)).join("")).route).toBe("cli_assistant-oc_group");
  });

  it("refuses a steward that shares the assistant appId even with the switch on", async () => {
    providerOn();
    process.env.OMC_FEISHU_STEWARD_APP_ID = "cli_assistant";
    process.env.OMC_FEISHU_STEWARD_APP_SECRET = "secret-s";
    stubLark();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(await larkInboxListCommand("project")).toBe(1);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
