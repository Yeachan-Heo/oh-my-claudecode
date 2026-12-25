import { describe, expect, it } from "vitest";
import { probePlatforms, probesFailed } from "../channel-probe.js";

function fakeFetch(routes: Record<string, { status: number; body?: unknown }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const route = Object.entries(routes).find(([fragment]) => url.includes(fragment));
    if (!route) throw new Error(`unexpected request to ${url}`);
    return new Response(JSON.stringify(route[1].body ?? {}), { status: route[1].status });
  }) as typeof fetch;
}

describe("channel status probes", () => {
  it("reports an unauthorized Telegram token as unauthorized", async () => {
    const probes = await probePlatforms(
      { telegramBotToken: "123:bad" },
      fakeFetch({ "api.telegram.org": { status: 401, body: { ok: false } } }),
    );
    expect(probes).toEqual({ telegram: { ok: false, reason: "unauthorized" } });
    expect(probesFailed(probes)).toBe(true);
  });

  it("probes Discord and Slack with their identity endpoints", async () => {
    const probes = await probePlatforms(
      { discordBotToken: "discord-token", slackBotToken: "xoxb-bad" },
      fakeFetch({
        "discord.com/api/v10/users/@me": { status: 200, body: { id: "1" } },
        "slack.com/api/auth.test": { status: 200, body: { ok: false, error: "invalid_auth" } },
      }),
    );
    expect(probes).toEqual({
      discord: { ok: true },
      slack: { ok: false, reason: "invalid_auth" },
    });
    expect(probesFailed(probes)).toBe(true);
  });

  it("refuses Slack when Slack refuses the app token, even with a good bot token", async () => {
    const probes = await probePlatforms(
      { slackBotToken: "xoxb-good", slackAppToken: "xapp-bad" },
      fakeFetch({
        "slack.com/api/auth.test": { status: 200, body: { ok: true } },
        "slack.com/api/apps.connections.open": { status: 200, body: { ok: false, error: "invalid_auth" } },
      }),
    );
    expect(probes).toEqual({ slack: { ok: false, reason: "invalid_auth" } });
    expect(probesFailed(probes)).toBe(true);
  });

  it("accepts Slack when both tokens are accepted", async () => {
    const probes = await probePlatforms(
      { slackBotToken: "xoxb-good", slackAppToken: "xapp-good" },
      fakeFetch({
        "slack.com/api/auth.test": { status: 200, body: { ok: true } },
        "slack.com/api/apps.connections.open": { status: 200, body: { ok: true, url: "wss://example.test" } },
      }),
    );
    expect(probes).toEqual({ slack: { ok: true } });
  });

  it("probes nothing for platforms without a token", async () => {
    const probes = await probePlatforms({}, fakeFetch({}));
    expect(probes).toEqual({});
    expect(probesFailed(probes)).toBe(false);
  });

  it("never echoes the token or the raw error of a failed request", async () => {
    const leaky = (async (input: string | URL | Request) => {
      throw new Error(`socket reset while calling ${String(input)}`);
    }) as typeof fetch;
    const probes = await probePlatforms({ telegramBotToken: "123:SECRET" }, leaky);
    expect(probes).toEqual({ telegram: { ok: false, reason: "probe-failed" } });
    expect(JSON.stringify(probes)).not.toContain("SECRET");
  });
});
