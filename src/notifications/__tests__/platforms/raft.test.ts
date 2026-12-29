import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RAFT_TOKEN_HEADER,
  RAFT_WAKE_NOTICE,
  bridgeEnvironment,
  raftProfile,
  runRaftInbound,
  startRaftWakeEndpoint,
} from "../../platforms/raft.js";
import { decideAdapterMessage, senderAllowed, type AdapterInboundContext } from "../../platforms/inbound.js";
import { isAdapterActivated, platformAdapters } from "../../platforms/registry.js";
import { ChatActivation, type InboundMessage, type RouteMatch } from "../../inbound-router.js";
import type { ReplyRoute } from "../../types.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function endpointWith(onWake = vi.fn()) {
  const endpoint = await startRaftWakeEndpoint(onWake);
  cleanups.push(() => void endpoint.close());
  return { endpoint, onWake };
}

function post(url: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for the fake raft binary");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return env;
}

describe("Raft wake endpoint", () => {
  it("rejects a wake without the bridge token with 401 and injects nothing", async () => {
    const { endpoint, onWake } = await endpointWith();
    const response = await post(endpoint.url, "{}");
    expect(response.status).toBe(401);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("rejects a wrong bridge token with 401", async () => {
    const { endpoint, onWake } = await endpointWith();
    const response = await post(endpoint.url, "{}", { [RAFT_TOKEN_HEADER]: "not-the-token" });
    expect(response.status).toBe(401);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("rejects a payload with a text field with 400, also when nested", async () => {
    const { endpoint, onWake } = await endpointWith();
    const headers = { [RAFT_TOKEN_HEADER]: endpoint.token };
    expect((await post(endpoint.url, '{"text":"hello"}', headers)).status).toBe(400);
    expect((await post(endpoint.url, '{"meta":{"body":"x"}}', headers)).status).toBe(400);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("accepts a content-free wake with 202 and hands the notice to onMessage", async () => {
    const { endpoint, onWake } = await endpointWith();
    const response = await post(endpoint.url, '{"eventId":"evt-1","sessionId":"s1"}', {
      [RAFT_TOKEN_HEADER]: endpoint.token,
    });
    expect(response.status).toBe(202);
    expect(onWake).toHaveBeenCalledTimes(1);
    const message = onWake.mock.calls[0][0] as InboundMessage;
    expect(message).toEqual({
      platform: "raft",
      chat: "wake",
      senderId: "raft-bridge",
      sender: "Raft Bridge",
      messageId: "evt-1",
      text: RAFT_WAKE_NOTICE,
      replyToBot: true,
    });
    expect(RAFT_WAKE_NOTICE).toBe("Raft: nowe wiadomości, uruchom raft message check");
  });

  it("uses a fresh message id when the wake carries none", async () => {
    const { endpoint, onWake } = await endpointWith();
    const headers = { [RAFT_TOKEN_HEADER]: endpoint.token };
    await post(endpoint.url, "{}", headers);
    await post(endpoint.url, "{}", headers);
    const [first, second] = onWake.mock.calls.map((call) => (call[0] as InboundMessage).messageId);
    expect(first).not.toBe(second);
  });

  it("rejects malformed JSON and non-object payloads with 400", async () => {
    const { endpoint, onWake } = await endpointWith();
    const headers = { [RAFT_TOKEN_HEADER]: endpoint.token };
    expect((await post(endpoint.url, "{", headers)).status).toBe(400);
    expect((await post(endpoint.url, "[]", headers)).status).toBe(400);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("rejects a body over 16 KiB with 413", async () => {
    const { endpoint, onWake } = await endpointWith();
    const body = `{"padding":"${"x".repeat(20_000)}"}`;
    const response = await post(endpoint.url, body, { [RAFT_TOKEN_HEADER]: endpoint.token });
    expect(response.status).toBe(413);
    expect(onWake).not.toHaveBeenCalled();
  });

  it("answers any other path with 404", async () => {
    const { endpoint } = await endpointWith();
    const other = endpoint.url.replace("/wake", "/other");
    expect((await post(other, "{}", { [RAFT_TOKEN_HEADER]: endpoint.token })).status).toBe(404);
  });
});

describe("Raft bridge environment", () => {
  it("passes the bridge only the profile, its token and the allow-listed variables", () => {
    const env = bridgeEnvironment(
      {
        PATH: "/usr/bin",
        HOME: "/home/owner",
        OMC_NTFY_TOKEN: "tk_x",
        OMC_RAFT_PROFILE: "agent-1",
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-test",
        GITHUB_TOKEN: "gh-test",
        AWS_SECRET_ACCESS_KEY: "aws-test",
        SLACK_TOKEN: "slack-test",
      },
      "agent-1",
      "bridge-token",
    );
    // Exactly the allow-listed keys that were set, plus the profile and the token; nothing else reaches the binary.
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "RAFT_CHANNEL_TOKEN", "RAFT_PROFILE"]);
    expect(Object.keys(env).filter((key) => key.startsWith("OMC_"))).toEqual([]);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/owner", RAFT_PROFILE: "agent-1", RAFT_CHANNEL_TOKEN: "bridge-token" });
  });

  it("reads the profile from OMC_RAFT_PROFILE and treats a blank value as unset", () => {
    expect(raftProfile({ OMC_RAFT_PROFILE: " agent-1 " })).toBe("agent-1");
    expect(raftProfile({ OMC_RAFT_PROFILE: "   " })).toBeUndefined();
    expect(raftProfile({})).toBeUndefined();
  });
});

describe("Raft bridge process", () => {
  it("runs raft agent bridge with the endpoint and the token in its environment, then delivers a wake from it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-raft-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const argvFile = join(dir, "argv.txt");
    const envFile = join(dir, "env.txt");
    // Fake raft binary: records its argv and environment, then waits until the adapter stops it.
    writeFileSync(
      join(dir, "raft"),
      `#!/bin/sh\nenv > "${envFile}"\nprintf '%s\\n' "$@" > "${argvFile}.tmp" && mv "${argvFile}.tmp" "${argvFile}"\nexec sleep 30\n`,
    );
    chmodSync(join(dir, "raft"), 0o755);

    const onMessage = vi.fn();
    const controller = new AbortController();
    const running = runRaftInbound({
      profile: "agent-1",
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        HOME: dir,
        OMC_RAFT_PROFILE: "agent-1",
        OMC_NTFY_TOKEN: "tk_x",
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-test",
        GITHUB_TOKEN: "gh-test",
        AWS_SECRET_ACCESS_KEY: "aws-test",
      },
      onMessage,
      signal: controller.signal,
      log: () => {},
    });

    const argv = await waitFor(() => (existsSync(argvFile) ? readFileSync(argvFile, "utf-8").split("\n").filter(Boolean) : undefined));
    const bridgeEnv = parseEnvFile(readFileSync(envFile, "utf-8"));
    const endpointUrl = argv[argv.indexOf("--wake-channel-endpoint") + 1];
    expect(argv).toEqual([
      "--profile",
      "agent-1",
      "agent",
      "bridge",
      "--wake-adapter",
      "wake-channel",
      "--wake-channel-endpoint",
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/wake$/),
    ]);

    expect(Object.keys(bridgeEnv).filter((key) => key.startsWith("OMC_"))).toEqual([]);
    expect(bridgeEnv).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(bridgeEnv).not.toHaveProperty("OPENAI_API_KEY");
    expect(bridgeEnv).not.toHaveProperty("GITHUB_TOKEN");
    expect(bridgeEnv).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(bridgeEnv.RAFT_PROFILE).toBe("agent-1");
    expect(argv.join(" ")).not.toContain(bridgeEnv.RAFT_CHANNEL_TOKEN);

    const response = await post(endpointUrl, "{}", { [RAFT_TOKEN_HEADER]: bridgeEnv.RAFT_CHANNEL_TOKEN });
    expect(response.status).toBe(202);
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0]).toMatchObject({ platform: "raft", text: RAFT_WAKE_NOTICE });

    controller.abort();
    await running;
  });
});

describe("Raft bridge log", () => {
  it("masks the bridge token in what the bridge writes to stderr, so the log never holds it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-raft-stderr-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokenFile = join(dir, "token.txt");
    // Fake raft binary: writes the token it was given to stderr, records it, then waits until the adapter stops it.
    writeFileSync(
      join(dir, "raft"),
      `#!/bin/sh\nprintf '%s\\n' "$RAFT_CHANNEL_TOKEN" > "${tokenFile}"\necho "bridge error with $RAFT_CHANNEL_TOKEN" >&2\nexec sleep 30\n`,
    );
    chmodSync(join(dir, "raft"), 0o755);

    const logs: string[] = [];
    const controller = new AbortController();
    const running = runRaftInbound({
      profile: "agent-1",
      env: { PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, HOME: dir, OMC_RAFT_PROFILE: "agent-1" },
      onMessage: vi.fn(),
      signal: controller.signal,
      log: (message) => logs.push(message),
    });

    const token = await waitFor(() => (existsSync(tokenFile) ? readFileSync(tokenFile, "utf-8").trim() : undefined));
    const masked = await waitFor(() => logs.find((line) => line.startsWith("raft bridge:")));
    controller.abort();
    await running;

    expect(token).not.toBe("");
    expect(logs.some((line) => line.includes(token))).toBe(false);
    expect(masked).toContain("***");
  });
});

