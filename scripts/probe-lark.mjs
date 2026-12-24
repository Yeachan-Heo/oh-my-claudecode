/* global process, console, fetch, URL, URLSearchParams */
/*
 * Owner probe for the Lark provider. Run it by hand with the owner's own app and chat; it is never run in CI.
 *
 *   OMC_FEISHU_APP_ID, OMC_FEISHU_APP_SECRET, OMC_FEISHU_CHAT_ID   required
 *   OMC_FEISHU_DOMAIN=lark                                          optional (default feishu)
 *   OMC_LARK_CLI                                                    optional: prints the help of the consume command
 *
 * It makes two live calls: a tenant token and one page of chat history. The token and the secret are never printed.
 * It also prints the help of `lark-cli event consume`, so the owner can check the flags the consumer uses.
 */

import { spawnSync } from "node:child_process";
import { hardenWindowsExeSearch } from "./lib/windows-search.mjs";

const base = process.env.OMC_FEISHU_DOMAIN?.trim() === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
const appId = process.env.OMC_FEISHU_APP_ID?.trim() ?? "";
const appSecret = process.env.OMC_FEISHU_APP_SECRET?.trim() ?? "";
const chatId = process.env.OMC_FEISHU_CHAT_ID?.trim() ?? "";

if (appId === "" || appSecret === "" || chatId === "") {
  console.error("set OMC_FEISHU_APP_ID, OMC_FEISHU_APP_SECRET and OMC_FEISHU_CHAT_ID");
  process.exit(2);
}

const tokenResponse = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
});
const tokenBody = await tokenResponse.json();
if (tokenBody.code !== 0 || typeof tokenBody.tenant_access_token !== "string") {
  console.error(`token: failed with code ${tokenBody.code}`);
  process.exit(1);
}

const startSec = Math.floor(Date.now() / 1000) - 3600;
const params = new URLSearchParams({
  container_id_type: "chat",
  container_id: chatId,
  start_time: String(startSec),
  sort_type: "ByCreateTimeAsc",
  page_size: "5",
});
const historyResponse = await fetch(new URL(`/open-apis/im/v1/messages?${params}`, base), {
  headers: { Authorization: `Bearer ${tokenBody.tenant_access_token}` },
});
const history = await historyResponse.json();
console.log(`token: ok; chat history of the last hour: code ${history.code}, items ${history.data?.items?.length ?? 0}`);

const cli = process.env.OMC_LARK_CLI?.trim() || "lark-cli";
hardenWindowsExeSearch();
const help = spawnSync(cli, ["event", "consume", "--help"], { encoding: "utf8" });
if (help.error) {
  console.log(`lark-cli: not runnable (${help.error.code ?? "error"}); set OMC_LARK_CLI to its path`);
} else {
  console.log(`lark-cli event consume --help: exit ${help.status}`);
  console.log(help.stdout.split("\n").slice(0, 25).join("\n"));
}
