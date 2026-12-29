import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { InboundMessage } from "../../inbound-router.js";
import { isAdapterActivated, platformAdapter } from "../../platforms/registry.js";
import { runTlonInbound, sendTlon, tlonDirectMessage, tlonSettings } from "../../platforms/tlon.js";
import { waitFor } from "./ws-fake.js";

const CODE = "test-code-not-real";
const SESSION = "urbauth-~zod=fake-session";

type Action = Record<string, unknown>;

interface FakeShip {
  url: string;
  /** Every channel action the client sent, in order. */
  actions: Action[];
  /** Queues one chat firehose event; it is written at once when the event stream is open. */
  pushDiff(json: unknown): void;
  close(): Promise<void>;
}

const servers: FakeShip[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((ship) => ship.close()));
});

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

/**
 * A fake Urbit ship over the Eyre channel API: login with the +code, channel PUT actions (subscribe, poke, ack,
 * delete), and a server-sent event stream. `pokeResult` decides how each poke is confirmed.
 */
async function startFakeShip(pokeResult: (action: Action) => Record<string, unknown>): Promise<FakeShip> {
  const actions: Action[] = [];
  const queued: string[] = [];
  let streams: ServerResponse[] = [];
  let eventId = 0;
  const emit = (body: Record<string, unknown>): void => {
    eventId += 1;
    const frame = `id: ${eventId}\ndata: ${JSON.stringify(body)}\n\n`;
    if (streams.length === 0) queued.push(frame);
    else for (const stream of streams) stream.write(frame);
  };

  const server: Server = createServer(async (request, response) => {
    const path = request.url ?? "";
    if (request.method === "POST" && path === "/~/login") {
      const body = await readBody(request);
      if (body !== `password=${CODE}`) {
        response.writeHead(401).end("denied");
        return;
      }
      response.writeHead(200, { "Set-Cookie": `${SESSION}; Path=/; HttpOnly` }).end("ok");
      return;
    }
    if (request.headers.cookie !== SESSION) {
      response.writeHead(403).end();
      return;
    }
    if (request.method === "PUT" && path.startsWith("/~/channel/")) {
      const batch = JSON.parse(await readBody(request)) as Action[];
      for (const action of batch) {
        actions.push(action);
        if (action.action === "poke") emit({ id: action.id, response: "poke", ...pokeResult(action) });
      }
      response.writeHead(204).end();
      return;
    }
    if (request.method === "GET" && path.startsWith("/~/channel/")) {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      streams.push(response);
      for (const frame of queued.splice(0)) response.write(frame);
      request.on("close", () => {
        streams = streams.filter((stream) => stream !== response);
      });
      return;
    }
    response.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    actions,
    pushDiff: (json) => emit({ id: 1, response: "diff", json }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const stream of streams) stream.end();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A direct message id: the ship and a @ud with dots every three digits. The fake ship refuses any other form, as Tlon's parser does. */
const DM_ID = /^~zod\/\d{1,3}(\.\d{3})+$/;
const dotsOnlyPoke = (action: Action): Record<string, unknown> => {
  const id = (action as { json?: { diff?: { id?: unknown } } }).json?.diff?.id;
  return typeof id === "string" && DM_ID.test(id) ? { ok: null } : { err: "bad message id" };
};

function startShip(pokeResult: (action: Action) => Record<string, unknown> = dotsOnlyPoke): Promise<FakeShip> {
  return startFakeShip(pokeResult).then((ship) => {
    servers.push(ship);
    return ship;
  });
}

/** A chat firehose event: `whom` is the partner of a direct message, `author` the ship that wrote it. */
const dm = (id: string, author: string, text: string): Record<string, unknown> => ({
  id,
  whom: author,
  response: { add: { essay: { author, content: [{ inline: [text] }], sent: 1 } } },
});

describe("tlon settings and registration", () => {
  it("reads the ship and the target with or without the tilde", () => {
    expect(tlonSettings({ OMC_TLON_SHIP: "zod", OMC_TLON_TARGET: "~nec" })).toEqual(
      expect.objectContaining({ ship: "~zod", target: "~nec" }),
    );
  });

  it("accepts only http and https URLs", () => {
    expect(tlonSettings({ OMC_TLON_URL: "https://ship.example/path" }).url).toBe("https://ship.example");
    expect(tlonSettings({ OMC_TLON_URL: "ftp://ship.example" }).url).toBeUndefined();
    expect(tlonSettings({ OMC_TLON_URL: "not a url" }).url).toBeUndefined();
  });

  it("registers the adapter behind OMC_TLON, off by default", () => {
    expect(platformAdapter("tlon")?.id).toBe("tlon");
    expect(isAdapterActivated("tlon", {})).toBe(false);
    expect(isAdapterActivated("tlon", { OMC_TLON: "1" })).toBe(true);
  });
});

describe("tlon direct messages", () => {
  it("reads a direct message and skips group chat and the ship's own messages", () => {
    expect(tlonDirectMessage(dm("~nec/1", "~nec", "hi there"), "~zod")).toEqual({
      messageId: "~nec/1",
      sender: "~nec",
      text: "hi there",
    });
    expect(tlonDirectMessage(dm("~nec/2", "~zod", "mine"), "~zod")).toBeNull();
    expect(tlonDirectMessage({ ...dm("x", "~nec", "y"), whom: "club-1" }, "~zod")).toBeNull();
    expect(tlonDirectMessage({ id: "x" }, "~zod")).toBeNull();
  });

  it("joins inline text, ships, links and breaks, one verse per line", () => {
    const event = {
      id: "~nec/3",
      whom: "~nec",
      response: {
        add: {
          essay: {
            author: "~nec",
            content: [
              { inline: ["a ", { ship: "~nec" }, " ", { link: { href: "https://x", content: "x" } }] },
              { inline: ["b", { break: null }, "c"] },
            ],
          },
        },
      },
    };
    expect(tlonDirectMessage(event, "~zod")?.text).toBe("a ~nec https://x\nb\nc");
  });
});

describe("tlon inbound", () => {
  it("subscribes, acks each event and delivers a direct message from an allowed ship only", async () => {
    const ship = await startShip();
    const received: InboundMessage[] = [];
    const controller = new AbortController();
    const run = runTlonInbound({
      settings: { url: ship.url, ship: "~zod", code: CODE },
      onMessage: (message) => {
        received.push(message);
      },
      signal: controller.signal,
      log: () => {},
      senderAllowed: (senderId) => senderId === "~nec",
    });
    await waitFor(() => ship.actions.some((action) => action.action === "subscribe"));
    ship.pushDiff(dm("~nec/1", "~nec", "hi there"));
    ship.pushDiff(dm("~spam/2", "~spam", "buy now"));
    await waitFor(() => received.length === 1 && ship.actions.filter((action) => action.action === "ack").length === 2);
    controller.abort();
    await run;

    expect(ship.actions).toContainEqual(
      expect.objectContaining({ action: "subscribe", ship: "zod", app: "chat", path: "/v3" }),
    );
    expect(ship.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "ack", "event-id": 1 }),
        expect.objectContaining({ action: "ack", "event-id": 2 }),
      ]),
    );
    expect(received).toEqual([
      { platform: "tlon", chat: "~nec", senderId: "~nec", sender: "~nec", messageId: "~nec/1", text: "hi there" },
    ]);
  });

  it("reports a refused login with its status and never the code", async () => {
    const ship = await startShip();
    const logs: string[] = [];
    const controller = new AbortController();
    const run = runTlonInbound({
      settings: { url: ship.url, ship: "~zod", code: "wrong-code" },
      onMessage: () => {},
      signal: controller.signal,
      log: (message) => {
        logs.push(message);
      },
      senderAllowed: () => true,
    });
    await waitFor(() => logs.length > 0);
    controller.abort();
    await run;

    expect(logs[0]).toContain("401");
    expect(logs.join("\n")).not.toContain("wrong-code");
  });
});

