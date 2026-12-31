/**
 * Answers to session/request_permission under the acp.permissions policy.
 *
 * approve-reads allows tool calls that only read, refuses the rest. deny refuses all, approve-all allows all.
 * ask needs a person: a non-interactive run cannot ask, so it fails the turn, or refuses when
 * acp.nonInteractivePermissions is "deny"; an interactive session holds the request until the turn is cancelled, or until
 * the context's ask callback answers it.
 */
import type { AcpConfig } from './config.js';
import { AcpError } from './jsonrpc.js';

export const ACP_PERMISSION_PROMPT_UNAVAILABLE = 'ACP_PERMISSION_PROMPT_UNAVAILABLE';

/** The policy needs a person to answer and no person can answer in this run. */
export class PermissionPromptUnavailableError extends AcpError {
  constructor() {
    super(
      ACP_PERMISSION_PROMPT_UNAVAILABLE,
      'PermissionPromptUnavailableError: permission prompt unavailable in non-interactive mode (set acp.permissions or acp.nonInteractivePermissions)',
    );
    this.name = 'PermissionPromptUnavailableError';
  }
}

/** ACP tool-call kinds that only read; approve-reads allows these and refuses every other kind. */
const READ_KINDS = new Set(['read', 'search', 'think']);

export interface PermissionContext {
  policy: AcpConfig['permissions'];
  nonInteractiveDeny: boolean;
  /** A persistent session driven by a person: the ask policy holds the request instead of failing. */
  interactive: boolean;
  /** Answers a held request; without it a held request waits until the turn is cancelled. */
  ask?: (params: PermissionParams) => Promise<PermissionAnswer>;
}

/** The context of a run from the loaded acp config. */
export function permissionContext(config: AcpConfig, interactive: boolean): PermissionContext {
  return {
    policy: config.permissions,
    nonInteractiveDeny: config.nonInteractivePermissions === 'deny',
    interactive,
  };
}

interface PermissionOption {
  optionId: string;
  kind?: string;
}

export interface PermissionParams {
  toolCall?: { kind?: string; title?: string };
  options?: PermissionOption[];
}

export type PermissionVerdict = 'allow' | 'refuse' | 'hold';

/** The answer of a person to a held request. 'cancel' answers cancelled, the outcome of a turn that is being stopped. */
export type PermissionAnswer = 'allow' | 'refuse' | 'cancel';

/** Verdict for one request. Throws PermissionPromptUnavailableError when the ask policy cannot be answered. */
export function decidePermission(params: PermissionParams, context: PermissionContext): PermissionVerdict {
  switch (context.policy) {
    case 'approve-all':
      return 'allow';
    case 'deny':
      return 'refuse';
    case 'approve-reads':
      return READ_KINDS.has(params.toolCall?.kind ?? '') ? 'allow' : 'refuse';
    case 'ask':
      if (context.interactive) return 'hold';
      if (context.nonInteractiveDeny) return 'refuse';
      throw new PermissionPromptUnavailableError();
  }
}

export const CANCELLED_PERMISSION_RESULT = { outcome: { outcome: 'cancelled' } };

/** The JSON-RPC result for allow or refuse: the agent's matching option, or cancelled when it offers none. Cancel is always cancelled. */
function resultFor(verdict: PermissionAnswer, params: PermissionParams): unknown {
  if (verdict === 'cancel') return CANCELLED_PERMISSION_RESULT;
  const kinds = verdict === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  const option = (params.options ?? []).find((entry) => kinds.includes(entry.kind ?? ''));
  if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
  return CANCELLED_PERMISSION_RESULT;
}

/**
 * Answers the requests of one connection. A held request waits for release(), which cancelHeld() calls when the
 * turn is cancelled. A request the policy cannot answer goes to onFatal, which ends the turn with its error.
 */
export class PermissionGate {
  private readonly held = new Set<(result: unknown) => void>();

  constructor(
    private readonly context: PermissionContext,
    private readonly onFatal: (error: AcpError) => void,
  ) {}

  answer(params: PermissionParams): Promise<unknown> {
    let verdict: PermissionVerdict;
    try {
      verdict = decidePermission(params, this.context);
    } catch (error) {
      this.onFatal(error as AcpError);
      return Promise.reject(error);
    }
    if (verdict !== 'hold') return Promise.resolve(resultFor(verdict, params));
    return new Promise((resolve) => {
      const release = (result: unknown): void => {
        this.held.delete(release);
        resolve(result);
      };
      this.held.add(release);
      const ask = this.context.ask;
      if (ask) {
        ask(params).then(
          (answer) => release(resultFor(answer, params)),
          (error: unknown) => {
            this.onFatal(error instanceof AcpError ? error : new AcpError(ACP_PERMISSION_PROMPT_UNAVAILABLE, `permission prompt failed: ${String(error)}`));
            release(CANCELLED_PERMISSION_RESULT);
          },
        );
      }
    });
  }

  /** Answers every held request as cancelled. */
  cancelHeld(): void {
    for (const release of [...this.held]) release(CANCELLED_PERMISSION_RESULT);
  }
}
