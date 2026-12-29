import type { GitProvider, PRInfo, IssueInfo } from './types.js';
export declare class GitHubProvider implements GitProvider {
    private readonly env?;
    readonly name: "github";
    readonly displayName = "GitHub";
    readonly prTerminology: "PR";
    readonly prRefspec = "pull/{number}/head:{branch}";
    /** The environment of the gh runs. undefined runs gh with the caller's environment. */
    constructor(env?: NodeJS.ProcessEnv | undefined);
    detectFromRemote(url: string): boolean;
    viewPR(number: number, owner?: string, repo?: string): PRInfo | null;
    viewIssue(number: number, owner?: string, repo?: string): IssueInfo | null;
    checkAuth(): boolean;
    getRequiredCLI(): string | null;
}
