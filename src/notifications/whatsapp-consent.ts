/**
 * Owner consent for the WhatsApp adapter. Baileys is an unofficial WhatsApp Web client, so WhatsApp can restrict the
 * account it signs in. The adapter neither connects nor sends until `omc setup whatsapp --accept-ban-risk` has recorded
 * the acceptance in .omc-config.json under notificationConsent.whatsapp, even when OMC_WHATSAPP=1 is set.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getClaudeConfigDir } from "../utils/config-dir.js";

const CONSENT_KEY = "notificationConsent";

export const WHATSAPP_BAN_RISK_NOTICE =
  "WhatsApp (Baileys) is an unofficial client. WhatsApp can restrict or ban the account it signs in, and OMC cannot prevent that. Use a number you can afford to lose.";

export const WHATSAPP_NOT_ACCEPTED = "WhatsApp is not accepted yet: run omc setup whatsapp --accept-ban-risk";

export interface WhatsAppSetupOutcome {
  code: number;
  message: string;
}

function configFile(): string {
  return join(getClaudeConfigDir(), ".omc-config.json");
}

/** The config object of the file, or an empty object when there is no file. A file that is not an object throws. */
function readConfig(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** True when the owner has recorded the WhatsApp ban-risk acceptance. An unreadable config counts as not accepted. */
export function whatsAppBanRiskAccepted(file: string = configFile()): boolean {
  try {
    const consent = readConfig(file)[CONSENT_KEY] as { whatsapp?: { banRiskAcceptedAt?: unknown } } | null | undefined;
    return typeof consent?.whatsapp?.banRiskAcceptedAt === "string";
  } catch {
    return false;
  }
}

/**
 * `omc setup whatsapp`. Without --accept-ban-risk it refuses with the notice and writes nothing. With it, it records
 * the acceptance and the time in .omc-config.json; other keys of that file are kept.
 */
export function setupWhatsApp(
  options: { acceptBanRisk: boolean; file?: string; now?: () => Date },
): WhatsAppSetupOutcome {
  if (!options.acceptBanRisk) {
    return {
      code: 2,
      message: `${WHATSAPP_BAN_RISK_NOTICE}\nRun omc setup whatsapp --accept-ban-risk to accept this risk.`,
    };
  }
  const file = options.file ?? configFile();
  const config = readConfig(file);
  const existing = config[CONSENT_KEY];
  const consent = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? existing : {};
  const banRiskAcceptedAt = (options.now ?? (() => new Date()))().toISOString();
  config[CONSENT_KEY] = { ...consent, whatsapp: { banRiskAcceptedAt } };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { code: 0, message: `WhatsApp accepted at ${banRiskAcceptedAt}. Set OMC_WHATSAPP=1 to run the adapter.` };
}
