/**
 * Reads an X or Twitter URL into the kind of read it asks for: a post, a profile, a search or a user search.
 * Ported from oh-my-pi crates/web/src/sites/twitter.rs (MIT), the `target` function and its APP_ROUTES list.
 */
export type XTarget = {
    kind: 'post';
    id: string;
} | {
    kind: 'profile';
    handle: string;
    filter: string;
} | {
    kind: 'search';
    query: string;
    latest: boolean;
} | {
    kind: 'users';
    query: string;
};
/** The read that `raw` asks for, or undefined when it is not an X or Twitter page this tool reads. */
export declare function parseXUrl(raw: string): XTarget | undefined;
