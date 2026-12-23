import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripControl } from './detect.js';
import type { AiCommentDelivery } from './watch.js';

/** One inbox file per AI comment batch. The channel server reads these files. */
export interface ChannelInboxEntry {
  content: string;
  meta: Record<string, string>;
}

export function channelInboxDir(omcRoot: string): string {
  return join(omcRoot, 'state', 'channel-inbox');
}

/**
 * Writes one inbox entry. The file is written under a temporary name and
 * renamed, so the channel server never reads a partial file.
 */
export function writeChannelInboxEntry(omcRoot: string, entry: ChannelInboxEntry): string {
  const dir = channelInboxDir(omcRoot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${Date.now()}-${randomUUID()}.json`;
  const temporary = join(dir, `.${name}.tmp`);
  writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600 });
  renameSync(temporary, join(dir, name));
  return join(dir, name);
}

/**
 * Channel sink for `omc watch comments --sink channel`. The meta says whether the comment is on a line the user changed (`uncommitted`) or on a
 * line a commit holds (`committed`, sent only with --include-committed). A failed write throws, so the watcher reports it and keeps the comment unsent.
 */
export function deliverToChannelInbox(omcRoot: string, delivery: AiCommentDelivery): boolean {
  writeChannelInboxEntry(omcRoot, {
    content: delivery.prompt,
    meta: {
      kind: delivery.trigger.kind,
      file: stripControl(delivery.trigger.file),
      line: String(delivery.trigger.line),
      origin: delivery.origin,
    },
  });
  return true;
}
