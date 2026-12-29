/**
 * Team pipeline phase guard.
 *
 * Pure rules deciding whether a team state write may move the pipeline to the
 * requested phase. No I/O: callers pass the current state, the proposed patch
 * and the task list, and apply the returned verdict.
 */
export interface PhaseGuardTask {
    id: string;
    subject: string;
    status: string;
    owner?: string;
    metadata?: {
        _internal?: boolean;
    };
}
export type PhaseGuardVerdict = {
    action: 'write';
    patch: Record<string, unknown>;
    notice?: string;
} | {
    action: 'refuse';
    reason: string;
} | {
    action: 'fail';
    patch: Record<string, unknown>;
    notice: string;
};
export declare function guardTeamPhase(current: Record<string, unknown>, patch: Record<string, unknown>, tasks: PhaseGuardTask[]): PhaseGuardVerdict;
