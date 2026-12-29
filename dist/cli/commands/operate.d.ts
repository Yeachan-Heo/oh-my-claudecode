type Out = (line: string) => void;
export interface OperateObserveOptions {
    cwd: string;
    pane: string;
    json?: boolean;
    out?: Out;
}
/**
 * `omc operate observe` — prints what the pane shows and which session runs in it. Sends nothing to the pane.
 * Exit code 0 when the pane is linked to a session, 1 when it is blocked.
 */
export declare function operateObserve({ cwd, pane, json, out }: OperateObserveOptions): number;
export interface OperateStartOptions {
    cwd: string;
    goal: string;
    /** A running session's pane (path A). Without it, claude starts in a new pane (path B). */
    pane?: string;
    maxIterations: number;
    noFinalize: boolean;
    restart: boolean;
    detach: boolean;
    out?: Out;
}
/**
 * `omc operate start` — links a session, sends the goal and drives the session until the finalize gate passes, the
 * budget is spent, or the owner is needed. Returns 0 only for complete or completed_unverified.
 */
export declare function operateStart(options: OperateStartOptions): Promise<number>;
export interface OperateResumeOptions {
    cwd: string;
    id: string;
    out?: Out;
}
/** `omc operate resume <id>` — continues a run that stopped in a state that can be resumed. */
export declare function operateResume({ cwd, id, out }: OperateResumeOptions): Promise<number>;
export interface OperateStatusOptions {
    cwd: string;
    id?: string;
    json?: boolean;
    out?: Out;
}
/** `omc operate status [id]` — one run, or every saved run when no id is given. */
export declare function operateStatus({ cwd, id, json, out }: OperateStatusOptions): number;
export interface OperateStopOptions {
    cwd: string;
    id: string;
    out?: Out;
}
/** `omc operate stop <id>` — asks the running loop to end at its next observation. */
export declare function operateStop({ cwd, id, out }: OperateStopOptions): number;
export {};
