/** Adapters that ship with OMC. The registry starts with these; tests register more with registerPlatform. */

import type { PlatformAdapter } from "./registry.js";
import { buzzAdapter } from "./buzz.js";
import { clickclackAdapter } from "./clickclack.js";
import { dingtalkAdapter } from "./dingtalk.js";
import { googleChatAdapter } from "./google-chat.js";
import { ircAdapter } from "./irc.js";
import { nextcloudTalkAdapter } from "./nextcloud-talk.js";
import { lineAdapter } from "./line.js";
import { matrixAdapter } from "./matrix.js";
import { mattermostAdapter } from "./mattermost.js";
import { nostrAdapter } from "./nostr.js";
import { qqBotAdapter } from "./qqbot.js";
import { ntfyAdapter } from "./ntfy.js";
import { raftAdapter } from "./raft.js";
import { sendConfiguredRelay, startConfiguredRelay } from "./relay.js";
import { signalAdapter } from "./signal.js";
import { simplexAdapter } from "./simplex.js";
import { smsAdapter } from "./sms.js";
import { twitchAdapter } from "./twitch.js";
import { synologyChatAdapter } from "./synology-chat.js";
import { teamsAdapter } from "./teams.js";
import { wecomAdapter } from "./wecom.js";
import { weixinAdapter } from "./weixin.js";
import { whatsAppAdapter } from "./whatsapp.js";
import { whatsAppCloudAdapter } from "./whatsapp-cloud.js";
import { zaloPersonalAdapter } from "./zalo-personal.js";
import { zaloBotAdapter } from "./zalo-bot.js";
import { tlonAdapter } from "./tlon.js";

/** The relay connector adapter: switch OMC_RELAY=1, settings in adapters.relay (see relay.ts). */
const relayAdapter: PlatformAdapter = {
  id: "relay",
  send: sendConfiguredRelay,
  startInbound: startConfiguredRelay,
};

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [
  relayAdapter,
  ntfyAdapter,
  ircAdapter,
  mattermostAdapter,
  matrixAdapter,
  signalAdapter,
  simplexAdapter,
  smsAdapter,
  lineAdapter,
  googleChatAdapter,
  raftAdapter,
  buzzAdapter,
  dingtalkAdapter,
  wecomAdapter,
  weixinAdapter,
  nextcloudTalkAdapter,
  synologyChatAdapter,
  zaloBotAdapter,
  teamsAdapter,
  clickclackAdapter,
  twitchAdapter,
  nostrAdapter,
  qqBotAdapter,
  whatsAppAdapter,
  whatsAppCloudAdapter,
  zaloPersonalAdapter,
  tlonAdapter,
];
