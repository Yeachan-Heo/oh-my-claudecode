export interface WishOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}
export interface WishCommandResult {
    code: number;
    stdout: string;
}
/** The open wishes of the project of `cwd`: one line each, or the JSON list. */
export declare function wishListCommand(args: {
    json?: boolean;
}, options?: WishOptions): WishCommandResult;
/** Marks the wish of `wishKey` done or dropped. Exits 1 when no wish has that key. */
export declare function wishStatusCommand(wishKey: string, status: 'done' | 'dropped', options?: WishOptions): WishCommandResult;
