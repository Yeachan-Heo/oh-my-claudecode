/**
 * OAuth 2.0 for a skill's streamable HTTP server. The SDK runs the flow (resource and server discovery, dynamic client
 * registration, PKCE, token refresh); this module keeps its state. The first call that meets a 401 gets the authorization
 * address in its result, and the browser returns the code to a listener on 127.0.0.1 on the port of its registration, or on a
 * random port when that one is taken. Tokens and the
 * client registration are kept in a 0600 file under the OMC config root, never in logs or in the model context.
 */
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { OAuthClientInformationFull, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
/** The server needs the user to authorize. `url` is the address to open in a browser on this machine. */
export declare class AuthorizationRequired extends Error {
    readonly url: string;
    constructor(server: string, url: string, redirect: string);
}
/** A problem of this machine's setup, not a message of a skill server: its text is shown as it is, without the untrusted frame. */
export declare class LocalError extends Error {
    constructor(message: string);
}
/** Keeps the registration and the tokens in one 0600 file; the PKCE verifier and the pending address stay in memory. */
export declare class FileOAuthProvider implements OAuthClientProvider {
    private readonly file;
    private readonly redirect;
    pendingUrl: string | undefined;
    private expectedState;
    private verifier;
    /** A registration made for a new authorization. It is saved with its tokens when that authorization completes. */
    private pending;
    /** The refresh token that the last tokens() call handed to the SDK. */
    private sentRefresh;
    constructor(file: string, redirect: string);
    get redirectUrl(): string;
    get clientMetadata(): OAuthClientMetadata;
    /**
     * The stored registration serves when it redirects here, and also when it has a refresh token: the refresh sends no
     * redirect, and the tokens belong to that registration. Only a new authorization needs a registration of its own.
     */
    clientInformation(): OAuthClientInformationFull | undefined;
    /**
     * A registration that matches the stored one updates it. Another one waits in memory until its authorization saves tokens,
     * so the tokens of the stored registration stay valid until then.
     */
    saveClientInformation(information: OAuthClientInformationFull): void;
    /**
     * The stored tokens. While a new registration waits for its authorization, the stored tokens belong to another one, so none
     * are returned.
     */
    tokens(): OAuthTokens | undefined;
    /**
     * The SDK calls this when the server refuses the tokens or the registration; the next authorization starts over. A refused
     * refresh token removes the tokens only while it is still the stored one: a parallel refresh may have saved newer tokens.
     */
    invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void;
    private bindsHere;
    /** The tokens go with the registration that got them: the pending one when its authorization has just completed. */
    saveTokens(tokens: OAuthTokens): void;
    redirectToAuthorization(url: URL): void;
    saveCodeVerifier(verifier: string): void;
    codeVerifier(): string;
    /** The state of the next authorization request; the SDK puts it in the address and the browser returns it. */
    state(): string;
    /** Whether a redirect with this state answers the pending request. Without a pending request nothing is accepted. */
    acceptsState(state: string | null): boolean;
    private read;
    private write;
}
export interface OAuthSession {
    provider: FileOAuthProvider;
    serverUrl: string;
    redirect: string;
}
/**
 * The fetch of a streamable HTTP skill server. Refresh requests in flight together with the same refresh token share one
 * answer: a server that rotates the refresh token refuses the second request, and that refusal would drop the tokens that
 * the first one saved. Every other request goes to fetch unchanged.
 */
export declare const fetchSharingRefresh: FetchLike;
/**
 * The OAuth session of a skill server: its token file and its redirect listener. The listener opens with the first use
 * of the server and closes with closeOAuthSessions.
 */
export declare function oauthSessionFor(key: string, serverUrl: string): Promise<OAuthSession>;
/** Closes every redirect listener. Called when the skill MCP servers close. */
export declare function closeOAuthSessions(): Promise<void>;
