/** Types of public-boundary.mjs (the TypeScript sources import it). */

export interface PublicBoundarySettings {
  /** Organization-marker regular expressions. */
  orgMarkers: string[];
  /** Regular expressions of documentation URLs that are not private. */
  allowPrivateDocUrls: string[];
  /** Address patterns (`*` for any run); empty means every remote. */
  publicRemotes: string[];
  /** Regular expressions of private paths from the external rules file; empty unless the lock is on. */
  privatePaths: string[];
}

export interface NumberedLine {
  number: number;
  text: string;
}

export interface BoundaryHit {
  line: number;
  category: string;
  reason: string;
}

/** The `publicBoundary` section of a configuration file. Throws when the file or the section is invalid. */
export function readPublicBoundarySettings(configPath: string): PublicBoundarySettings;

/** The rules of the boundary: the section plus, while the lock is on, the external rules file. Throws when a file is invalid. */
export function loadPublicBoundaryRules(call: {
  configPath: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): PublicBoundarySettings;

/** True when the rules lock is on (OMC_PUBLIC_BOUNDARY_LOCK=1). */
export function lockOn(env?: NodeJS.ProcessEnv): boolean;

/** The external rules file named by OMC_PUBLIC_BOUNDARY_CONFIG while the lock is on, else null. */
export function externalRulesPath(env?: NodeJS.ProcessEnv): string | null;

/** The owner of the rules (public-safe-text.mjs), which no tool call may change under the lock. */
export const PUBLIC_SAFE_TEXT_PATH: string;
export const PUBLIC_BOUNDARY_RULES_STATE: string;
export const PUBLIC_BOUNDARY_RULES_FILE: string;

/** The snapshot file of the session, or null when there is no session id. */
export function publicBoundarySnapshotPath(directory: string, sessionId: string | undefined): Promise<string | null>;

/** The fingerprint of the rules: the external rules file, the section and the owner of the rules. */
export function rulesFingerprint(call: { configPath: string; env?: NodeJS.ProcessEnv }): object;

/** SessionStart under the lock: takes the rules of the session into its snapshot. Does nothing while the lock is off. */
export function snapshotPublicBoundaryRules(call: {
  directory: string;
  sessionId: string | undefined;
  configPath: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void>;

/** `omc public-check --accept-rules`: takes the current rules into every session snapshot. Returns the number written. */
export function acceptPublicBoundaryRules(call: {
  directory: string;
  configPath: string;
  env?: NodeJS.ProcessEnv;
}): Promise<number>;

/** The denial reason of the rules lock, or null when the call may go on to publicBoundaryDenial. */
export function publicBoundaryLockDenial(call: {
  toolName: string;
  toolInput: Record<string, unknown>;
  data: Record<string, unknown>;
  cwd: string;
  configPath: string;
  env?: NodeJS.ProcessEnv;
  snapshotPath: string | null;
}): string | null;

/** The added lines of a zero-context unified diff, per new path. */
export function addedLinesByFile(diff: string): Map<string, NumberedLine[]>;

/** The hits of numbered lines scanned as one text, each mapped to its line. The matched text is not returned. */
export function scanLines(lines: NumberedLine[], settings: PublicBoundarySettings): BoundaryHit[];

export function publicBoundaryDenial(call: {
  toolName: string;
  toolInput: Record<string, unknown>;
  commands?: string[];
  cwd: string;
  configPath: string;
  env?: NodeJS.ProcessEnv;
}): string | null;
