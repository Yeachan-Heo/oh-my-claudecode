/**
 * omc lark: the owner's Lark provider (OMC_FEISHU_PROVIDER=1). The inbox commands read and answer events the daemon
 * captured; the credentials are the assistant app of OMC_FEISHU_APP_ID and OMC_FEISHU_APP_SECRET.
 */

import { existsSync } from "fs";
import { getGlobalOmcStateRoot } from "../../utils/paths.js";
import { getTenantToken, type FeishuDomain } from "../../notifications/feishu.js";
import { replyDocItem, syncDocComments } from "../../notifications/lark-doc-comments.js";
import { syncKanban } from "../../notifications/lark-kanban.js";
import { teamStateRoot } from "../../team/state-paths.js";
import { listTasks } from "../../team/state/tasks.js";
import { normalizeTaskRecord } from "../../team/team-ops.js";
import type { TeamTask } from "../../team/types.js";
import { ackItem, catchUpInbox, larkRouteName, listItems, replyItem } from "../../notifications/lark-inbox.js";
import { larkProviderEnabled, resolveLarkProfiles } from "../../notifications/lark-profiles.js";

export class LarkCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LarkCliError";
  }
}

interface LarkRuntime {
  stateDir: string;
  appId: string;
  appSecret: string;
  domain: FeishuDomain;
}

function larkRuntime(): LarkRuntime {
  if (!larkProviderEnabled(process.env)) throw new LarkCliError("the Lark provider is off; set OMC_FEISHU_PROVIDER=1");
  const appId = process.env.OMC_FEISHU_APP_ID;
  const appSecret = process.env.OMC_FEISHU_APP_SECRET;
  const assistant = appId && appSecret ? { appId, appSecret } : undefined;
  const app = resolveLarkProfiles(process.env, assistant).assistant;
  if (!app) throw new LarkCliError("OMC_FEISHU_APP_ID and OMC_FEISHU_APP_SECRET are required");
  return {
    // The daemon writes the inbox under the global state root too, whatever the directory it was started in
    stateDir: getGlobalOmcStateRoot(),
    appId: app.appId,
    appSecret: app.appSecret,
    domain: process.env.OMC_FEISHU_DOMAIN?.trim() === "lark" ? "lark" : "feishu",
  };
}

async function tokenOf(runtime: LarkRuntime): Promise<string> {
  return getTenantToken({
    fetch,
    appId: runtime.appId,
    appSecret: runtime.appSecret,
    domain: runtime.domain,
    now: Date.now(),
  });
}

