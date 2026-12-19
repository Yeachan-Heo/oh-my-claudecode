/** Steps for `omc notify setup <platform>`: what to create at the provider, the variables, and the webhook address. */

import { TEAMS_PATH } from "./platforms/teams.js";
import { WHATSAPP_CLOUD_PATH } from "./platforms/whatsapp-cloud.js";

const SETUP: Record<string, string> = {
  teams: [
    "Microsoft Teams (Bot Framework)",
    "1. Register a bot in Azure. Note its app id, client secret and tenant id.",
    `2. Set the bot's messaging endpoint to https://<your public HTTPS host>${TEAMS_PATH}. The public address is your own tunnel.`,
    "3. Set OMC_TEAMS=1, OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD and OMC_TEAMS_TENANT_ID.",
    "4. Optional: OMC_TEAMS_HOME_CHANNEL (the conversation id, known after the first message from it), OMC_TEAMS_HOST and",
    "   OMC_TEAMS_PORT (default 127.0.0.1:8650, the address the tunnel forwards to), OMC_TEAMS_REQUIRE_MENTION (default 1).",
    "5. Allow senders by their AAD object id in OMC_TEAMS_ALLOWED_USERS.",
    "6. GET /health on the same address answers ok, for checking the tunnel.",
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
  ].join("\n"),
};

/** The setup text of a platform, or null when there is none. */
export function setupInstructions(platform: string): string | null {
  return Object.prototype.hasOwnProperty.call(SETUP, platform) ? SETUP[platform] : null;
}
