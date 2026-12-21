/**
 * Shared types of the desktop tools: the snapshot a backend returns, the action it performs, and the
 * structured error codes the tools report back to the caller.
 */
export const DESKTOP_ERROR_CODES = [
    'element_stale',
    'write_not_applied',
    'no_focused_text_input',
    'target_ambiguous',
    'backend_unavailable',
    'action_unknown',
];
export class DesktopError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'DesktopError';
        this.code = code;
    }
}
