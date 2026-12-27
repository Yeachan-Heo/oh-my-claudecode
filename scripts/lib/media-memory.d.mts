/** A media file as recognised from its first bytes; see media-memory.mjs. */
export interface MediaRecognized {
  kind: 'image' | 'audio' | 'video';
  mime: string;
  width: number | null;
  height: number | null;
  name: string;
  canonicalPath: string;
  sha256: string;
  bytes: number;
}

/** One stored entry of a session. Only metadata entries carry `metadata`. */
export interface MediaEntry {
  entryId: string;
  seq: number;
  fileId: string;
  fileVersionId: string;
  sha256: string;
  kind: string;
  text: string;
  coverage: 'complete' | 'unavailable';
  producer: string;
  name: string;
  metadata?: { mediaKind: string; mime: string; width: number | null; height: number | null; bytes: number };
}

/** Speech-to-text of one audio file: the text of its recognized speech. */
export type Transcribe = (audioPath: string, options: { timeoutMs?: number }) => Promise<{ text: string }>;

/** The model selection of the recall selector over a pool of candidates; see src/hooks/memory-recall/selector.ts. */
export type Selection = { ok: true; ids: string[] } | { ok: false; reason: string };
export type Select = (
  question: string,
  pool: Array<{ id: string; title: string; text: string; sha256: string }>,
  options: { timeoutMs: number },
) => Promise<Selection>;

/** The store directory of one session under the omc root. */
export function mediaStoreDir(omcRoot: string, sessionId: string): string;

/** All entries of a session, in publish order. */
export function readMediaEntries(dir: string): MediaEntry[];

/** The media type of a file, or null for a file that is not media. */
export function recognizeMediaFile(filePath: string): MediaRecognized | null;

/** FileRecognized: records the metadata of one file version. */
export function recordFileRecognized(dir: string, rec: MediaRecognized): { entry: MediaEntry; created: boolean };

/** The answer for one handle of this session. */
export function recallMedia(args: {
  dir: string;
  handle: string;
  includeHistory?: boolean;
}): { ok: true; text: string } | { ok: false; error: string };

/** One media file end to end: FileRecognized, then the policies of its kind, then the side read when asked. */
export function addMediaFile(args: {
  omcRoot: string;
  sessionId: string;
  filePath: string;
  loadDeps?: () => Promise<{ transcribe?: Transcribe | null; select?: Select | null }>;
  side?: boolean;
  deadline?: number;
}): Promise<
  | { recognized: false; refused?: true }
  | {
      recognized: true;
      rec: MediaRecognized;
      created: boolean;
      entry: MediaEntry;
      policy: { ok: true; published: number } | { ok: false; error: string };
      related: { ok: true; handles: string[] } | { ok: false; reason: string } | null;
    }
>;

/** The side selection over the entries of other files; only ids that are stored can come back. */
export function selectRelated(args: {
  dir: string;
  file: { fileId: string; name: string };
  select: Select | null;
  timeoutMs?: number;
}): Promise<Selection | { ok: false; reason: 'selector-unavailable' | 'no-time-left' }>;

/** The dist/ folder of the package that holds startDir. */
export function mediaDistRootOf(startDir: string): string;

/** The store a recall goes to: the named session, the caller's own, or the one other session that holds the handle. */
export function locateMediaSession(args: {
  omcRoot: string;
  handle: string;
  session?: string;
  ownSession?: string;
}): { dir: string } | { error: string };

/** The speech and selector functions of the built product, or null for each one that is not there. */
export function loadMediaDeps(env?: NodeJS.ProcessEnv, moduleDir?: string): Promise<{
  transcribe: Transcribe | null;
  select: Select | null;
}>;
