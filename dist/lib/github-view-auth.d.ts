/**
 * gh credential discovery for github_view: hosts.yml lookup, active-account token lookup and fingerprinting.
 */
export interface ViewCredential {
    /** The highest-precedence token variable for the target host; the fetch subprocess is bound to this token. */
    variable: 'GH_TOKEN' | 'GH_ENTERPRISE_TOKEN';
    token: string;
    /** The resolved target host, pinned as GH_HOST so an unqualified repository cannot drift to another host. */
    host: string;
}
/**
 * gh's canonical host: subdomains of github.com and github.localhost use the base host, and a ghe.com tenant keeps
 * its first tenant label (the last three labels). Ports, trailing dots and other hosts are left as they are.
 */
export declare function normalizeGhHost(host: string): string;
/**
 * gh's default host from GH_HOST and hosts.yml under cwd. Undefined when hosts.yml has a form this reader does not
 * support, so the caller refuses to guess a host. With strictRead, a hosts.yml that exists but cannot be read throws
 * instead of counting as absent.
 */
export declare function resolveDefaultGhHost(cwd?: string, strictRead?: boolean): string | undefined;
export interface ResolvedAuth {
    key: string;
    credential: ViewCredential;
}
export declare function resolveAuth(repo?: string, cwd?: string): Promise<ResolvedAuth | undefined>;
/**
 * Fingerprint of the gh credentials of the requested repository host, or undefined when there is none, and then
 * nothing is stored. It hashes the target host, its effective token variable or active token from gh, and the gh hosts
 * file, so a stored view is handed out only to the same credentials. Without a token that can be included, reuse is
 * disabled.
 */
export declare function credentialAuthKey(repo?: string, cwd?: string): Promise<string | undefined>;
