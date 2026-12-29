/**
 * telegram_send_file: send a file from the project to the configured Telegram chat. By default it goes as a document;
 * `kind` asks for a photo, a video or a voice note, and the bytes must match that kind. Opt-in group `telegram`
 * (OMC_ENABLE_TOOLS). The chat and bot token come from the notification config, the same source as the
 * notifications. Files are refused when they lie outside the project, are secret or VCS state, or exceed the Bot API
 * limit. The result is framed as untrusted output.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const telegramTools: ToolDef[];
