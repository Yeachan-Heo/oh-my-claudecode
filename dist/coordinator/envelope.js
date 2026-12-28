/**
 * Result envelope of every coordinator tool: `{ok: true, operation, data}` or
 * `{ok: false, operation, error: {code, message}}`. Errors are values, never thrown
 * past the tool boundary (see callCoordinatorTool).
 */
/** A refusal with a stable code. The message is for people; the code is for callers. */
export class CoordinatorError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'CoordinatorError';
    }
}
/**
 * A value the host CLI would read as an option when it is passed as an argument (a prompt, name, model or worktree that
 * starts with a dash, such as --permission-mode=bypassPermissions). Refused before anything is started or sent.
 */
export function refuseOptionLike(value, field) {
    if (typeof value === 'string' && value.trimStart().startsWith('-')) {
        throw new CoordinatorError('argument_not_allowed', `${field} starts with "-", so the host CLI would read it as an option`);
    }
}
export function okResult(operation, data) {
    return { ok: true, operation, data };
}
export function failResult(operation, code, message) {
    return { ok: false, operation, error: { code, message } };
}
/** Turns anything thrown inside a tool into an envelope failure. */
export function failureFrom(operation, error) {
    if (error instanceof CoordinatorError)
        return failResult(operation, error.code, error.message);
    const message = error instanceof Error ? error.message : String(error);
    return failResult(operation, 'internal_error', message.slice(0, 500));
}
