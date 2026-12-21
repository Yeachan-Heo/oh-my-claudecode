import type { Command } from 'commander';
/** The fields of `claude -p --output-format json` that omc term reads. */
export interface TermAnswer {
    result: string;
    is_error?: boolean;
    usage?: {
        input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
    };
    modelUsage?: Record<string, unknown>;
    total_cost_usd?: number;
}
export declare function resolveSessionName(given: string | undefined): string;
export interface ClaudeInvocation {
    command: string;
    args: string[];
    windowsVerbatimArguments: boolean;
}
/** Resolve how to launch claude: directly on POSIX, or through cmd.exe so a .cmd shim works on Windows. */
export declare function claudeInvocation(args: string[], platform?: NodeJS.Platform, comspec?: string | undefined): ClaudeInvocation;
/** Build the claude arguments; the prompt always goes through stdin so newlines and large history prompts stay off argv. */
export declare function claudeSessionArgs(session: {
    known: boolean;
    uuid: string;
    name: string;
    prompt: string;
}): {
    args: string[];
    stdin: string;
};
export declare function askClaude(args: string[], cwd: string, stdinText: string): Promise<string>;
/**
 * Sends the text to the named session: the first run for a name starts a session with a new UUID in the current
 * directory, later runs resume that UUID in that directory. The name is recorded only after a successful answer.
 */
export declare function termRun(options: {
    name?: string;
    includeHistory?: boolean;
}, text: string): Promise<void>;
/**
 * The prompt segment of a run: one dot per 20 percent of OMC_TERM_CONTEXT_WINDOW used and the model name, when the
 * answer carries usage. Without usage it is the session name and the cost. The usage of `claude -p` covers the run.
 */
export declare function renderTermSegment(name: string, answer: Partial<TermAnswer>): string;
export type TermShell = 'bash' | 'zsh' | 'fish';
/** The code a shell evaluates to get @omc, @o and the prompt segment; with --default, the unknown-command handler. */
export declare function termInitScript(shell: TermShell, options: {
    name: string;
    default: boolean;
}): string;
export declare function registerTermCommand(program: Command): void;
