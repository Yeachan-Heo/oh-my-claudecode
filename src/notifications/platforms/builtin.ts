/** Adapters that ship with OMC. The registry starts with these; tests register more with registerPlatform. */

import type { PlatformAdapter } from "./registry.js";
import { buzzAdapter } from "./buzz.js";
import { googleChatAdapter } from "./google-chat.js";
import { ircAdapter } from "./irc.js";
import { lineAdapter } from "./line.js";
import { matrixAdapter } from "./matrix.js";
import { mattermostAdapter } from "./mattermost.js";
import { ntfyAdapter } from "./ntfy.js";
import { raftAdapter } from "./raft.js";
import { signalAdapter } from "./signal.js";
import { simplexAdapter } from "./simplex.js";
import { smsAdapter } from "./sms.js";

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [
  ntfyAdapter,
  googleChatAdapter,
  raftAdapter,
];
=======
import { ntfyAdapter } from "./ntfy.js";
import { dingtalkAdapter } from "./dingtalk.js";
import { wecomAdapter } from "./wecom.js";
import { weixinAdapter } from "./weixin.js";

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [ntfyAdapter, dingtalkAdapter, wecomAdapter, weixinAdapter];
>>>>>>> fork/r3/e25a-07-14
