import type { AiCommentDelivery } from './watch.js';
/** One inbox file per AI comment batch. The channel server reads these files. */
export interface ChannelInboxEntry {
    content: string;
    meta: Record<string, string>;
}
export declare function channelInboxDir(omcRoot: string): string;
/**
 * Writes one inbox entry. The file is written under a temporary name and
 * renamed, so the channel server never reads a partial file.
 */
export declare function writeChannelInboxEntry(omcRoot: string, entry: ChannelInboxEntry): string;
/**
 * Channel sink for `omc watch comments --sink channel`. The meta says whether the comment is on a line the user changed (`uncommitted`) or on a
 * line a commit holds (`committed`, sent only with --include-committed). A failed write throws, so the watcher reports it and keeps the comment unsent.
 */
export declare function deliverToChannelInbox(omcRoot: string, delivery: AiCommentDelivery): boolean;
