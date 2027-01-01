export interface RecoverRecord {
  cwd?: unknown;
  transcript_path?: unknown;
  bootTime?: unknown;
  hostname?: unknown;
  permission_mode?: unknown;
  model?: unknown;
  pluginRoot?: unknown;
  configDir?: unknown;
  hostPid?: unknown;
  hostStart?: unknown;
  hostUnreadable?: unknown;
  machineIdUnreadable?: unknown;
  [key: string]: unknown;
}

export interface ProcessInfo {
  ppid: number;
  start: string;
  args: string;
}

export type ProcessLookup = (pid: number) => ProcessInfo | null;

export function recoverEnabled(env?: Record<string, string | undefined>): boolean;
export function globalStateRoot(env?: Record<string, string | undefined>): string;
export function bootTimeNow(): number;
export const BOOT_CHANGE_TOLERANCE_SECONDS: number;
export function hostnameNow(): string;
export function machineIdNow(): string;
/** Throws the first read error of a machine-id file when no file gives an id. */
export function readMachineId(): string;
export function pidNamespaceNow(): string | null;
export function isSafeSessionId(sid: unknown): sid is string;
export function sessionDir(omcRoot: string, sid: string): string;
export function recoverIndexPath(globalRoot?: string): string;
export function resumeLogPath(globalRoot?: string): string;
export function readJsonLinesFile(path: string): unknown[];
export function recoverRecordPath(omcRoot: string, sid: string): string;
export function appendJsonLine(path: string, row: unknown): void;
export function recordProject(globalRoot: string, entry: { projectRoot: string; omcRoot: string; ts: string }): void;
export function readRecoverRecord(omcRoot: string, sid: string): RecoverRecord | null;
export function turnStatePath(omcRoot: string, sid: string): string;
export function readTurnState(omcRoot: string, sid: string): 'started' | 'ended' | null;
export function recordTurnStart(omcRoot: string, sid: string): void;
export function recordTurnEnd(omcRoot: string, sid: string, endedAt?: number): void;
export function sessionDir(omcRoot: string, sid: string): string;
export function psEnvironment(env?: Record<string, string | undefined>): Record<string, string | undefined>;
export function processInfo(pid: number): ProcessInfo | null;
export function windowsProcessInfo(pid: number, timeout?: number): ProcessInfo | null;
export function windowsChainLookup(startPid: number, timeout?: number): ProcessLookup;
export function isClaudeHost(args: string): boolean;
export function hostProcess(startPid?: number, lookup?: ProcessLookup): { pid: number; start: string } | null;
export function hostAlive(record: RecoverRecord | null, lookup?: ProcessLookup): boolean | null;
export function foreignHost(record: RecoverRecord): boolean;

export interface RecoverHookData {
  cwd?: unknown;
  transcript_path?: unknown;
  permission_mode?: unknown;
  model?: unknown;
  [key: string]: unknown;
}

/** SessionStart: writes the recover record of the session. Writes no record for a team worker (an existing record keeps its files but loses its host) or without OMC_RECOVER=1. */
export function recordSessionForRecovery(args: {
  omcRoot: string;
  directory: string;
  data: RecoverHookData;
  sessionId: string;
  env?: Record<string, string | undefined>;
  lookup?: ProcessLookup;
}): void;
