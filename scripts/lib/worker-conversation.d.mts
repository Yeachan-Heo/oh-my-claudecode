/** The Claude conversation of a team worker, recorded at SessionStart (worker-conversation.mjs). */

export interface RecordWorkerConversationOptions {
  /**
   * The SessionStart input; session_id, transcript_path, cwd, directory and source are read. A source of "clear" (a /clear) starts a
   * new session of the same launch and replaces any record; other sources keep a record another host of the same launch wrote.
   */
  data: Readonly<Record<string, unknown>> | null | undefined;
  env?: NodeJS.ProcessEnv;
  /** The host process that runs the session. */
  hostPid: number;
  /** Milliseconds since the epoch, for recorded_at. */
  now?: number;
}

/**
 * Writes {OMC_TEAM_STATE_ROOT}/workers/<worker>/provider-session.json for the team worker named by OMC_TEAM_WORKER. Returns true when
 * the record was written. Returns false, writes nothing, and never throws, when this is not a team worker, the worker directory does
 * not exist, the session id is malformed, or another host of the same launch holds the record (a source of "clear" does not stop
 * the write).
 */
export function recordWorkerConversation(options: RecordWorkerConversationOptions): boolean;
