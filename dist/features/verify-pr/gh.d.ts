export declare function assertRepo(repo: string): string;
/** Runs gh with `args`; `input` is written to its stdin. Returns stdout. */
export declare function runGh(args: readonly string[], input?: string): string;
/** Parses the JSON body of `gh api` (the API returns JSON for every path verify-pr reads). */
export declare function ghApiJson<T = unknown>(path: string, extra?: readonly string[]): T;
