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
  /** Root-level package manager files found among the files. */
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
  /** Project file paths relative to the project root. */
  files?: readonly string[];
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

/** The stored mode. A missing, unreadable or unknown file reads as auto. */
export function readWorkContextMode(omcRoot: string): WorkContextMode;

/** Store the mode atomically. Throws when the mode is unknown or the file cannot be written. */
export function writeWorkContextMode(omcRoot: string, mode: WorkContextMode): void;
