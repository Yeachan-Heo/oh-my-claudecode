/**
 * Remote event spool of the tool-call capture (OMC_MEMORY_REMOTE_INGEST=1, with OMC_MEMORY_REMOTE_URL and the name of the
 * environment variable that holds the key in OMC_MEMORY_REMOTE_KEY_ENV). Each captured tool call is written as one envelope
 * line, after the private blocks are removed and the secrets are masked. The line first goes to a file of its own in the
 * inbox, which needs no lock. The holder of the spool lock then merges the inbox into spool.jsonl and sends the spool, oldest
 * first, in batches, to POST /api/hooks/ingest. Only the lock holder sends, so parallel hooks neither lose nor repeat an
 * envelope; an envelope that finds the lock taken waits in the inbox for the next call. Nothing is sent or written for an
 * off-record session. A failed send keeps the spool for the next call; the capture never fails.
 *
 * Source of the request shape and the answers (202 removes the batch, 413 splits it, 400 and 422 split it down to
 * single envelopes, 429 waits Retry-After): claude-mem (Apache-2.0), cowork/PRO-ENDPOINT-SPEC.md, section 1.
 */
/** Each payload field, in bytes, after the masking. */
export declare const FIELD_BYTES: number;
/** One envelope, in bytes. A larger envelope is dropped with a row. The request body limit of the service is 256 KB. */
export declare const ENVELOPE_BYTES: number;
export interface RemoteIngestConfig {
    /** Origin of the service (scheme, host, port). */
    origin: string;
    /** The key, read from the environment variable that OMC_MEMORY_REMOTE_KEY_ENV names. Never logged. */
    key: string;
}
/** The remote spool configuration, or null when it is off, invalid, or has no key. */
export declare function loadRemoteIngestConfig(env?: NodeJS.ProcessEnv): RemoteIngestConfig | null;
/** One envelope of the spool: the platform, the event, the project, the session and the sanitized payload. */
export interface RemoteEnvelope {
    v: 1;
    platform: 'claude';
    event: 'observation';
    project: string;
    session_id: string;
    ts: number;
    payload: {
        session_id: string;
        cwd: string;
        tool_name: string;
        tool_use_id: string | null;
        tool_input: string;
        tool_response: string;
    };
}
/** The envelope of one hook payload, or null for a payload without a tool name or a session. */
export declare function remoteEnvelopeOf(payload: unknown, root: string, now: number, literals?: readonly string[]): RemoteEnvelope | null;
/** The spool file of a project: <state>/state/memory-remote/spool.jsonl. */
export declare function remoteSpoolPath(root: string): string;
/**
 * Sends the spool, oldest first, in batches, while the budget left holds the next batch (MIN_NEXT_BATCH_MS). An accepted envelope
 * leaves the spool, and so does a refused one (settle). Three refusals in a row with no envelope accepted between them stop the
 * send: they stay at the head of the spool, the next calls start after them, and nothing is sent before the pause ends. A wait
 * from a 429 answer is kept in the state file the same way. Nothing is sent with disableExternalLLM, or while the secret store
 * cannot be read; off-record sessions and the masking are applied to the spool before the send (gateSpool). Caller holds the
 * spool lock.
 */
export declare function flushRemoteSpool(root: string, config: RemoteIngestConfig, now: number, fetchImpl: typeof fetch, deadline: number, env?: NodeJS.ProcessEnv): Promise<void>;
/**
 * One captured tool call: queued in the inbox, then sent as far as the capture budget allows by the holder of the spool lock.
 * Off-record sessions, disableExternalLLM, a call whose secrets cannot be masked and an envelope over ENVELOPE_BYTES write no
 * envelope. Never throws.
 */
export declare function captureRemoteEvent(input: {
    payload: unknown;
    root: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
    fetchImpl?: typeof fetch;
}): Promise<void>;
