import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { syncKanban, type KanbanTask } from "../lark-kanban.js";

const TOKEN = "t-test";
const APP_TOKEN = "bascnApp1";
const TABLE = "tblKanban2";
const TEAM = "/work/team-shared";
const CREATED = "2026-12-20T09:00:00.000Z";
const TASKS: KanbanTask[] = [
  { id: "1", subject: "Write parser", status: "pending", owner: "worker-1", createdAt: CREATED },
  { id: "2", subject: "Review parser", status: "in_progress", createdAt: CREATED },
  { id: "3", subject: "Ship parser", status: "completed", owner: "worker-2", createdAt: CREATED },
];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** Fake Base API that yields between calls, so two syncs running at once interleave; every create is counted. */
function installSlowBase(): { posts: string[] } {
  const posts: string[] = [];
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string | URL, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (init?.method === "POST") {
        next++;
        posts.push(`rec-${next}`);
        return jsonResponse({ code: 0, msg: "ok", data: { record: { record_id: `rec-${next}` } } });
      }
      return jsonResponse({ code: 0, msg: "ok", data: {} });
    }),
  );
  return { posts };
}

describe("Lark Base kanban sync in parallel", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "omc-lark-kanban-parallel-"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function sync(tasks: KanbanTask[]) {
    return syncKanban({ stateDir, domain: "lark", token: TOKEN, appToken: APP_TOKEN, tableId: TABLE, teamKey: TEAM, tasks });
  }

  it("creates each record once when two syncs of one shared table run at the same time", async () => {
    const { posts } = installSlowBase();

    const [first, second] = await Promise.all([sync(TASKS), sync(TASKS)]);

    expect(posts).toHaveLength(3);
    expect(first.created + second.created).toBe(3);
    expect(first.unchanged + second.unchanged).toBe(3);
    expect(first.failed + second.failed).toBe(0);

    expect(await sync(TASKS)).toEqual({ created: 0, updated: 0, unchanged: 3, failed: 0, errors: [] });
    expect(posts).toHaveLength(3);
  });

  it.skipIf(process.platform === "win32")("creates the lark and lark/kanban state directories with mode 0700 on the first sync", async () => {
    installSlowBase();

    await sync(TASKS);

    expect(statSync(join(stateDir, "lark")).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "lark", "kanban")).mode & 0o777).toBe(0o700);
  });
});
