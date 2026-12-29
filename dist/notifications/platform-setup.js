/** Steps for `omc notify setup <platform>`: what to create at the provider, the variables, and the webhook address. */
import { TEAMS_PATH } from "./platforms/teams.js";
import { WHATSAPP_CLOUD_PATH } from "./platforms/whatsapp-cloud.js";
const SETUP = {
    teams: [
        "Microsoft Teams (Bot Framework)",
        "1. Register a bot in Azure. Note its app id, client secret and tenant id.",
        `2. Set the bot's messaging endpoint to https://<your public HTTPS host>${TEAMS_PATH}. The public address is your own tunnel.`,
        "3. Set OMC_TEAMS=1, OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD and OMC_TEAMS_TENANT_ID.",
        "4. Optional: OMC_TEAMS_HOST and OMC_TEAMS_PORT (default 127.0.0.1:8650, the address the tunnel forwards to), and",
        "   OMC_TEAMS_REQUIRE_MENTION (default 1; 0 or false lets group messages in without a mention).",
        "5. Set OMC_TEAMS_HOME_CHANNEL to the conversation id: notifications need it, and it is known after the first message",
        "   from that conversation.",
        "6. Allow senders in OMC_TEAMS_ALLOWED_USERS as <tenant id>:<AAD object id>, for example tenant-guid:user-object-guid.",
        "   A bare AAD object id matches nothing.",
        "7. The inbound side runs in the reply daemon. It starts when notifications.enabled and notifications.reply.enabled are",
        "   true in .omc-config.json. Besides these two and tmux or Herdr on this machine (the daemon injects replies through one of them), a Teams-only setup needs only OMC_TEAMS=1.",
        "8. GET /health on the same address answers ok, for checking the tunnel. Check the credentials with:",
        "   node scripts/notify-probe.mjs teams",
    ].join("\n"),
    "whatsapp-cloud": [
        "WhatsApp Cloud API (Meta)",
        "1. Create a Meta Business app with the WhatsApp product, a phone number and a permanent System User token.",
        `2. Set the webhook callback URL to https://<your public HTTPS host>${WHATSAPP_CLOUD_PATH} and subscribe the messages field.`,
        "3. Set OMC_WHATSAPP_CLOUD=1, OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID, OMC_WHATSAPP_CLOUD_ACCESS_TOKEN,",
        "   OMC_WHATSAPP_CLOUD_APP_SECRET, OMC_WHATSAPP_CLOUD_VERIFY_TOKEN (the value you typed in Meta), OMC_WHATSAPP_CLOUD_WABA_ID",
        "   and OMC_WHATSAPP_CLOUD_HOME_CHANNEL (the recipient number, digits only).",
        "4. Allow senders by number in OMC_WHATSAPP_CLOUD_ALLOWED_USERS. Without a listed sender nothing is injected.",
        "5. Optional: OMC_WHATSAPP_CLOUD_HOST and OMC_WHATSAPP_CLOUD_PORT (default 127.0.0.1:8652), OMC_WHATSAPP_CLOUD_API_VERSION (default v20.0).",
        "6. Free-form messages reach a customer only inside the 24 hour window after their last message.",
        "7. The inbound side runs in the reply daemon. It starts when notifications.enabled and notifications.reply.enabled are",
        "   true in .omc-config.json. Besides these two and tmux or Herdr on this machine (the daemon injects replies through one of them), a WhatsApp Cloud-only setup needs only OMC_WHATSAPP_CLOUD=1. Check the credentials with:",
        "   node scripts/notify-probe.mjs whatsapp-cloud",
    ].join("\n"),
};
/** The setup text of a platform, or null when there is none. */
export function setupInstructions(platform) {
    return Object.prototype.hasOwnProperty.call(SETUP, platform) ? SETUP[platform] : null;
}