describe("Raft routing", () => {
  const raftRoute: ReplyRoute = {
    platform: "raft",
    chat: "wake",
    target: { pane: "%7" },
    scope: "chat",
    allowFrom: ["raft-bridge"],
    activation: "always",
    mentionPatterns: [],
    historyLimit: 50,
    maxInjectChars: 4000,
    visibleReplies: "auto",
  };

  it("sends a wake to the route pane only when the bridge sender is allowed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-raft-gate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { endpoint, onWake } = await endpointWith();
    await post(endpoint.url, '{"eventId":"evt-2"}', { [RAFT_TOKEN_HEADER]: endpoint.token });
    const message = onWake.mock.calls[0][0] as InboundMessage;
    const pairingFile = join(dir, "allow-raft.json");

    const contextFor = (env: NodeJS.ProcessEnv): AdapterInboundContext => ({
      routes: [raftRoute],
      allowed: (platform, senderId) => senderAllowed(platform, senderId, env, pairingFile),
      firstSeen: () => true,
      lookupReply: () => null,
      paneOfSession: () => undefined,
    });

    expect(decideAdapterMessage(message, contextFor({}))).toEqual({ action: "drop", reason: "sender-not-allowed" });
    const routed = decideAdapterMessage(message, contextFor({ OMC_RAFT_ALLOWED_USERS: "raft-bridge" }));
    expect(routed.action).toBe("route");
    if (routed.action === "route") expect(routed.match.paneId).toBe("%7");
  });

  it("injects a wake into a route that keeps the default mention activation", async () => {
    const { endpoint, onWake } = await endpointWith();
    await post(endpoint.url, "{}", { [RAFT_TOKEN_HEADER]: endpoint.token });
    const message = onWake.mock.calls[0][0] as InboundMessage;
    const match: RouteMatch = { route: { ...raftRoute, activation: "mention" }, key: "raft|wake", paneId: "%7" };
    const injected = new ChatActivation().consider(match, [message]).injections.map((injection) => injection.text);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toContain(RAFT_WAKE_NOTICE);
  });

  it("registers the adapter behind the OMC_RAFT switch", () => {
    expect(platformAdapters().map((adapter) => adapter.id)).toContain("raft");
    expect(isAdapterActivated("raft", { OMC_RAFT: "1" })).toBe(true);
    expect(isAdapterActivated("raft", {})).toBe(false);
  });
});
