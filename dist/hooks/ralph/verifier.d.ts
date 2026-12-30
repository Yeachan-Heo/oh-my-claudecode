/**
 * Ralph Verifier
 *
 * Adds architect verification to ralph completion claims.
 * When ralph claims completion, an architect verification phase is triggered.
 *
 * Flow:
 * 1. Ralph claims task is complete
 * 2. System enters verification mode
 * 3. Architect agent is invoked to verify the work
 * 4. If architect approves -> truly complete, use /oh-my-claudecode:cancel to exit
 * 5. If architect finds flaws -> continue ralph with architect feedback
 */
import { type UserStory } from './prd.js';
import type { RalphCriticMode } from './loop.js';
export interface VerificationState {
    /** Whether verification is pending */
    pending: boolean;
    /** The completion claim that triggered verification */
    completion_claim: string;
    /** Number of verification attempts */
    verification_attempts: number;
    /** Max verification attempts before force-accepting */
    max_verification_attempts: number;
    /** Architect feedback from last verification */
    architect_feedback?: string;
    /** Whether architect approved */
    architect_approved?: boolean;
    /** Timestamp of verification request */
    requested_at: string;
    /** Original ralph task */
    original_task: string;
    /** Whether this verification is gating a single story or full completion */
    verification_scope?: 'story' | 'completion';
    /** Story under review when verification_scope === 'story' */
    story_id?: string;
    /** Reviewer mode to use for verification */
    critic_mode?: RalphCriticMode;
    /** Unique request id used to correlate approvals to the current verification attempt */
    request_id?: string;
    /** Keys of the rejections already counted as attempts of this request, so one rejection costs one attempt. */
    counted_rejections?: string[];
    /** Canonical criteria revision submitted to the reviewer for a story. */
    criteria_revision?: string;
}
/**
 * Read verification state
 * @param sessionId - When provided, reads from session-scoped path only (no legacy fallback)
 */
export declare function readVerificationState(directory: string, sessionId?: string): VerificationState | null;
/**
 * Write verification state
 */
export declare function writeVerificationState(directory: string, state: VerificationState, sessionId?: string): boolean;
/**
 * Clear verification state
 * @param sessionId - When provided, clears session-scoped state only
 */
export declare function clearVerificationState(directory: string, sessionId?: string): boolean;
/** Clear only the verification request whose approval was consumed. */
export declare function consumeVerificationRequest(directory: string, requestId: string | undefined, sessionId?: string): boolean;
/** Restore a consumed verification request only when no newer request exists. */
export declare function restoreVerificationRequestIfAbsent(directory: string, state: VerificationState, sessionId?: string): boolean;
/**
 * Start verification process
 */
export declare function startVerification(directory: string, completionClaim: string, originalTask: string, criticMode?: RalphCriticMode, sessionId?: string, currentStory?: UserStory): VerificationState;
/**
 * Record architect feedback. `rejectionKey` names the reviewer run that gave it: a rejection already counted for this request
 * is not counted again.
 */
export declare function recordArchitectFeedback(directory: string, approved: boolean, feedback: string, sessionId: string | undefined, rejectionKey: string): VerificationState | null;
/**
 * Generate architect verification prompt
 * When a currentStory is provided, includes its specific acceptance criteria for targeted verification.
 */
export declare function getArchitectVerificationPrompt(state: VerificationState, currentStory?: UserStory): string;
/**
 * Generate continuation prompt after architect rejection
 */
export declare function getArchitectRejectionContinuationPrompt(state: VerificationState): string;
export declare function detectArchitectApproval(text: string, expected?: Pick<VerificationState, 'request_id' | 'story_id'>): boolean;
/**
 * True when the text contains any rejection wording at all. A superset test
 * only — `detectArchitectRejection` is what decides.
 */
export declare function hasRejectionSignal(text: string): boolean;
/**
 * Check if text contains architect rejection indicators
 */
export declare function detectArchitectRejection(text: string): {
    rejected: boolean;
    feedback: string;
};
