/**
 * Teams as a destination of message_channel. A message goes to one fixed webhook set in the environment, so a model
 * cannot pick another destination. OMC_TEAMS_DELIVERY_MODE must be `incoming_webhook`, which posts JSON to an incoming
 * webhook URL. Unset, the destination is off. There is no Graph mode: Graph accepts a chat message from an application
 * token only for migration imports (Teamwork.Migrate.All), not for a chat in use.
 */
import type { HttpClient } from '../../notifications/channel-transports.js';
export interface TeamsDeliveryDeps {
    http: HttpClient;
    /** Defaults to the process environment. */
    env?: NodeJS.ProcessEnv;
}
/** Sends one text message to Teams and returns a short result. A failure never prints the webhook URL. */
export declare function sendTeamsMessage(text: string, deps: TeamsDeliveryDeps): Promise<string>;
