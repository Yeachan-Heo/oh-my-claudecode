/** A host tool answer: text content, or an error. */
export interface CheckpointToolAnswer {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** The host API the checkpoint code reads and writes; only the members it uses. */
export interface CheckpointHost {
  env: { get(name: string): Promise<string | undefined> };
  session: {
    id(): Promise<string>;
    cwd(): Promise<string>;
    messages(): Promise<CheckpointRow[]>;
  };
  store: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
  };
  fs: {
    write(path: string, text: string): Promise<unknown>;
    remove(path: string): Promise<unknown>;
  };
  tool: { register(spec: unknown): Promise<unknown> };
}

/** A conversation row as the module reads it: calls on an assistant row, results on a user row. */
export interface CheckpointRow {
  role: 'user' | 'assistant';
  text?: string;
  toolUses?: { tool_use_id: string; tool: string; input?: Record<string, unknown> }[];
  toolResults?: { tool_use_id: string; text?: string; isError?: boolean }[];
}

export declare const CHECKPOINT_TOOL: string;
export declare const REWIND_TOOL: string;
export declare const STOP_BLOCK_LIMIT: number;

export declare function checkpointFilePath(stateDir: string, sessionId: string): string;
export declare function checkpointFileIn(directory: string, sessionId: string): Promise<string>;
export declare function clearState(host: CheckpointHost, sessionId: string): Promise<void>;
export declare function registerCheckpointTools(host: CheckpointHost): Promise<boolean>;
export declare function checkpointCall(
  host: CheckpointHost,
  e: { goal?: unknown },
  next: (e: unknown) => unknown,
): Promise<CheckpointToolAnswer | unknown>;
export declare function rewindCall(
  host: CheckpointHost,
  e: { report?: unknown },
  next: (e: unknown) => unknown,
): Promise<CheckpointToolAnswer | unknown>;
export declare function rewindDue(host: CheckpointHost): Promise<boolean>;
export declare function collapseRewind(
  messages: CheckpointRow[],
  state: { goal: string; report: string },
): CheckpointRow[];
export declare function rewindCompact(
  host: CheckpointHost,
  e: { messages?: CheckpointRow[] },
): Promise<{ messages: CheckpointRow[] } | undefined>;
export declare function checkpointStopReason(path: string): string | undefined;
export declare function checkpointReminder(path: string): string;
export declare function openCheckpoint(messages: CheckpointRow[]): { goal: string } | undefined;
export declare function restoreCheckpoint(host: CheckpointHost): Promise<void>;
