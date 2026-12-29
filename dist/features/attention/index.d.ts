import { type ClaudeInvocation } from '../../platform/claude-invocation.js';
import { type AskRecord, type WishRecord } from '../../../scripts/lib/wishlist.mjs';
export type AttentionSeverity = 'high' | 'medium' | 'low';
export type AttentionKind = 'permission' | 'question' | 'worker' | 'dialog' | 'blocked' | 'decision' | 'worker-blocked' | 'interrupted';
export type AttentionSource = 'host' | 'ultragoal' | 'mission' | 'recover';
export type AttentionHostStatus = 'ok' | 'unavailable' | 'timeout';
export interface AttentionItem {
    source: AttentionSource;
    kind: AttentionKind;
    severity: AttentionSeverity;
    /** Every item waits for a person. */
    waiting_on: 'user';
    session_id: string | null;
    /** Realpath of the git common directory of the item's directory, or of the directory itself outside git. */
    location: string | null;
    started_at: string | null;
    summary: string;
    recommended_action: string;
    /** Question text from an OMC source. The host does not give one, so host items carry null. */
    operator_question: string | null;
}
/** An open wish (OMC_WISHLIST=1). Shown in its own section: it is not in the queue and notifies nothing. */
export type AttentionWish = WishRecord;
/** An open question of an agent (ask_later), listed under `asks`; it does not touch the queue. */
export type AttentionAsk = AskRecord;
export interface AttentionResult {
    host: AttentionHostStatus;
    items: AttentionItem[];
    wishes: AttentionWish[];
    asks: AttentionAsk[];
}
/** The HUD's copy of the last result, with the time it was written and the directory it was read for. */
export interface AttentionCache extends AttentionResult {
    generatedAt: string;
    cwd: string;
}
export interface CollectAttentionOptions {
    cwd: string;
    /** Keep the items of every location, not only the location of `cwd`. */
    all?: boolean;
    env?: NodeJS.ProcessEnv;
    /** Whether a notification panel is known for a session; a reply then goes into that panel. */
    hasPanel?: (sessionId: string) => boolean;
}
/** The host read gets this long; a host that takes longer is reported as `timeout`. */
export declare const HOST_READ_TIMEOUT_MS = 2000;
/** The host command, launched the way the repo launches claude on this platform (through cmd.exe on Windows). */
export declare function hostInvocation(platform?: NodeJS.Platform): ClaudeInvocation;
/** The realpath of the git common directory of `directory` (shared by all its worktrees), else the directory itself. */
export declare function locationOf(directory: string): string;
export interface SessionHostState {
    host: AttentionHostStatus;
    /** The short id `claude attach` takes, when the host lists the session as a background session. */
    attachId: string | null;
    /** Why a text reply must not go to the session now; null when it may. */
    refusal: string | null;
}
/**
 * Reads the host now for one session. A session that waits for anything a reply cannot answer (consent above all) is
 * refused, a session the host does not list is refused, and every session is refused while the host does not answer.
 */
export declare function sessionHostState(sessionId: string, env: NodeJS.ProcessEnv): Promise<SessionHostState>;
/**
 * Collects the attention queue: one host read, one read of each OMC source and of the recovery records, sorted by severity
 * and then by start time.
 * Without `all`, only the items of the location of `cwd` are kept. A host that fails is reported in `host`; the OMC
 * items are listed either way. The open wishes and the open questions of the agents (`asks`) of the project come when
 * OMC_WISHLIST=1; they do not touch the queue.
 */
export declare function collectAttention(options: CollectAttentionOptions): Promise<AttentionResult>;
/** One cache per directory (keyed by its realpath), so the HUD of a directory never shows the items of another one. */
export declare function attentionCachePath(cwd: string): string;
/**
 * Claims the refresh of the cache of `cwd` for one HUD refresh window. True when no claim was made in the last
 * ATTENTION_REFRESH_MS: each statusline render is a new process, so the claim is a stamp file next to the cache.
 */
export declare function claimAttentionRefresh(cwd: string): boolean;
/** Writes the result for the HUD. The file is replaced in one rename, so a reader never sees a partial file. */
export declare function writeAttentionCache(result: AttentionResult, cwd: string, now?: Date): AttentionCache;
export declare function readAttentionCache(cwd: string): AttentionCache | null;
/** The cache of `cwd` the HUD may show: none while OMC_ATTENTION is not 1, and none once the cache is stale. */
export declare function readAttentionForHud(env: NodeJS.ProcessEnv, cwd: string): AttentionCache | null;
