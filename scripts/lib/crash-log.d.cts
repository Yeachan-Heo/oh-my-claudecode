export type CrashComponent = 'hook' | 'mcp' | 'cli';

export interface CrashEntry {
  component?: CrashComponent;
  hook?: string;
  kind: 'exit-nonzero' | 'timeout' | 'uncaught';
  exitCode?: number | null;
  message?: string;
  stack?: string;
  sessionId?: string;
}

export interface CrashRow {
  ts: string;
  component: string;
  hook: string;
  kind: string;
  exit_code: number | null;
  version: string;
  node: string;
  platform: string;
  signature: string;
  message: string;
}

export declare function crashLogEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function crashLogDir(env?: NodeJS.ProcessEnv): string;
export declare function crashSignature(input: { kind: string; hook?: string; exitCode?: number | null; stack?: string }): string;
export declare function normalizeFrame(line: string): string;
export declare function packageRepository(): string | undefined;
export declare function packageVersion(): string;
export declare function groupCrashRows(rows: CrashRow[], index?: Record<string, { issue_url?: string }>): CrashGroup[];
export declare function crashReportBody(group: CrashGroup, rows: CrashRow[]): string;
export interface CrashGroup {
  signature: string;
  count: number;
  first: string;
  last: string;
  hook: string;
  kind: string;
  message: string;
  reported: boolean;
  issue_url?: string;
}
export declare function readCrashRows(dir: string): CrashRow[];
export declare function readCrashIndex(dir: string): Record<string, { issue_url?: string } & Record<string, unknown>>;
export declare function writeCrashIndex(dir: string, index: Record<string, unknown>): void;
export declare function crashNudgeMessage(env?: NodeJS.ProcessEnv, now?: number): string | undefined;
export declare function recordCrash(entry: CrashEntry, env?: NodeJS.ProcessEnv): CrashRow | undefined;
export declare function installCrashHandlers(component: CrashComponent, env?: NodeJS.ProcessEnv): boolean;
