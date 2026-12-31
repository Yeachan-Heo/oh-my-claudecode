/**
 * `readConnectorPlatforms`: a Telegram chat id written as a JSON number is read as text, so the reply filter that compares
 * text still matches the replies and button presses of that chat.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { telegramRecord } from "../../relay/sources.js";
import { readConnectorPlatforms } from "../commands/relay.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-numeric-chat-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function platformsFile(telegram: Record<string, unknown>): string {
  const file = join(dir, "platforms.json");
  writeFileSync(file, JSON.stringify({ telegram: { enabled: true, botToken: ["123", "abc"].join(":"), ...telegram } }));
  chmodSync(file, 0o600);
  return file;
}

describe("readConnectorPlatforms chat id", () => {
  it("reads a numeric telegram chatId as its text form", () => {
    expect(readConnectorPlatforms(platformsFile({ chatId: 42 })).telegram?.chatId).toBe("42");
  });

  it("matches a reply from the numeric chat once the id is read as text", () => {
    const { telegram } = readConnectorPlatforms(platformsFile({ chatId: -100123 }));
    const update = {
      update_id: 1,
      message: { message_id: 5, chat: { id: -100123 }, from: { id: 7, username: "alice" }, text: "yes", reply_to_message: { message_id: 77 } },
    };
    expect(telegramRecord(update, telegram!.chatId)).toMatchObject({ platform: "telegram", chat: "-100123", reply_to_message_id: "77" });
  });
});
