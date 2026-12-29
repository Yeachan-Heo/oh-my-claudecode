/**
 * Remote A2A agent registry: the one list of partner agents that the A2A
 * client reads. Entries come from two files:
 *   - the project file `.omc/a2a-agents.json` (checked into the repository)
 *   - the user file `<getOmcConfigDir()>/a2a-agents.json`
 *
 * Secret values accept `$VAR` (environment) and `!command` (shell). A project
 * file cannot run commands, because the repository it lives in must not be
 * able to execute code on this machine. It cannot read the environment either,
 * and it cannot carry an auth block at all: the hosts that receive a credential
 * come from the user file only. `$$` and `!!` escape a leading `$` or `!` into a literal.
 */
import { z } from 'zod';
export type SecretSource = 'project' | 'user';
declare const authSchema: z.ZodUnion<[z.ZodObject<{
    type: z.ZodLiteral<"apiKey">;
    key: z.ZodString;
    name: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    type: "apiKey";
    key: string;
    name?: string | undefined;
}, {
    type: "apiKey";
    key: string;
    name?: string | undefined;
}>, z.ZodObject<{
    type: z.ZodLiteral<"http">;
    scheme: z.ZodString;
    token: z.ZodString;
}, "strip", z.ZodTypeAny, {
    type: "http";
    token: string;
    scheme: string;
}, {
    type: "http";
    token: string;
    scheme: string;
}>, z.ZodObject<{
    type: z.ZodLiteral<"http">;
    scheme: z.ZodString;
    username: z.ZodString;
    password: z.ZodString;
}, "strip", z.ZodTypeAny, {
    type: "http";
    username: string;
    scheme: string;
    password: string;
}, {
    type: "http";
    username: string;
    scheme: string;
    password: string;
}>, z.ZodObject<{
    type: z.ZodLiteral<"http">;
    scheme: z.ZodString;
    value: z.ZodString;
}, "strip", z.ZodTypeAny, {
    type: "http";
    value: string;
    scheme: string;
}, {
    type: "http";
    value: string;
    scheme: string;
}>, z.ZodObject<{
    type: z.ZodLiteral<"google-credentials">;
}, "strip", z.ZodTypeAny, {
    type: "google-credentials";
}, {
    type: "google-credentials";
}>, z.ZodObject<{
    type: z.ZodLiteral<"oauth">;
    client_id: z.ZodString;
    client_secret: z.ZodOptional<z.ZodString>;
    scopes: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    authorization_url: z.ZodOptional<z.ZodString>;
    token_url: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    type: "oauth";
    client_id: string;
    scopes?: string[] | undefined;
    client_secret?: string | undefined;
    authorization_url?: string | undefined;
    token_url?: string | undefined;
}, {
    type: "oauth";
    client_id: string;
    scopes?: string[] | undefined;
    client_secret?: string | undefined;
    authorization_url?: string | undefined;
    token_url?: string | undefined;
}>]>;
export type A2aAuth = z.infer<typeof authSchema>;
export type OAuthAuth = Extract<A2aAuth, {
    type: 'oauth';
}>;
export interface A2aAgentEntry {
    name: string;
    source: SecretSource;
    /** The file the entry was read from; `enable`/`disable` rewrite this file. */
    file: string;
    agentCardUrl?: string;
    agentCardJson?: Record<string, unknown>;
    auth?: A2aAuth;
    timeoutSeconds: number;
    capabilities: string[];
    enabled: boolean;
}
export interface A2aRegistry {
    agents: A2aAgentEntry[];
    /** One line per file or entry that was rejected. Names and file paths only, never secret values. */
    diagnostics: string[];
}
/**
 * The project file sits at the worktree root, so a run from a subdirectory reads the same file.
 * The file is committed with the project, so it is read from `<root>/.omc` even when OMC_STATE_DIR
 * moves the state dir: getProjectOmcDir ignores that variable, getOmcRoot would not.
 */
export declare function projectAgentsFile(cwd: string): string;
/** https, or plain http on loopback: the only transports a credential or an OAuth endpoint may use. */
export declare function isSecureEndpoint(url: string): boolean;
export declare function userAgentsFile(configDir?: string): string;
/**
 * Load the project and user agent files. A bad file or entry is reported in
 * `diagnostics` and skipped; the rest still loads. A name present in both files
 * is dropped from both, so the agent cannot be reached by an accident of order.
 */
export declare function loadA2aRegistry(options: {
    cwd: string;
    userConfigDir?: string;
}): A2aRegistry;
/**
 * Resolve one secret value. Called at request time, not at load time, so a
 * `!command` runs again on every retry and returns a fresh credential.
 */
export declare function resolveSecret(raw: string, source: SecretSource, env?: NodeJS.ProcessEnv): Promise<string>;
export declare function findAgent(registry: A2aRegistry, name: string): A2aAgentEntry | undefined;
/** Write `enabled` for a named entry into the file that defines it. Other fields are kept as they are. */
export declare function setAgentEnabled(registry: A2aRegistry, name: string, enabled: boolean): {
    ok: true;
    file: string;
} | {
    ok: false;
    reason: string;
};
export {};
