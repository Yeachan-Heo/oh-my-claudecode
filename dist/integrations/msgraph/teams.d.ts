/**
 * Teams as a destination of message_channel. A message goes to one fixed destination set in the environment, so a model
 * cannot pick another one. OMC_TEAMS_DELIVERY_MODE selects how: `incoming_webhook` posts JSON to an incoming webhook
 * URL, and `graph` posts a text message to a chat with the app token. Unset, the destination is off.
 */
import type { HttpClient } from '../../notifications/channel-transports.js';
import { type FetchLike } from './client.js';
export interface TeamsDeliveryDeps {
    http: HttpClient;
    /** Defaults to the process environment. */
    env?: NodeJS.ProcessEnv;
    /** Graph calls in `graph` mode. Defaults to the global fetch. */
    fetch?: FetchLike;
}
/** Sends one text message to Teams and returns a short result. A failure never prints the webhook URL. */
export declare function sendTeamsMessage(text: string, deps: TeamsDeliveryDeps): Promise<string>;
