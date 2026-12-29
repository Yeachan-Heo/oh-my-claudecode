/**
 * Discord channel counts for a team report. Reads
 * `GET /channels/<id>/messages?limit=100&after=<snowflake>` with the bot token
 * from the `discord-bot` notification profile. The cursor starts at the
 * window start (a snowflake built from its time) and moves to the highest id
 * seen on each page; a page shorter than the limit ends the read.
 */
import { type ReportWindow } from './collect-github.js';
export declare const DISCORD_API = "https://discord.com/api/v10";
export interface DiscordMessage {
    /** Discord username of the author */
    person: string;
    /** ISO 8601 */
    at: string;
    /** Present only when the report asked for message text */
    content?: string;
}
/** The smallest snowflake created at or after `ms`: the first id a read after that time must use. */
export declare function snowflakeAt(ms: number): bigint;
export interface DiscordReadOptions {
    channelId: string;
    token: string;
    window: ReportWindow;
    includeText: boolean;
    fetchImpl?: typeof fetch;
}
/** Bot-authored messages are not team activity and are skipped. */
export declare function collectDiscord(options: DiscordReadOptions): Promise<DiscordMessage[]>;
