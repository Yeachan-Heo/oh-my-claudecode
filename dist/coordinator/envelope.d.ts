/**
 * Result envelope of every coordinator tool: `{ok: true, operation, data}` or
 * `{ok: false, operation, error: {code, message}}`. Errors are values, never thrown
 * past the tool boundary (see callCoordinatorTool).
 */
export interface CoordinatorSuccess<T> {
    ok: true;
    operation: string;
    data: T;
}
export interface CoordinatorFailure {
    ok: false;
    operation: string;
    error: {
        code: string;
        message: string;
    };
}
export type CoordinatorResult<T = unknown> = CoordinatorSuccess<T> | CoordinatorFailure;
/** A refusal with a stable code. The message is for people; the code is for callers. */
export declare class CoordinatorError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
/**
 * A value the host CLI would read as an option when it is passed as an argument (a prompt, name, model or worktree that
 * starts with a dash, such as --permission-mode=bypassPermissions). Refused before anything is started or sent.
 */
export declare function refuseOptionLike(value: unknown, field: string): void;
export declare function okResult<T>(operation: string, data: T): CoordinatorSuccess<T>;
export declare function failResult(operation: string, code: string, message: string): CoordinatorFailure;
/** Turns anything thrown inside a tool into an envelope failure. */
export declare function failureFrom(operation: string, error: unknown): CoordinatorFailure;
