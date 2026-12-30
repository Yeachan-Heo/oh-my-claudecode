/**
 * Guard of the protected channel (OMC_A2A_GUARD=1). Every message, in both directions, passes two checks before it leaves or
 * enters this instance: a secret scan, then an isolated `claude -p` run that answers allow or block. A failed check blocks an
 * outgoing message and holds an incoming one, so the guard fails closed.
 *
 * The secret scan has four rules: a value assigned to a secret-named variable (`NAME=value`, `NAME: value`, `"name": "value"`),
 * key material in a base64 run, the key shapes and Authorization values of redact.ts, and an entropy rule for a long random-looking
 * token. A 40-character commit, blob or tree id in a GitHub link is not a secret and passes. A path, a branch name or a link is
 * split into words by `/`, `-`, `_` and `.`, and a path segment is key-like only when it is 16 characters or more with lower case,
 * upper case and a digit.
 */
export type GuardVerdict = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
export declare function guardEnabled(env?: NodeJS.ProcessEnv): boolean;
/** Names of the findings in the text: `assigned-secret`, `key-material`, `secret-pattern`, or `high-entropy` for a long random-looking token. */
export declare function scanSecrets(text: string): string[];
/**
 * Asks an isolated `claude -p` run for a verdict, in an empty directory that is removed afterwards. The message goes on stdin,
 * never into the arguments. Resolves with the verdict; rejects when the run fails, times out, or answers with no verdict.
 */
export declare function runModelGuard(text: string, env: NodeJS.ProcessEnv): Promise<'allow' | 'block'>;
/** The guard on one message: the secret scan first, then the model. Every failure is a block with its reason. */
export declare function checkMessage(text: string, env: NodeJS.ProcessEnv): Promise<GuardVerdict>;
