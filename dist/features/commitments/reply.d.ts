/**
 * Confirmation sent to the chat a commitment came from when the owner accepts it. The sends go through the
 * notification dispatcher with the configured bot tokens.
 */
import type { Commitment } from "./store.js";
/** `<channel>:<chat>` of the message a commitment came from, e.g. `tg:1`. */
export declare function sourceChatRef(entry: Commitment): string;
export declare function acknowledgementText(entry: Commitment): string;
/**
 * Sends one text to a `<channel>:<chat>` reference. Returns false when the platform has no bot token or refuses
 * the message. Telegram text is sent as HTML with its markup characters escaped.
 */
export declare function sendToChatRef(chatRef: string, text: string): Promise<boolean>;
