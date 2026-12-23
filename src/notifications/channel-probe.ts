/**
 * Checks each configured platform token against the platform's identity endpoint.
 * Reasons are fixed codes: a token or a raw error message never leaves this module.
 */

export type PlatformProbe = { ok: true } | { ok: false; reason: string };

export type PlatformName = "telegram" | "discord" | "slack";

export type PlatformProbes = Partial<Record<PlatformName, PlatformProbe>>;

export interface ProbeTokens {
  telegramBotToken?: string;
  discordBotToken?: string;
  slackBotToken?: string;
  slackAppToken?: string;
}

const PROBE_TIMEOUT_MS = 10_000;

export async function probePlatforms(
  tokens: ProbeTokens,
  fetchImpl: typeof fetch = fetch,
): Promise<PlatformProbes> {
  const probes: PlatformProbes = {};
  if (tokens.telegramBotToken) {
    probes.telegram = await probeGet(
      fetchImpl,
      `https://api.telegram.org/bot${tokens.telegramBotToken}/getMe`,
      {},
    );
  }
  if (tokens.discordBotToken) {
    probes.discord = await probeGet(
      fetchImpl,
      "https://discord.com/api/v10/users/@me",
      { Authorization: `Bot ${tokens.discordBotToken}` },
    );
  }
  if (tokens.slackBotToken) {
    probes.slack = await probeSlack(fetchImpl, tokens.slackBotToken, tokens.slackAppToken);
  }
  return probes;
}

/** True when at least one probed platform was refused or unreachable. */
export function probesFailed(probes: PlatformProbes): boolean {
  return Object.values(probes).some((probe) => probe !== undefined && !probe.ok);
}

async function probeGet(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<PlatformProbe> {
  try {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.ok) return { ok: true };
    const refused = response.status === 401 || response.status === 403;
    return { ok: false, reason: refused ? "unauthorized" : `http-${response.status}` };
  } catch {
    return { ok: false, reason: "probe-failed" };
  }
}

/** The bot token is checked with auth.test; a given app token with apps.connections.open, the call the daemon makes. */
async function probeSlack(fetchImpl: typeof fetch, botToken: string, appToken?: string): Promise<PlatformProbe> {
  const bot = await probeSlackMethod(fetchImpl, "https://slack.com/api/auth.test", botToken);
  if (!bot.ok || appToken === undefined) return bot;
  return probeSlackMethod(fetchImpl, "https://slack.com/api/apps.connections.open", appToken);
}

async function probeSlackMethod(fetchImpl: typeof fetch, url: string, token: string): Promise<PlatformProbe> {
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const body = (await response.json()) as { ok?: boolean; error?: string };
    if (body.ok === true) return { ok: true };
    return { ok: false, reason: body.error ?? `http-${response.status}` };
  } catch {
    return { ok: false, reason: "probe-failed" };
  }
}
