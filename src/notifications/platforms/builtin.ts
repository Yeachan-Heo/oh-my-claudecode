/** Adapters that ship with OMC. The registry starts with these; tests register more with registerPlatform. */

import type { PlatformAdapter } from "./registry.js";
import { ntfyAdapter } from "./ntfy.js";
import { dingtalkAdapter } from "./dingtalk.js";
import { wecomAdapter } from "./wecom.js";
import { weixinAdapter } from "./weixin.js";

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [ntfyAdapter, dingtalkAdapter, wecomAdapter, weixinAdapter];
