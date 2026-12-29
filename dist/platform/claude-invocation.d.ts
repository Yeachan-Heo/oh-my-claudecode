export interface ClaudeInvocation {
    command: string;
    args: string[];
    windowsVerbatimArguments: boolean;
}
/** Resolve how to launch claude: directly on POSIX, or through cmd.exe so a .cmd shim works on Windows. */
export declare function claudeInvocation(args: string[], platform?: NodeJS.Platform, comspec?: string | undefined): ClaudeInvocation;
