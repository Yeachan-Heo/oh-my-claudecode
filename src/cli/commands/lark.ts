/**
 * omc lark: the owner's Lark provider (OMC_FEISHU_PROVIDER=1). The inbox commands read and answer events the daemon
 * captured; the credentials are the assistant app of OMC_FEISHU_APP_ID and OMC_FEISHU_APP_SECRET.
 */

import { getOmcRoot } from "../../lib/worktree-paths.js";
import { getTenantToken, type FeishuDomain } from "../../notifications/feishu.js";
import { ackItem, catchUpInbox, listItems, replyItem } from "../../notifications/lark-inbox.js";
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
    stateDir: getOmcRoot(),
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

/** omc lark inbox reply --route <name> --message <id> --text <text>: reply to a processing item and verify it. */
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

/** omc lark inbox catch-up --route <name> --chat <id> --start <time> [--execute]: one ascending page of the chat. */
export async function larkInboxCatchUpCommand(options: { route: string; chat: string; start: string; execute?: boolean }): Promise<number> {
  try {
    const runtime = larkRuntime();
    const startMs = Date.parse(options.start);
    if (!Number.isFinite(startMs)) throw new LarkCliError("--start needs a time, for example 2026-08-01T00:00:00Z");
    const result = await catchUpInbox({
      stateDir: runtime.stateDir,
      route: options.route,
      chatId: options.chat,
      domain: runtime.domain,
      token: await tokenOf(runtime),
      startTimeSec: Math.floor(startMs / 1000),
      execute: options.execute === true,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}
