export declare const PUBLISH_SINK_NAMES: readonly ["obsidian", "gbrain", "notion"];
export type PublishSinkName = (typeof PUBLISH_SINK_NAMES)[number];
/** Entries kept on disk per project. Past this the oldest entry is dropped and the drop is logged. */
export declare const PUBLISH_QUEUE_MAX = 1000;
/** The sources prefix of a wiki page imported from gbrain: `import:gbrain:<digest>` (src/features/memory-bundle/gbrain-import.ts). */
export declare const GBRAIN_IMPORT_SOURCE_PREFIX = "import:gbrain:";
export interface PublishEntry {
    /** Absolute root of the project the item belongs to. */
    project: string;
    /** Key of the item in its project: a wiki filename such as `auth.md`, or `note-<digest>` for a project note. */
    key: string;
    kind: 'wiki' | 'note';
    title: string;
    /** The Markdown body, without frontmatter. */
    body: string;
    tags: string[];
    sources: string[];
    /** ISO time the item was stored. */
    created: string;
    /** Sinks that still have to receive the entry. */
    sinks: PublishSinkName[];
    /** The Notion page this entry is writing: set once its first block batch is due, cleared when every block is in (see notion.ts). */
    notionPage?: string;
}
/** Whether publishing is on for a project: `OMC_MEMORY_PUBLISH=1` and the project is not in `OMC_MEMORY_PUBLISH_EXCLUDE` (a path or a name). */
export declare function publishEnabled(project: string, env?: NodeJS.ProcessEnv): boolean;
/** The sinks whose own switch is on. */
export declare function enabledSinks(env?: NodeJS.ProcessEnv): PublishSinkName[];
/** The project part of a sink key, folder or slug: the project name plus 8 hex digits of its full path, so two projects with one name stay apart. */
export declare function projectSegment(project: string): string;
export declare function publishQueueDir(project: string): string;
/** The queue file names of a project, oldest first. */
export declare function listPublishQueue(project: string): string[];
/** The entry in one queue file, or null when the file is not an entry. */
export declare function readPublishEntry(dir: string, name: string): PublishEntry | null;
/**
 * The sinks an entry goes to. A page imported from gbrain is not sent back to gbrain, the brain it came from; the other sinks still
 * receive it.
 */
export declare function sinksFor(entry: Pick<PublishEntry, 'sources'>, sinks: PublishSinkName[]): PublishSinkName[];
/**
 * Queues entries for the sinks that are switched on. Nothing is written when publishing is off, the project is excluded or no sink
 * is on. A failed queue write is logged and never reaches the caller: the page or note is already stored.
 */
export declare function enqueuePublish(project: string, entries: Omit<PublishEntry, 'sinks'>[], env?: NodeJS.ProcessEnv): void;
export interface ProjectNote {
    timestamp: number;
    source: string;
    category: string;
    content: string;
}
/** The key of a project note: a digest of the note, so the same note always gets the same key. */
export declare function projectNoteKey(note: ProjectNote): string;
/** A project note as the publish queue sees it. */
export declare function projectNoteEntry(project: string, note: ProjectNote): Omit<PublishEntry, 'sinks'>;
