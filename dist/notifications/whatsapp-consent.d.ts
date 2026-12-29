/**
 * Owner consent for the WhatsApp adapter. Baileys is an unofficial WhatsApp Web client, so WhatsApp can restrict the
 * account it signs in. The adapter neither connects nor sends until `omc setup whatsapp --accept-ban-risk` has recorded
 * the acceptance in .omc-config.json under notificationConsent.whatsapp, even when OMC_WHATSAPP=1 is set.
 */
export declare const WHATSAPP_BAN_RISK_NOTICE = "WhatsApp (Baileys) is an unofficial client. WhatsApp can restrict or ban the account it signs in, and OMC cannot prevent that. Use a number you can afford to lose.";
export declare const WHATSAPP_NOT_ACCEPTED = "WhatsApp is not accepted yet: run omc setup whatsapp --accept-ban-risk";
export interface WhatsAppSetupOutcome {
    code: number;
    message: string;
}
/** True when the owner has recorded the WhatsApp ban-risk acceptance. An unreadable config counts as not accepted. */
export declare function whatsAppBanRiskAccepted(file?: string): boolean;
/**
 * `omc setup whatsapp`. Without --accept-ban-risk it refuses with the notice and writes nothing. With it, it records
 * the acceptance and the time in .omc-config.json; other keys of that file are kept.
 */
export declare function setupWhatsApp(options: {
    acceptBanRisk: boolean;
    file?: string;
    now?: () => Date;
}): WhatsAppSetupOutcome;
