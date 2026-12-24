export declare const TEMP_CLEANUP_ENV: 'OMC_TEMP_CLEANUP';
export declare const TEMP_TRACKED_FILE: 'temp-tracked.json';
export declare const TEMP_CLEANUP_LOG: 'temp-cleanup.log';
export declare const TEMP_CLEANUP_MAX_PER_RUN: number;
export declare const TEMP_MAX_AGE_DAYS: number;

export type TempCategory = 'test' | 'temp';

export interface TempEntry {
  path: string;
  inode: number;
  size: number;
  category: TempCategory;
  trackedAt: string;
  sessionId: string;
  // The temp folder the file was classified under when tracked; absent on rows written before it was recorded.
  tmpRoot?: string;
  // Set when the caller named the category (`omc tmp track`), which then replaces the file-name rule.
  namedCategory?: true;
  dev?: number;
  birthtimeMs?: number;
  mtimeMs?: number;
  // The tag of the call whose PreToolUse marked the row (see markTempRewrite); absent when no call is pending.
  rewriteTag?: string;
}

export interface TempTrackedFile {
  sessionId: string;
  endedAt: string | null;
  entries: TempEntry[];
}

export declare function tempCleanupMode(env?: NodeJS.ProcessEnv): 'off' | 'track' | 'clean';

export declare function classifyTempFile(
  filePath: string,
  options?: { tmpRoot?: string; scratchpadDir?: string; projectDir?: string },
): { category: TempCategory; path: string; inode: number; size: number } | null;

export declare function tempPathsOfToolCall(toolName: string, toolInput: unknown, toolResponse: unknown): string[];

export declare function trackToolCallTempFiles(options: {
  stateDir: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  toolResponse: unknown;
  toolUseId?: string;
  scratchpadDir?: string;
  projectDir?: string;
  now?: Date;
}): void;

export declare function readTempTracked(file: string): TempTrackedFile;

export declare function writeTempTracked(file: string, data: { endedAt?: string | null; entries: TempEntry[] }): void;

export declare function recordTempFile(options: {
  stateDir: string;
  sessionId: string;
  filePath: string;
  tmpRoot?: string;
  scratchpadDir?: string;
  projectDir?: string;
  category?: string;
  now?: Date;
}): { ok: true; added: boolean; refreshed: boolean; path: string } | { ok: false; rule: string };

export declare function trackTempFile(options: {
  stateDir: string;
  sessionId: string;
  filePath: string;
  tmpRoot?: string;
  scratchpadDir?: string;
  projectDir?: string;
  now?: Date;
}): boolean;

export declare function listDeepCandidates(options: {
  stateDir: string;
  tmpRoot?: string;
  now?: Date;
}): { dirs: string[]; files: string[] };

export declare function deleteDeepCandidates(options: {
  stateDir: string;
  dirs: string[];
  files: string[];
  now?: Date;
}): string[];

export declare function listTempTracked(stateDir: string): Array<TempEntry>;

export declare function sweepTempCleanup(options: {
  stateDir: string;
  endingSessionId?: string;
  now?: Date;
  dryRun?: boolean;
  max?: number;
  tmpRoot?: string;
}): { deleted: string[]; candidates: string[] };

export declare function forgetTempPath(options: { stateDir: string; filePath: string }): number;

export declare function listDeepCandidates(options: { stateDir: string; tmpRoot?: string; now?: Date }): {
  dirs: string[];
  files: string[];
};

export declare function previewDeepCandidates(options: { stateDir: string; tmpRoot?: string; now?: Date }): {
  dirs: string[];
  files: string[];
};

export declare function deleteDeepCandidates(options: {
  stateDir: string;
  dirs: string[];
  files: string[];
  now?: Date;
}): string[];
export declare function markTempRewrite(options: {
  stateDir: string;
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  toolUseId?: string;
}): void;
