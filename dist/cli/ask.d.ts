export declare const ASK_USAGE: string;
declare const ASK_PROVIDERS: readonly ["claude", "codex", "gemini", "antigravity", "grok", "cursor", "muse", "copilot", "opencode", "blackbox", "openhands"];
export type AskProvider = (typeof ASK_PROVIDERS)[number];
export declare const ASK_READ_ONLY_ROLES: ReadonlySet<string>;
export interface ParsedAskArgs {
    provider: AskProvider;
    prompt: string;
    agentPromptRole?: string;
    readOnly?: boolean;
    promptFromStdin?: boolean;
}
export declare function getPackageRoot(): string;
export declare function parseAskArgs(args: readonly string[]): ParsedAskArgs;
export declare function resolveAskAdvisorScriptPath(packageRoot?: string, env?: NodeJS.ProcessEnv): string;
export declare function askCommand(args: string[]): Promise<void>;
export declare function runAskCommand(args: string[]): Promise<void>;
export {};
