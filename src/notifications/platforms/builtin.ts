/** Adapters that ship with OMC. The registry starts with these; tests register more with registerPlatform. */

import type { PlatformAdapter } from "./registry.js";
import { googleChatAdapter } from "./google-chat.js";
import { ntfyAdapter } from "./ntfy.js";

export const BUILTIN_PLATFORM_ADAPTERS: readonly PlatformAdapter[] = [ntfyAdapter, googleChatAdapter];
