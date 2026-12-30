import type { PublishEntry, PublishSinkName } from './queue.js';
/** Whether this session, or a session an item names as its source, is off-record (`OMC_OFF_RECORD=1` and its marker). */
export declare function publishOffRecord(sources?: readonly string[], env?: NodeJS.ProcessEnv): boolean;
/** The security policy that keeps data on this machine (`disableExternalLLM`) leaves only the local Obsidian vault. */
export declare function allowedSinks(project: string, sinks: PublishSinkName[]): PublishSinkName[];
type OutwardText = Pick<PublishEntry, 'title' | 'body' | 'tags' | 'sources'>;
/**
 * The item as it may leave: stored secrets, private blocks and secret shapes masked. Null when it must not leave: an off-record
 * session, a secret store that cannot be read, a secret in the title (the item's file name is made from it), or, with
 * `OMC_PUBLIC_BOUNDARY=1`, a public boundary finding or rules that cannot be read.
 */
export declare function outwardEntry<T extends OutwardText>(project: string, entry: T, env?: NodeJS.ProcessEnv): T | null;
export {};
