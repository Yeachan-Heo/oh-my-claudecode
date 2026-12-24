/**
 * Types of scripts/lib/work-context.mjs. The shapes follow the code there.
 */

/** The work context of a task: code work or document work. */
export type WorkContext = 'dev' | 'knowledge';

/** The stored or passed mode: a fixed context, or auto to decide from the prompt and the files. */
export type WorkContextMode = WorkContext | 'auto';

export type WorkContextConfidence = 'high' | 'medium' | 'low';

/** What the decision read. explicit_override is true when a dev or knowledge mode was passed or stored. */
export interface WorkContextSignals {
  explicit_override: boolean;
  /** The distinct words of the prompt that match a knowledge term. */
  knowledge_terms: string[];
  /** The distinct words of the prompt that match a dev term. */
  dev_terms: string[];
  /** False when the project files were not listed: an explicit mode, or a prompt that decided on its own. */
  files_scanned: boolean;
  /** Root-level package manager files found among the files (none when the files were not listed). */
  manifests: string[];
  doc_files: number;
  code_files: number;
}

export interface WorkContextResult {
  context: WorkContext;
  confidence: WorkContextConfidence;
  signals: WorkContextSignals;
}

export interface DetectWorkContextInput {
  /** The prompt text. Matching ignores case. */
  prompt?: string;
  /**
   * Project file paths relative to the project root, or a function that returns them. The function is called only when
   * the files can decide: no explicit mode, and the prompt terms tie.
   */
  files?: readonly string[] | (() => readonly string[]);
  /** The stored mode. */
  state?: WorkContextMode;
  /** A mode from the caller; it wins over state when it is dev or knowledge. */
  override?: WorkContextMode;
}

/**
 * Decide the work context. Pure: it reads nothing from disk.
 * A dev or knowledge override gives high confidence. Otherwise the prompt terms decide, then the files, and dev is the default.
 * Confidence is high at a lead of 3 or more indicators, medium at 2, and low below.
 */
export function detectWorkContext(input?: DetectWorkContextInput): WorkContextResult;

/** The state file of the stored mode: <omcRoot>/state/work-context.json. */
export function workContextStatePath(omcRoot: string): string;

/** The stored mode. A missing, unreadable, non-regular or unknown file reads as auto. */
export function readWorkContextMode(omcRoot: string): WorkContextMode;

/** Store the mode atomically. Throws when the mode is unknown or the file cannot be written. */
export function writeWorkContextMode(omcRoot: string, mode: WorkContextMode): void;

/** The hook note for knowledge work, without its trailing blank line. At most 520 bytes. */
export const KNOWLEDGE_WORK_NOTE: string;

/** The word stems that mark knowledge work and dev work; each stem matches at the start of a word. */
export const KNOWLEDGE_TERMS: readonly string[];
export const DEV_TERMS: readonly string[];

/**
 * Project file paths relative to the project root, with forward slashes. Breadth first, so root files come first; two
 * directory levels at most; at most `limit` files and 200 directories read and scheduled. Dot directories and node_modules
 * are skipped. A directory that cannot be read contributes nothing.
 */
export function scanProjectFiles(directory: string, limit?: number): string[];

/**
 * The project root a scan starts from: the nearest git root, then the nearest workspace marker (only when no git root
 * holds the directory), then the directory itself. The search stops before home.
 */
export function projectScanDirectory(directory: string): string;

export interface WorkContextSeenPaths {
  readonly readPath: string;
  readonly writePath: string;
}

export interface WorkContextNote {
  readonly text: string;
  commit(): void;
}

/**
 * The hook note for this prompt with its trailing blank line, or text '' when none is due: the result is knowledge
 * with high or medium confidence, and the session has not had the note since the context last changed. paths is the
 * session state pair from resolveSessionStatePathsForHook ({ readPath, writePath }), or null when the session id is
 * missing or invalid; without paths nothing is recorded. The knowledge sentinel is written only by commit(), so the
 * caller emits the note before persisting it. A low-confidence result leaves the record unchanged.
 */
export function workContextNoteFor(paths: WorkContextSeenPaths | null, result: WorkContextResult): WorkContextNote;

/** A stage hint: the skill that fits the stage of a plain prompt, and its one-line note of at most 160 bytes. */
export interface StageSuggestion {
  skill: string;
  note: string;
}

/** The skill that fits the stage of a plain prompt in the given work context, or null when no rule matches. */
export function suggestStageSkill(input: { prompt?: string; context: WorkContext }): StageSuggestion | null;

/**
 * The stage hint with its trailing blank line, or '' when none is due. Each skill is hinted once per state file, so once
 * per session when statePath is the session's stage-hints state file. A read or write error gives ''.
 */
export function stageHintNoteFor(statePath: string, input: { prompt?: string; context: WorkContext }): string;
