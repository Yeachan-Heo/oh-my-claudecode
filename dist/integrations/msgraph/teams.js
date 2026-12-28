/**
 * Teams as a destination of message_channel. A message goes to one fixed destination set in the environment, so a model
 * cannot pick another one. OMC_TEAMS_DELIVERY_MODE selects how: `incoming_webhook` posts JSON to an incoming webhook
 * URL, and `graph` posts a text message to a chat with the app token. Unset, the destination is off.
 */
import { createGraphClient, readGraphCredentials } from './client.js';
/** Sends one text message to Teams and returns a short result. A failure never prints the webhook URL. */
export async function sendTeamsMessage(text, deps) {
    return deliver(text, deps.env ?? process.env, deps);
}
async function deliver(text, env, deps) {
    const mode = env.OMC_TEAMS_DELIVERY_MODE;
    if (mode === 'incoming_webhook')
        return postWebhook(text, env, deps.http);
    if (mode === 'graph')
        return postChat(text, env, deps.fetch);
    if (!mode)
        throw new Error('Teams delivery is off: set OMC_TEAMS_DELIVERY_MODE to incoming_webhook or graph');
    throw new Error(`OMC_TEAMS_DELIVERY_MODE must be incoming_webhook or graph, not ${mode.slice(0, 40)}`);
}
async function postWebhook(text, env, http) {
    const url = env.OMC_TEAMS_WEBHOOK_URL;
    if (!url)
        throw new Error('OMC_TEAMS_WEBHOOK_URL is not set');
    if (!isHttps(url))
        throw new Error('OMC_TEAMS_WEBHOOK_URL must be an https URL');
    const response = await http({
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
    });
    if (response.status < 200 || response.status >= 300)
        throw new Error(`Teams webhook: HTTP ${response.status}`);
    return 'sent';
}
async function postChat(text, env, fetchFn) {
    const chatId = env.OMC_TEAMS_CHAT_ID;
    if (!chatId)
        throw new Error('OMC_TEAMS_CHAT_ID is not set');
    const client = createGraphClient({ credentials: readGraphCredentials(env), fetch: fetchFn });
    return `sent ${await client.postChatMessage(chatId, text)}`;
}
function isHttps(value) {
    try {
        return new URL(value).protocol === 'https:';
    }
    catch {
        return false;
    }
}
