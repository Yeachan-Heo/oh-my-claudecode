/**
 * WhatsApp Cloud API adapter (Meta Graph API). Outbound: text and approval buttons posted to
 * graph.facebook.com/<version>/<phone number id>/messages. Inbound: Meta's webhook at WHATSAPP_CLOUD_PATH on
 * OMC_WHATSAPP_CLOUD_HOST:OMC_WHATSAPP_CLOUD_PORT (default 127.0.0.1:8652); a public HTTPS address in front of it is the
 * owner's own tunnel. Settings are read from OMC_WHATSAPP_CLOUD_* variables; the adapter is active only with
 * OMC_WHATSAPP_CLOUD=1, and senders are listed in OMC_WHATSAPP_CLOUD_ALLOWED_USERS.
 */

export const WHATSAPP_CLOUD_PATH = "/whatsapp/webhook";
/** The Cloud API accepts text bodies of up to 4096 characters. */
export const WHATSAPP_CLOUD_MAX_TEXT_CHARS = 4096;
const DEFAULT_API_VERSION = "v20.0";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8652;

export interface WhatsAppCloudSettings {
  phoneNumberId?: string;
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
  wabaId?: string;
  homeChannel?: string;
  apiVersion: string;
  host: string;
  port: number;
}

function envValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function whatsAppCloudSettings(env: NodeJS.ProcessEnv = process.env): WhatsAppCloudSettings {
  const port = envValue(env.OMC_WHATSAPP_CLOUD_PORT);
  return {
    phoneNumberId: envValue(env.OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID),
    accessToken: envValue(env.OMC_WHATSAPP_CLOUD_ACCESS_TOKEN),
    appSecret: envValue(env.OMC_WHATSAPP_CLOUD_APP_SECRET),
    verifyToken: envValue(env.OMC_WHATSAPP_CLOUD_VERIFY_TOKEN),
    wabaId: envValue(env.OMC_WHATSAPP_CLOUD_WABA_ID),
    homeChannel: envValue(env.OMC_WHATSAPP_CLOUD_HOME_CHANNEL),
    apiVersion: envValue(env.OMC_WHATSAPP_CLOUD_API_VERSION) ?? DEFAULT_API_VERSION,
    host: envValue(env.OMC_WHATSAPP_CLOUD_HOST) ?? DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}
