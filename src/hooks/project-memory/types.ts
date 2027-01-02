/**
 * Project Memory Type Definitions
 * Schema version: 1.0.0
 */

import { createHash } from 'crypto';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

export interface ProjectMemory {
  version: string;
  lastScanned: number;
  projectRoot: string;
  techStack: TechStack;
  build: BuildInfo;
  conventions: CodeConventions;
  structure: ProjectStructure;
  customNotes: CustomNote[];
  directoryMap: Record<string, DirectoryInfo>;
  hotPaths: HotPath[];
  userDirectives: UserDirective[];
}

export interface TechStack {
  languages: LanguageDetection[];
  frameworks: FrameworkDetection[];
  packageManager: string | null;
  runtime: string | null;
}

export interface LanguageDetection {
  name: string;
  version: string | null;
  confidence: "high" | "medium" | "low";
  markers: string[];
}

export interface FrameworkDetection {
  name: string;
  version: string | null;
  category: "frontend" | "backend" | "fullstack" | "testing" | "build";
}

export interface BuildInfo {
  buildCommand: string | null;
  testCommand: string | null;
  lintCommand: string | null;
  devCommand: string | null;
  scripts: Record<string, string>;
}

export interface CodeConventions {
  namingStyle: string | null;
  importStyle: string | null;
  testPattern: string | null;
  fileOrganization: string | null;
}

export interface ProjectStructure {
  isMonorepo: boolean;
  workspaces: string[];
  mainDirectories: string[];
  gitBranches: GitBranchPattern | null;
}

export interface GitBranchPattern {
  defaultBranch: string;
  branchingStrategy: string | null;
}

export interface CustomNote {
  timestamp: number;
  source: "manual" | "learned";
  category: string;
  content: string;
  /** Set by the memory write guard when a write conflicts with this note */
  conflicted?: boolean;
  /** Ids of the memory items this note conflicts with */
  conflict_with?: string[];
  /**
   * Set by `omc memory consolidate` when the note was moved to a wiki page: the page file name, and the sha256 of the text that
   * was moved. While the text is that one, the note is not indexed; an edit brings it back.
   */
  moved?: { page: string; sha256: string };
}

/**
 * Whether the text of a note is the one omc memory consolidate moved to a wiki page: the sha256 the move recorded is the sha256 of the
 * note's text now. An edit after the move makes it false.
 */
export function isMovedText(note: CustomNote): boolean {
  return note.moved !== undefined && typeof note.content === 'string'
    && note.moved.sha256 === createHash('sha256').update(note.content).digest('hex');
}

/**
 * Whether a moved note is left out of the recall, the index and the session start, because it was moved to a wiki page: under
 * OMC_MEMORY=1 only, while its text is the one moved. The state of that page does not matter: a page that is replaced, merged,
 * withdrawn or deleted keeps the note out. Only undoing the move (which clears `moved`) or changing the note's text brings it back.
 * Every reader calls this one check; `root` is kept in the signature for those callers.
 */
export function isServedByPage(root: string, note: CustomNote, env: NodeJS.ProcessEnv = process.env): boolean {
  return note.moved !== undefined && typeof note.moved.page === 'string' && memorySwitch('memory', env) && isMovedText(note);
}

export interface ConfigPattern {
  file: string;
  indicates: {
    language?: string;
    packageManager?: string;
    framework?: string;
  };
}

/**
 * Directory information for project structure tracking
 */
export interface DirectoryInfo {
  path: string;
  purpose: string | null;
  fileCount: number;
  lastAccessed: number;
  keyFiles: string[];
}

/**
 * Hot path tracking for frequently accessed files/directories
 */
export interface HotPath {
  path: string;
  accessCount: number;
  lastAccessed: number;
  type: "file" | "directory";
}

/**
 * A correction of a directive proposed by the preference tuner. It waits for `omc tune confirm` or `omc tune reject`.
 */
export interface DirectiveProvisional {
  id: string;
  text: string;
  /** The later user words that the proposal rests on. */
  evidence: string;
  /** Absolute epoch milliseconds of the proposal. */
  proposedAt: number;
}

/**
 * User directive that must survive compaction
 */
export interface UserDirective {
  id?: string;
  timestamp: number;
  directive: string;
  context: string;
  source: "explicit" | "inferred";
  priority: "high" | "normal";
  /** Absolute epoch milliseconds after which the directive no longer applies. */
  expiresAt?: number;
  /** Correction waiting for review. Used in the start context only while the offline tuner is on. */
  provisional?: DirectiveProvisional;
  /** Absolute epoch ms when the user confirmed a correction. A merge compares it with `timestamp`, so a confirmed text beats an older copy. */
  confirmedAt?: number;
  /** Read-only legacy: the check position of the offline tuner is kept in its local state, per checkout. A number here is the start for a checkout with no position of its own. */
  checkedAt?: number;
  /** Corrections the user rejected. The offline tuner does not propose them again. */
  rejected?: string[];
  /** Set by the memory write guard when a write conflicts with this directive */
  conflicted?: boolean;
  /** Ids of the memory items this directive conflicts with */
  conflict_with?: string[];
}

export interface ProjectMemoryContext {
  workingDirectory?: string;
  scopeKey?: string;
  now?: number;
  /** The offline tuner is on: provisional corrections replace the directive text in the summary. */
  tunerOn?: boolean;
}
