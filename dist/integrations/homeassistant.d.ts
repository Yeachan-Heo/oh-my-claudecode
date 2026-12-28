/**
 * Home Assistant REST client shared by the ha_* tools, the message_channel reply and the state_changed source.
 * The connection comes from HASS_URL and HASS_TOKEN. Errors never carry the token.
 */
import type { HttpClient, HttpRequest } from '../notifications/channel-transports.js';
export interface HaConnection {
    url: string;
    token: string;
}
/** The connection from the environment, or null when HASS_TOKEN is not set. */
export declare function haConnection(env: NodeJS.ProcessEnv): HaConnection | null;
/** One REST call. Returns the parsed JSON body, or null for an empty body. */
export declare function haRest(http: HttpClient, conn: HaConnection, method: HttpRequest['method'], path: string, body?: unknown): Promise<unknown>;
