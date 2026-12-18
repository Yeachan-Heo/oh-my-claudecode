/** Adapters that ship with OMC. The registry starts with these; tests register more with registerPlatform. */

import type { PlatformAdapter } from "./registry.js";
import { ircAdapter } from "./irc.js";
import { lineAdapter } from "./line.js";
import { matrixAdapter } from "./matrix.js";
import { mattermostAdapter } from "./mattermost.js";

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [
];
import { ntfyAdapter } from "./ntfy.js";
import { signalAdapter } from "./signal.js";
import { simplexAdapter } from "./simplex.js";
import { smsAdapter } from "./sms.js";

<<<<<<< HEAD
export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [
  ntfyAdapter,
  ircAdapter,
  mattermostAdapter,
  matrixAdapter,
  signalAdapter,
  simplexAdapter,
  smsAdapter,
];
=======
export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [ntfyAdapter, lineAdapter];
>>>>>>> fork/r3/e25a-07-10
