import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { syncKanban, type KanbanTask } from "../lark-kanban.js";

const TOKEN = "t-test";
const APP_TOKEN = "bascnApp1";
const TABLE = "tblKanban1";
const TEAM = "/work/team-a";

interface Write {
  method: string;
  url: string;
  fields: Record<string, string>;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Base API: every create returns a new record id. */
function installBase(): Write[] {
  const writes: Write[] = [];
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" || method === "PUT") {
        writes.push({ method, url, fields: (JSON.parse(String(init?.body)) as { fields: Record<string, string> }).fields });
      }
      if (method === "POST") {
        next++;
        return jsonResponse({ code: 0, msg: "ok", data: { record: { record_id: `rec-${next}` } } });
      }
      return jsonResponse({ code: 0, msg: "ok", data: {} });
    }),
  );
  return writes;
}

const CREATED = "2026-12-20T09:00:00.000Z";
const TASKS: KanbanTask[] = [
  { id: "1", subject: "Write parser", status: "pending", owner: "worker-1", createdAt: CREATED },
  { id: "2", subject: "Review parser", status: "in_progress", createdAt: CREATED },
  { id: "3", subject: "Ship parser", status: "completed", owner: "worker-2", createdAt: CREATED },
];

describe("Lark Base kanban sync", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(homedir(), "omc-lark-kanban-"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function sync(tasks: KanbanTask[], teamKey = TEAM) {
    return syncKanban({ stateDir, domain: "lark", token: TOKEN, appToken: APP_TOKEN, tableId: TABLE, teamKey, tasks });
  }

  it("writes three tasks as three rows and writes nothing when nothing changed", async () => {
    const writes = installBase();

    expect(await sync(TASKS)).toEqual({ created: 3, updated: 0, unchanged: 0, failed: 0, errors: [] });
    expect(writes.filter((write) => write.method === "POST")).toHaveLength(3);
    expect(writes[0].fields).toEqual({ title: "Write parser", status: "pending", owner: "worker-1" });

    writes.length = 0;
    expect(await sync(TASKS)).toEqual({ created: 0, updated: 0, unchanged: 3, failed: 0, errors: [] });
    expect(writes).toHaveLength(0);
  });

  it("updates only the record of a changed task", async () => {
    const writes = installBase();
    await sync(TASKS);
    writes.length = 0;

    const changed = [TASKS[0], { ...TASKS[1], status: "completed" }, TASKS[2]];
    expect(await sync(changed)).toEqual({ created: 0, updated: 1, unchanged: 2, failed: 0, errors: [] });
    expect(writes).toEqual([
      {
        method: "PUT",
        url: expect.stringMatching(/\/records\/rec-2$/),
        fields: { title: "Review parser", status: "completed", owner: "" },
      },
    ]);
  });

  it("keeps the rows of two teams apart when both write to one table with the same task ids", async () => {
    const writes = installBase();
    const teamA: KanbanTask[] = [{ id: "1", subject: "Team A task", status: "pending", createdAt: CREATED }];
    const teamB: KanbanTask[] = [{ id: "1", subject: "Team B task", status: "in_progress", createdAt: CREATED }];

    expect(await sync(teamA, "/work/team-a")).toEqual({ created: 1, updated: 0, unchanged: 0, failed: 0, errors: [] });
    expect(await sync(teamB, "/work/team-b")).toEqual({ created: 1, updated: 0, unchanged: 0, failed: 0, errors: [] });
    expect(writes.filter((write) => write.method === "PUT")).toHaveLength(0);

    writes.length = 0;
    expect(await sync(teamA, "/work/team-a")).toEqual({ created: 0, updated: 0, unchanged: 1, failed: 0, errors: [] });
    expect(writes).toHaveLength(0);
  });

  it("writes a team created again under the same name as new rows and leaves the replaced team's rows alone", async () => {
    const writes = installBase();
    const replaced: KanbanTask[] = [{ id: "1", subject: "Old task", status: "completed", createdAt: "2026-12-01T09:00:00.000Z" }];
    const recreated: KanbanTask[] = [{ id: "1", subject: "New task", status: "pending", createdAt: "2026-12-20T09:00:00.000Z" }];

    expect(await sync(replaced)).toEqual({ created: 1, updated: 0, unchanged: 0, failed: 0, errors: [] });
    writes.length = 0;
    expect(await sync(recreated)).toEqual({ created: 1, updated: 0, unchanged: 0, failed: 0, errors: [] });
    expect(writes.filter((write) => write.method === "PUT")).toHaveLength(0);

    writes.length = 0;
    expect(await sync(replaced)).toEqual({ created: 0, updated: 0, unchanged: 1, failed: 0, errors: [] });
    expect(writes).toHaveLength(0);

    expect(await sync([{ ...recreated[0], status: "completed" }])).toEqual({ created: 0, updated: 1, unchanged: 0, failed: 0, errors: [] });
    expect(writes.map((write) => write.url.split("/").pop())).toEqual(["rec-2"]);
  });

  it("sends only the public fields: no description and no result", async () => {
    const writes = installBase();
    const withPrivateText = { id: "9", subject: "Public", status: "pending", createdAt: CREATED, description: "private notes", result: "private result" } as KanbanTask;
    await sync([withPrivateText]);

    expect(Object.keys(writes[0].fields).sort()).toEqual(["owner", "status", "title"]);
    expect(JSON.stringify(writes)).not.toContain("private");
  });

  it("goes on with the other tasks when one record update fails, and says why", async () => {
    const writes: Write[] = [];
    let next = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "PUT") {
          writes.push({ method, url, fields: (JSON.parse(String(init?.body)) as { fields: Record<string, string> }).fields });
          if (url.endsWith("/records/rec-1")) return jsonResponse({ code: 1254045, msg: "record not found", data: {} });
          return jsonResponse({ code: 0, msg: "ok", data: {} });
        }
        if (method === "POST") {
          next++;
          return jsonResponse({ code: 0, msg: "ok", data: { record: { record_id: `rec-${next}` } } });
        }
        return jsonResponse({ code: 0, msg: "ok", data: {} });
      }),
    );
    await sync(TASKS);
    writes.length = 0;

    const changed = [{ ...TASKS[0], status: "completed" }, { ...TASKS[1], status: "completed" }, TASKS[2]];
    expect(await sync(changed)).toEqual({
      created: 0,
      updated: 1,
      unchanged: 1,
      failed: 1,
      errors: [expect.stringContaining("record not found")],
    });
    expect(writes.map((write) => write.url.split("/").pop())).toEqual(["rec-1", "rec-2"]);
  });
});
