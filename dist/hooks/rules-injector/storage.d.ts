/**
 * Rules Storage
 *
 * Persistent storage for tracking injected rules per session.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */
/**
 * The store key of a session and one of its subagents: `<session>.<agent>`, which becomes the file name `<key>.json`.
 * The agent id comes from the hook input, so an id outside the safe pattern keeps its own key instead of its raw text:
 * unsafe characters become "_" and a short sha256 of the original id is added. "../x" and "a:b" then stay inside the
 * store directory and do not collide with each other or with a plain id.
 */
export declare function injectedRulesStoreKey(sessionId: string, agentId: string): string;
/**
 * Load injected rules for a session.
 */
export declare function loadInjectedRules(sessionId: string): {
    contentHashes: Set<string>;
    realPaths: Set<string>;
};
/**
 * Save injected rules for a session.
 */
export declare function saveInjectedRules(sessionId: string, data: {
    contentHashes: Set<string>;
    realPaths: Set<string>;
}): void;
/**
 * Clear injected rules for a session.
 */
export declare function clearInjectedRules(sessionId: string): void;