function fail(error: unknown): number {
  process.stderr.write(`omc lark: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

/** omc lark inbox list --route <name>: the items of one route, oldest first, as JSON. */
export async function larkInboxListCommand(route: string): Promise<number> {
  try {
    const runtime = larkRuntime();
    process.stdout.write(`${JSON.stringify(listItems(runtime.stateDir, route), null, 2)}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/** omc lark inbox reply --route <name> --message <id> --text <text>: reply to a captured or processing item and verify it. */
export async function larkInboxReplyCommand(options: { route: string; message: string; text: string }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const item = await replyItem({
      stateDir: runtime.stateDir,
      route: options.route,
      messageId: options.message,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      text: options.text,
    });
    process.stdout.write(`${item.messageId} ${item.state}\n`);
    return item.state === "acked" ? 0 : 1;
  } catch (error) {
    return fail(error);
  }
}

/** omc lark inbox ack --route <name> --message <id>: acknowledge a replied item once its reply reads back. */
export async function larkInboxAckCommand(options: { route: string; message: string }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const item = await ackItem({
      stateDir: runtime.stateDir,
      route: options.route,
      messageId: options.message,
      domain: runtime.domain,
      token: await tokenOf(runtime),
    });
    process.stdout.write(`${item.messageId} ${item.state}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/**
 * The open_ids allowed to write into the owner inbox: OMC_FEISHU_AUTHORIZED_OPEN_IDS, comma separated. An empty list is
 * an error, because every message would be skipped.
 */
function authorizedOpenIds(): string[] {
  const ids = (process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  if (ids.length === 0) throw new LarkCliError("OMC_FEISHU_AUTHORIZED_OPEN_IDS is empty; nothing is read");
  return ids;
}

/**
 * omc lark inbox catch-up --chat <id> --start <time> [--execute]: one page of the chat into the inbox of the route
 * <appId>-<chat>, the route the daemon writes for that chat. Pages are read on until one holds an authorized message.
 */
export async function larkInboxCatchUpCommand(options: { chat: string; start: string; execute?: boolean }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const startMs = Date.parse(options.start);
    if (!Number.isFinite(startMs)) throw new LarkCliError("--start needs a time, for example 2026-08-01T00:00:00Z");
    const result = await catchUpInbox({
      stateDir: runtime.stateDir,
      route: larkRouteName(runtime.appId, options.chat),
      chatId: options.chat,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      startTimeSec: Math.floor(startMs / 1000),
      authorizedOpenIds: authorizedOpenIds(),
      execute: options.execute === true,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/** omc lark docs sync --route <name> --file-token <token>: the new replies of one document by authorized open_ids. */
export async function larkDocsSyncCommand(options: { route: string; fileToken: string; fileType?: string }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const captured = await syncDocComments({
      stateDir: runtime.stateDir,
      route: options.route,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      fileToken: options.fileToken,
      fileType: options.fileType ?? "docx",
      authorizedOpenIds: authorizedOpenIds(),
    });
    process.stdout.write(`${captured} new comment reply(ies) in ${options.route}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/**
 * omc lark docs reply --route <name> --message <id> --text <text>: reply to the comment of a doc_comment item. The item
 * is acked once the reply reads back; its comment id is the one `inbox list` shows.
 */
export async function larkDocsReplyCommand(options: { route: string; message: string; fileType?: string; text: string }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const item = await replyDocItem({
      stateDir: runtime.stateDir,
      route: options.route,
      messageId: options.message,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      fileType: options.fileType ?? "docx",
      text: options.text,
    });
    process.stdout.write(`${item.messageId} ${item.state}\n`);
    return item.state === "acked" ? 0 : 1;
  } catch (error) {
    return fail(error);
  }
}

function isTeamTask(value: unknown): value is TeamTask {
  const task = value as Partial<TeamTask> | null;
  return typeof task === "object" && task !== null && typeof task.id === "string" && typeof task.subject === "string" && typeof task.status === "string";
}

/**
 * omc lark kanban sync --team <name> --app-token <token> --table-id <id>: the team tasks into a Base table. A missing team
 * is an error; so is any record that was not written, and then the first message is on stderr with exit code 1.
 */
export async function larkKanbanSyncCommand(options: { team: string; appToken: string; tableId: string }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const cwd = process.cwd();
    const teamRoot = teamStateRoot(cwd, options.team);
    if (!existsSync(teamRoot)) throw new LarkCliError(`team ${options.team} has no state under ${teamRoot}`);
    const tasks = await listTasks(options.team, cwd, {
      teamDir: (name, dir) => teamStateRoot(dir, name),
      isTeamTask,
      normalizeTask: (task) => normalizeTaskRecord(task),
    });
    const result = await syncKanban({
      stateDir: runtime.stateDir,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      appToken: options.appToken,
      tableId: options.tableId,
      teamKey: teamRoot,
      tasks: tasks.map((task) => ({ id: task.id, subject: task.subject, status: task.status, owner: task.owner, createdAt: task.created_at })),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.failed > 0) {
      throw new LarkCliError(`${result.failed} record(s) not written; first error: ${result.errors[0] ?? "unknown"}`);
    }
    return 0;
  } catch (error) {
    return fail(error);
  }
}
