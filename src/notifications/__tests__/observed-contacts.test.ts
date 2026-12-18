import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  directoryEntries,
  lookupSlackUserName,
  MAX_OBSERVED_CONTACTS,
  observeContact,
  OBSERVED_RETENTION_MS,
  readObservedContacts,
  scheduleLabelLookup,
} from "../observed-contacts.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function fakeFetch(body: unknown): typeof fetch & ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  return mock as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("observed contacts", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-observed-"));
    file = join(dir, "channels", "observed-contacts.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores identifiers and a label only, in an owner-only file", () => {
    const now = Date.UTC(2026, 11, 18);
    observeContact(
      { platform: "telegram", kind: "group", chatId: "-1", userId: "42", label: "Ala" },
      now,
      file,
    );

    expect(readObservedContacts(file)).toEqual([
      {
        platform: "telegram",
        kind: "group",
        chatId: "-1",
        userId: "42",
        label: "Ala",
        lastSeen: new Date(now).toISOString(),
      },
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("drops entries older than 365 days when the file is written", () => {
    const now = Date.UTC(2026, 11, 18);
    observeContact({ platform: "discord", kind: "group", chatId: "old" }, now - OBSERVED_RETENTION_MS - DAY_MS, file);
    observeContact({ platform: "discord", kind: "group", chatId: "new" }, now, file);

    expect(readObservedContacts(file).map((contact) => contact.chatId)).toEqual(["new"]);
  });

  it("keeps the newest 500 entries, most recent first", () => {
    const now = Date.UTC(2026, 11, 18);
    for (let i = 0; i <= MAX_OBSERVED_CONTACTS; i++) {
      observeContact({ platform: "slack", kind: "group", chatId: `C${i}` }, now + i, file);
    }

    const contacts = readObservedContacts(file);
    expect(contacts).toHaveLength(MAX_OBSERVED_CONTACTS);
    expect(contacts[0].chatId).toBe(`C${MAX_OBSERVED_CONTACTS}`);
    expect(contacts.some((contact) => contact.chatId === "C0")).toBe(false);
  });

  it("replaces a Slack user ID label with the name from users.info, one lookup per ID", async () => {
    const now = Date.UTC(2026, 11, 18);
    const contact = observeContact({ platform: "slack", kind: "group", chatId: "C1", userId: "U1" }, now, file);
    expect(contact.label).toBe("U1");

    const fetchMock = fakeFetch({ ok: true, user: { profile: { display_name: "Ala" } } });
    const token = "xoxb-test";
    const first = scheduleLabelLookup(contact, () => lookupSlackUserName(token, "U1", fetchMock), file);
    const second = scheduleLabelLookup(contact, () => lookupSlackUserName(token, "U1", fetchMock), file);
    await Promise.all([first, second]);

    expect(readObservedContacts(file)[0].label).toBe("Ala");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns the groups or peers seen within the freshness window", () => {
    const now = Date.UTC(2026, 11, 18);
    observeContact({ platform: "telegram", kind: "group", chatId: "-1" }, now, file);
    observeContact({ platform: "telegram", kind: "peer", chatId: "42" }, now - 8 * DAY_MS, file);

    expect(directoryEntries("group", 7 * 86400, now, file).map((c) => c.chatId)).toEqual(["-1"]);
    expect(directoryEntries("peer", 7 * 86400, now, file)).toEqual([]);
    expect(directoryEntries("peer", 30 * 86400, now, file).map((c) => c.chatId)).toEqual(["42"]);
  });

  it("reads users.info names and gives up quietly on an error", async () => {
    expect(
      await lookupSlackUserName("xoxb-test", "U9", fakeFetch({ ok: false, error: "user_not_found" })),
    ).toBeUndefined();
  });
});
