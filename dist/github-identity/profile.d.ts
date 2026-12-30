/**
 * The GitHub identity of the agent's GitHub tools: one named profile (`githubIdentity` in .omc-config.json) whose gh runs
 * use a private gh config directory under the OMC config directory, and, for a pat profile, the bot token. The caller's
 * own gh login is not read or changed. The profile kinds and their rules follow the design in openclaw
 * docs/gateway/config-tools/github-identity.md (MIT); the code is written for OMC.
 */
import { z } from 'zod';
declare const profileSchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    profileId: z.ZodString;
    kind: z.ZodLiteral<"pat">;
    gitAuthor: z.ZodOptional<z.ZodObject<{
        name: z.ZodString;
        email: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        name: string;
        email: string;
    }, {
        name: string;
        email: string;
    }>>;
}, "strict", z.ZodTypeAny, {
    kind: "pat";
    profileId: string;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
}, {
    kind: "pat";
    profileId: string;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
}>, z.ZodObject<{
    profileId: z.ZodString;
    kind: z.ZodLiteral<"oauth">;
    gitAuthor: z.ZodOptional<z.ZodObject<{
        name: z.ZodString;
        email: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        name: string;
        email: string;
    }, {
        name: string;
        email: string;
    }>>;
}, "strict", z.ZodTypeAny, {
    kind: "oauth";
    profileId: string;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
}, {
    kind: "oauth";
    profileId: string;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
}>, z.ZodObject<{
    profileId: z.ZodString;
    kind: z.ZodLiteral<"app-installation">;
    gitAuthor: z.ZodOptional<z.ZodObject<{
        name: z.ZodString;
        email: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        name: string;
        email: string;
    }, {
        name: string;
        email: string;
    }>>;
    appId: z.ZodNumber;
    installationId: z.ZodNumber;
    permissions: z.ZodRecord<z.ZodString, z.ZodEnum<["read", "write"]>>;
    apiBaseUrl: z.ZodOptional<z.ZodEffects<z.ZodString, string, string>>;
}, "strict", z.ZodTypeAny, {
    kind: "app-installation";
    permissions: Record<string, "read" | "write">;
    appId: number;
    profileId: string;
    installationId: number;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
    apiBaseUrl?: string | undefined;
}, {
    kind: "app-installation";
    permissions: Record<string, "read" | "write">;
    appId: number;
    profileId: string;
    installationId: number;
    gitAuthor?: {
        name: string;
        email: string;
    } | undefined;
    apiBaseUrl?: string | undefined;
}>]>;
export type GithubProfile = z.infer<typeof profileSchema>;
/**
 * The profile of the config file, or undefined when none is configured. A profile that is present but invalid throws,
 * so the tools refuse to act rather than fall back to the caller's login.
 */
export declare function loadGithubProfile(configDir?: string): GithubProfile | undefined;
/** The private gh config directory of a profile: `<config dir>/.omc/gh/<profileId>`. */
export declare function ghConfigDirFor(profile: GithubProfile, configDir?: string): string;
/**
 * The gh environment of a profile: its private directory and, for a pat profile, the bot token from OMC_GITHUB_BOT_TOKEN
 * (read through the secrets helper when it is on). The token travels in the environment only, never in argv or a file.
 */
export declare function identityEnv(profile: GithubProfile, configDir?: string): {
    GH_CONFIG_DIR: string;
    GH_TOKEN?: string;
    GH_ENTERPRISE_TOKEN?: string;
};
/** The host the gh runs of a profile reach: the API base URL's host, or github.com when the profile names none. */
export declare function profileHost(profile: GithubProfile): string;
/**
 * The environment for a gh run under a profile: the process environment without any gh token variable, with the
 * profile's overlay added, and GH_HOST pinned to the profile's host after both, so neither the caller's environment nor
 * the overlay can move the run to another host. The caller's token therefore never reaches a profile run. Every gh run
 * under a profile goes through here.
 */
export declare function identityProcessEnv(profile: GithubProfile, overlay: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export {};
