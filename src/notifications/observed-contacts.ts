/**
 * Directory of the chats and people the reply listener has seen (OMC_CHANNELS_OPS=1). The file holds
 * platform identifiers and a label, never message text. It is rewritten through a temporary file with
 * owner-only permissions, keeps the newest 500 entries and drops entries older than 365 days.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { channelStateDir } from "./channel-state.js";

export const MAX_OBSERVED_CONTACTS = 500;
export const OBSERVED_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

export type ContactPlatform = "telegram" | "discord" | "slack";

/** "group": a chat or channel. "peer": a direct conversation. */
export type ContactKind = "peer" | "group";

export interface ObservedContact {
  platform: ContactPlatform;
  kind: ContactKind;
  chatId: string;
  userId?: string;
  label: string;
  lastSeen: string;
}

export interface ContactSighting {
  platform: ContactPlatform;
  kind: ContactKind;
  chatId: string;
  userId?: string;
  /** A name the platform already gave. Without one the label is the ID until a lookup replaces it. */
  label?: string;
}

export function observedContactsPath(): string {
  return join(channelStateDir(), "observed-contacts.json");
}

export function readObservedContacts(file: string = observedContactsPath()): ObservedContact[] {
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? (parsed as ObservedContact[]) : [];
  } catch {
    return [];
  }
}

function contactKey(contact: { platform: string; chatId: string; userId?: string }): string {
  return `${contact.platform}\u0000${contact.chatId}\u0000${contact.userId ?? ""}`;
}

function writeObservedContacts(file: string, contacts: ObservedContact[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(contacts, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, file);
}

/**
 * Records a sighting. The newest entry comes first; entries older than the retention window are dropped and
 * the file keeps at most MAX_OBSERVED_CONTACTS entries. A sighting without a label keeps the known label.
 */
export function observeContact(
  sighting: ContactSighting,
  now: number = Date.now(),
  file: string = observedContactsPath(),
): ObservedContact {
  const key = contactKey(sighting);
  const kept = readObservedContacts(file).filter(
    (contact) => now - Date.parse(contact.lastSeen) <= OBSERVED_RETENTION_MS,
  );
  const previous = kept.find((contact) => contactKey(contact) === key);
  const contact: ObservedContact = {
    platform: sighting.platform,
    kind: sighting.kind,
    chatId: sighting.chatId,
    ...(sighting.userId !== undefined ? { userId: sighting.userId } : {}),
    label: sighting.label ?? previous?.label ?? sighting.userId ?? sighting.chatId,
    lastSeen: new Date(now).toISOString(),
  };
  const others = kept.filter((entry) => contactKey(entry) !== key);
  writeObservedContacts(file, [contact, ...others].slice(0, MAX_OBSERVED_CONTACTS));
  return contact;
}

const pendingLookups = new Map<string, Promise<void>>();

/**
 * Replaces the label of a contact with the name `lookup` returns. Each contact is looked up once per process;
 * the returned promise settles in the background and never throws. A failed lookup keeps the ID as label.
 */
export function scheduleLabelLookup(
  contact: ObservedContact,
  lookup: () => Promise<string | undefined>,
  file: string = observedContactsPath(),
): Promise<void> {
  const key = `${file}\u0001${contactKey(contact)}`;
  let pending = pendingLookups.get(key);
  if (!pending) {
    pending = lookup()
      .then((name) => {
        if (name) renameContact(contact, name, file);
      })
      .catch(() => {});
    pendingLookups.set(key, pending);
  }
  return pending;
}

function renameContact(contact: ObservedContact, label: string, file: string): void {
  const key = contactKey(contact);
  const contacts = readObservedContacts(file).map((entry) =>
    contactKey(entry) === key ? { ...entry, label } : entry,
  );
  writeObservedContacts(file, contacts);
}

/** Contacts of one kind seen within the last `freshSeconds`, most recent first. */
export function directoryEntries(
  kind: ContactKind,
  freshSeconds: number,
  now: number = Date.now(),
  file: string = observedContactsPath(),
): ObservedContact[] {
  const since = now - freshSeconds * 1000;
  return readObservedContacts(file).filter(
    (contact) => contact.kind === kind && Date.parse(contact.lastSeen) >= since,
  );
}

/** Display name of a Slack user from users.info, or undefined when Slack gives none. Throws on transport errors. */
export async function lookupSlackUserName(
  botToken: string,
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const response = await fetchImpl(
    `https://slack.com/api/users.info?user=${encodeURIComponent(userId)}`,
    {
      headers: { Authorization: `Bearer ${botToken}` },
      signal: AbortSignal.timeout(5000),
    },
  );
  const body = (await response.json()) as {
    ok?: boolean;
    user?: { profile?: { display_name?: string }; real_name?: string; name?: string };
  };
  if (body.ok !== true || !body.user) return undefined;
  return body.user.profile?.display_name || body.user.real_name || body.user.name || undefined;
}
