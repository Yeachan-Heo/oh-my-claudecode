/**
 * omc consent: grant, list and revoke standing consents (src/lib/standing-consents.ts).
 *
 * A grant is the user's approval given in a terminal: stdin must be a TTY, and the user types "yes" to confirm.
 * With OMC_STANDING_CONSENTS=1 it is refused inside a Claude Code session (CLAUDECODE is set), and the PreToolUse hook
 * refuses Bash, PowerShell and Monitor calls that name `consent grant`. Both are guards against the model's own calls,
 * not a seal: a pseudo-terminal and an unset CLAUDECODE pass them. With the switch off, the grant runs as before.
 */
export interface ConsentGrantOptions {
    bash?: string;
    edit?: string;
    webfetch?: string;
    maxUses?: string;
    ttl?: string;
    global?: boolean;
}
export interface ConsentIo {
    cwd: string;
    now: Date;
    stdinIsTTY: boolean;
    confirm: (question: string) => Promise<string>;
    print: (line: string) => void;
    printError: (line: string) => void;
}
export declare function defaultConsentIo(): ConsentIo;
export declare function consentGrantCommand(options: ConsentGrantOptions, io?: ConsentIo): Promise<number>;
export declare function consentListCommand(io?: ConsentIo): Promise<number>;
export declare function consentRevokeCommand(id: string, io?: ConsentIo): Promise<number>;
