export declare const GUARDED_MODES: readonly string[];

export interface UnattendedRun {
  mode: string;
  startedAt: string | null;
}

export interface LiveRunCandidate {
  mode: string;
  session_id: string | null;
  startedAt: string | null;
  source: string;
}

export declare function lastToolCallAt(stateRoot: string, sessionId: string | null | undefined): number | null;

export declare function noteToolCall(stateRoot: string, sessionId: string | null | undefined, now?: number): void;

export declare function unattendedRuns(
  stateRoot: string,
  sessionId: string | null | undefined,
  now?: number,
  toolAt?: number | null,
): UnattendedRun[];

export declare function activeUnattendedRun(
  stateRoot: string,
  sessionId: string | null | undefined,
  now?: number,
): Promise<UnattendedRun | null>;

export declare function activeUnattendedMode(stateRoot: string, sessionId: string | null | undefined): Promise<string | null>;

export declare function liveRunCandidates(stateRoot: string, now?: number): LiveRunCandidate[];
