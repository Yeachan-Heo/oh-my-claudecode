/**
 * Teams as a destination of message_channel. A message goes to one fixed webhook set in the environment, so a model
 * cannot pick another destination. OMC_TEAMS_DELIVERY_MODE must be `incoming_webhook`, which posts JSON to an incoming
 * webhook URL. Unset, the destination is off. There is no Graph mode: Graph accepts a chat message from an application
 * token only for migration imports (Teamwork.Migrate.All), not for a chat in use.
 */
/** Sends one text message to Teams and returns a short result. A failure never prints the webhook URL. */
export async function sendTeamsMessage(text, deps) {
    const { http, env = process.env } = deps;
    const mode = env.OMC_TEAMS_DELIVERY_MODE;
    if (mode === 'incoming_webhook')
        return postWebhook(text, env, http);
    if (!mode)
        throw new Error('Teams delivery is off: set OMC_TEAMS_DELIVERY_MODE to incoming_webhook');
    throw new Error('OMC_TEAMS_DELIVERY_MODE must be incoming_webhook');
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
function isHttps(value) {
    try {
        return new URL(value).protocol === 'https:';
    }
    catch {
        return false;
    }
}
