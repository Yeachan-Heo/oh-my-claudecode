import { AcpError } from './jsonrpc.js';
export const ACP_PERMISSION_PROMPT_UNAVAILABLE = 'ACP_PERMISSION_PROMPT_UNAVAILABLE';
/** The policy needs a person to answer and no person can answer in this run. */
export class PermissionPromptUnavailableError extends AcpError {
    constructor() {
        super(ACP_PERMISSION_PROMPT_UNAVAILABLE, 'PermissionPromptUnavailableError: permission prompt unavailable in non-interactive mode (set acp.permissions or acp.nonInteractivePermissions)');
        this.name = 'PermissionPromptUnavailableError';
    }
}
/** ACP tool-call kinds that only read; approve-reads allows these and refuses every other kind. */
const READ_KINDS = new Set(['read', 'search', 'think']);
/** The context of a run from the loaded acp config. */
export function permissionContext(config, interactive) {
    return {
        policy: config.permissions,
        nonInteractiveDeny: config.nonInteractivePermissions === 'deny',
        interactive,
    };
}
/** Verdict for one request. Throws PermissionPromptUnavailableError when the ask policy cannot be answered. */
export function decidePermission(params, context) {
    switch (context.policy) {
        case 'approve-all':
            return 'allow';
        case 'deny':
            return 'refuse';
        case 'approve-reads':
            return READ_KINDS.has(params.toolCall?.kind ?? '') ? 'allow' : 'refuse';
        case 'ask':
            if (context.interactive)
                return 'hold';
            if (context.nonInteractiveDeny)
                return 'refuse';
            throw new PermissionPromptUnavailableError();
    }
}
export const CANCELLED_PERMISSION_RESULT = { outcome: { outcome: 'cancelled' } };
/** The JSON-RPC result for allow or refuse: the agent's matching option, or cancelled when it offers none. */
function resultFor(verdict, params) {
    const kinds = verdict === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    const option = (params.options ?? []).find((entry) => kinds.includes(entry.kind ?? ''));
    if (option)
        return { outcome: { outcome: 'selected', optionId: option.optionId } };
    return CANCELLED_PERMISSION_RESULT;
}
/**
 * Answers the requests of one connection. A held request waits for release(), which cancelHeld() calls when the
 * turn is cancelled. A request the policy cannot answer goes to onFatal, which ends the turn with its error.
 */
export class PermissionGate {
    context;
    onFatal;
    held = new Set();
    constructor(context, onFatal) {
        this.context = context;
        this.onFatal = onFatal;
    }
    answer(params) {
        let verdict;
        try {
            verdict = decidePermission(params, this.context);
        }
        catch (error) {
            this.onFatal(error);
            return Promise.reject(error);
        }
        if (verdict !== 'hold')
            return Promise.resolve(resultFor(verdict, params));
        return new Promise((resolve) => {
            const release = (result) => {
                this.held.delete(release);
                resolve(result);
            };
            this.held.add(release);
        });
    }
    /** Answers every held request as cancelled. */
    cancelHeld() {
        for (const release of [...this.held])
            release(CANCELLED_PERMISSION_RESULT);
    }
}
