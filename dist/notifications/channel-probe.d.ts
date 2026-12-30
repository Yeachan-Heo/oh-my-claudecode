/**
 * Checks each configured platform token against the platform's identity endpoint.
 * Reasons are fixed codes: a token or a raw error message never leaves this module.
 */
export type PlatformProbe = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
export type PlatformName = "telegram" | "discord" | "slack";
export type PlatformProbes = Partial<Record<PlatformName, PlatformProbe>>;
export interface ProbeTokens {
    telegramBotToken?: string;
    discordBotToken?: string;
    slackBotToken?: string;
    slackAppToken?: string;
}
export declare function probePlatforms(tokens: ProbeTokens, fetchImpl?: typeof fetch): Promise<PlatformProbes>;
/** True when at least one probed platform was refused or unreachable. */
export declare function probesFailed(probes: PlatformProbes): boolean;
