/** The intercept rules in force: OMC_BASH_INTERCEPT, with tail-strip dropped when tail is listed too. */
export function bashInterceptRules(env?: Record<string, string | undefined>): { rules: Set<string>; conflict: boolean };

/** { reason } when a rule refuses the command text, else null. */
export function denyBashCommand(command: string, rules: Set<string>): { reason: string } | null;
