/** The Claude conversation of a team worker, recorded at SessionStart (worker-conversation.mjs). */

export interface RecordWorkerConversationOptions {
  /** The SessionStart input; only session_id, transcript_path, cwd and directory are read. */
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
 * not exist, the session id is malformed, or another host of the same launch holds the record.
 */
export function recordWorkerConversation(options: RecordWorkerConversationOptions): boolean;