describe("tlon send", () => {
  const envFor = (ship: FakeShip, code = CODE): NodeJS.ProcessEnv => ({
    OMC_TLON_URL: ship.url,
    OMC_TLON_SHIP: "~zod",
    OMC_TLON_CODE: code,
    OMC_TLON_TARGET: "nec",
  });
  const notification = { event: "session-stop", sessionId: "s", message: "hi" } as never;

  it("pokes a chat direct message and resolves on the ship's confirmation", async () => {
    const ship = await startShip();
    const result = await sendTlon(notification, envFor(ship));

    expect(result).toEqual({ platform: "tlon", success: true });
    const poke = ship.actions.find((action) => action.action === "poke");
    expect(poke).toEqual(expect.objectContaining({ app: "chat", mark: "chat-dm-action", ship: "zod" }));
    expect(poke?.json).toEqual({
      ship: "~nec",
      diff: {
        id: expect.stringMatching(DM_ID),
        delta: {
          add: {
            memo: { content: [{ inline: ["hi"] }], author: "~zod", sent: expect.any(Number) },
            kind: null,
            time: null,
          },
        },
      },
    });
    expect(ship.actions).toContainEqual(expect.objectContaining({ action: "delete" }));
  });

  it("formats the message id as a @ud with dots every three digits", async () => {
    const { tlonDaUd } = await import("../../platforms/tlon.js");
    expect(tlonDaUd(0)).toBe("170.141.184.475.152.167.957.503.069.145.530.368.000");
    expect(tlonDaUd(1000)).toBe("170.141.184.475.152.167.975.949.813.219.239.919.616");
  });

  it("fails when the ship rejects the poke", async () => {
    const ship = await startShip(() => ({ err: "no such ship" }));
    const result = await sendTlon(notification, envFor(ship));

    expect(result).toEqual({ platform: "tlon", success: false, error: "Tlon poke failed: no such ship" });
  });

  it("fails on a refused login without echoing the code", async () => {
    const ship = await startShip();
    const result = await sendTlon(notification, envFor(ship, "wrong-code"));

    expect(result.success).toBe(false);
    expect(result.error).toContain("401");
    expect(JSON.stringify(result)).not.toContain("wrong-code");
  });

  it("fails without the settings", async () => {
    const result = await sendTlon(notification, {});

    expect(result.success).toBe(false);
    expect(result.error).toContain("OMC_TLON_URL");
  });
});
