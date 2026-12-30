/**
 * OAuth 2.0 for a skill's streamable HTTP server. The SDK runs the flow (resource and server discovery, dynamic client
 * registration, PKCE, token refresh); this module keeps its state. The first call that meets a 401 gets the authorization
 * address in its result, and the browser returns the code to a listener on 127.0.0.1 on the port of its registration, or on a
 * random port when that one is taken. Tokens and the
 * client registration are kept in a 0600 file under the OMC config root, never in logs or in the model context.
 */
import { createHash, randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { dirname } from 'path';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getGlobalOmcConfigPath } from '../utils/paths.js';
/** The server needs the user to authorize. `url` is the address to open in a browser on this machine. */
export class AuthorizationRequired extends Error {
    url;
    constructor(server, url, redirect) {
        super(`MCP server ${server} needs authorization: open ${url} in a browser on this machine. ` +
            `The browser returns to ${redirect}; then repeat the call.`);
        this.name = 'AuthorizationRequired';
        this.url = url;
    }
}
/** A problem of this machine's setup, not a message of a skill server: its text is shown as it is, without the untrusted frame. */
export class LocalError extends Error {
    constructor(message) {
        super(message);
        this.name = 'LocalError';
    }
}
function readState(file) {
    if (!existsSync(file))
        return {};
    try {
        return JSON.parse(readFileSync(file, 'utf-8'));
    }
    catch {
        return {};
    }
}
/** Keeps the registration and the tokens in one 0600 file; the PKCE verifier and the pending address stay in memory. */
export class FileOAuthProvider {
    file;
    redirect;
    pendingUrl;
    expectedState = null;
    verifier;
    /** A registration made for a new authorization. It is saved with its tokens when that authorization completes. */
    pending;
    /** The refresh token that the last tokens() call handed to the SDK. */
    sentRefresh;
    constructor(file, redirect) {
        this.file = file;
        this.redirect = redirect;
    }
    get redirectUrl() {
        return this.redirect;
    }
    get clientMetadata() {
        return {
            client_name: 'OMC skill MCP',
            redirect_uris: [this.redirect],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        };
    }
    /**
     * The stored registration serves when it redirects here, and also when it has a refresh token: the refresh sends no
     * redirect, and the tokens belong to that registration. Only a new authorization needs a registration of its own.
     */
    clientInformation() {
        if (this.pending)
            return this.pending;
        const state = this.read();
        const information = state.clientInformation;
        if (!information)
            return undefined;
        return this.bindsHere(information) || state.tokens?.refresh_token !== undefined ? information : undefined;
    }
    /**
     * A registration that matches the stored one updates it. Another one waits in memory until its authorization saves tokens,
     * so the tokens of the stored registration stay valid until then.
     */
    saveClientInformation(information) {
        const state = this.read();
        if (state.clientInformation?.client_id === information.client_id) {
            this.pending = undefined;
            this.write({ ...state, clientInformation: information });
        }
        else {
            this.pending = information;
        }
    }
    /**
     * The stored tokens. While a new registration waits for its authorization, the stored tokens belong to another one, so none
     * are returned.
     */
    tokens() {
        if (this.pending)
            return undefined;
        const tokens = this.read().tokens;
        this.sentRefresh = tokens?.refresh_token;
        return tokens;
    }
    /**
     * The SDK calls this when the server refuses the tokens or the registration; the next authorization starts over. A refused
     * refresh token removes the tokens only while it is still the stored one: a parallel refresh may have saved newer tokens.
     */
    invalidateCredentials(scope) {
        if (scope === 'verifier') {
            this.verifier = undefined;
        }
        else if (scope === 'tokens') {
            if (this.pending)
                return;
            const state = this.read();
            if (!state.tokens || state.tokens.refresh_token !== this.sentRefresh)
                return;
            delete state.tokens;
            this.write(state);
        }
        else if (scope === 'all' || scope === 'client') {
            // A refused new registration leaves the stored tokens of another one alone.
            if (this.pending)
                this.pending = undefined;
            else
                this.write({});
        }
    }
    bindsHere(information) {
        return information.redirect_uris.includes(this.redirect);
    }
    /** The tokens go with the registration that got them: the pending one when its authorization has just completed. */
    saveTokens(tokens) {
        this.write({ clientInformation: this.pending ?? this.read().clientInformation, tokens });
        this.pending = undefined;
    }
    redirectToAuthorization(url) {
        // Without a new registration, the SDK authorizes with the stored one. The server refuses a redirect that the registration
        // does not name, so this session cannot authorize while the stored registration names another listener.
        const stored = this.read().clientInformation;
        if (!this.pending && stored && !this.bindsHere(stored)) {
            const port = registeredPort(this.file);
            const where = port === undefined ? 'another port' : `port ${port}`;
            throw new LocalError(`the OAuth registration of this MCP server redirects to ${where}; ` +
                'free that port and restart the OMC MCP server to authorize');
        }
        this.pendingUrl = url.toString();
        this.expectedState = url.searchParams.get('state');
    }
    saveCodeVerifier(verifier) {
        this.verifier = verifier;
    }
    codeVerifier() {
        if (this.verifier === undefined)
            throw new Error('no authorization is pending');
        return this.verifier;
    }
    /** The state of the next authorization request; the SDK puts it in the address and the browser returns it. */
    state() {
        this.expectedState = randomUUID();
        return this.expectedState;
    }
    /** Whether a redirect with this state answers the pending request. Without a pending request nothing is accepted. */
    acceptsState(state) {
        return this.expectedState !== null && state === this.expectedState;
    }
    read() {
        return readState(this.file);
    }
    write(state) {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        writeFileSync(this.file, JSON.stringify(state), { mode: 0o600 });
        chmodSync(this.file, 0o600);
    }
}
const sessions = new Map();
/** The token file of one skill server at one URL. A hash of both keeps names apart and a token bound to its URL. */
function tokenFile(key, serverUrl) {
    const digest = createHash('sha256').update(`${key}\n${serverUrl}`).digest('hex');
    return getGlobalOmcConfigPath('mcp-oauth', `${digest}.json`);
}
const refreshesInFlight = new Map();
/**
 * The fetch of a streamable HTTP skill server. Refresh requests in flight together with the same refresh token share one
 * answer: a server that rotates the refresh token refuses the second request, and that refusal would drop the tokens that
 * the first one saved. Every other request goes to fetch unchanged.
 */
export const fetchSharingRefresh = async (url, init) => {
    // The SDK sends its token requests as form bodies; the JSON-RPC messages are strings and always go to fetch.
    const body = init?.body;
    if (!(body instanceof URLSearchParams) || body.get('grant_type') !== 'refresh_token')
        return fetch(url, init);
    const key = `${String(url)}\n${new Headers(init?.headers).get('authorization') ?? ''}\n${body.toString()}`;
    let pending = refreshesInFlight.get(key);
    if (!pending) {
        pending = fetch(url, init)
            .then(async (response) => ({ status: response.status, headers: response.headers, body: await response.text() }))
            .finally(() => refreshesInFlight.delete(key));
        refreshesInFlight.set(key, pending);
    }
    const answer = await pending;
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
};
/** Answers the browser's redirect: the code goes to the SDK, which exchanges it for tokens. The text is never echoed. */
async function answerRedirect(request, response, holder) {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
        response.writeHead(404).end();
        return;
    }
    const current = holder.session;
    const code = url.searchParams.get('code');
    if (!current || !code || !current.provider.acceptsState(url.searchParams.get('state'))) {
        response.writeHead(400, { 'Content-Type': 'text/plain' }).end('The authorization was not completed.');
        return;
    }
    try {
        const transport = new StreamableHTTPClientTransport(new URL(current.serverUrl), {
            authProvider: current.provider,
        });
        await transport.finishAuth(code);
        response.writeHead(200, { 'Content-Type': 'text/plain' }).end('Authorization complete. You can close this page.');
    }
    catch {
        response.writeHead(500, { 'Content-Type': 'text/plain' }).end('The authorization failed.');
    }
}
/** The redirect port of the registration in a token file, when it has one. */
function registeredPort(file) {
    const [redirect] = readState(file).clientInformation?.redirect_uris ?? [];
    if (!redirect)
        return undefined;
    try {
        const port = Number(new URL(redirect).port);
        return port > 0 ? port : undefined;
    }
    catch {
        return undefined;
    }
}
function listenOn(listener, port) {
    return new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(port, '127.0.0.1', () => {
            listener.off('error', reject);
            resolve();
        });
    });
}
/** Listens on the registered port when there is one. When that port is taken, a random one is used; the registration then does not match it. */
async function listenForRedirect(holder, preferred) {
    const create = () => createServer((request, response) => {
        void answerRedirect(request, response, holder);
    });
    if (preferred !== undefined) {
        const listener = create();
        try {
            await listenOn(listener, preferred);
            return listener;
        }
        catch {
            // The registered port is taken: the listener below takes a random one.
        }
    }
    const listener = create();
    await listenOn(listener, 0);
    return listener;
}
async function openSession(key, serverUrl) {
    const file = tokenFile(key, serverUrl);
    const holder = {};
    const listener = await listenForRedirect(holder, registeredPort(file));
    listener.unref();
    const { port } = listener.address();
    const redirect = `http://127.0.0.1:${port}/callback`;
    const session = {
        provider: new FileOAuthProvider(file, redirect),
        serverUrl,
        redirect,
        close: () => new Promise((resolve) => {
            listener.closeAllConnections();
            listener.close(() => resolve());
        }),
    };
    holder.session = session;
    return session;
}
/**
 * The OAuth session of a skill server: its token file and its redirect listener. The listener opens with the first use
 * of the server and closes with closeOAuthSessions.
 */
export async function oauthSessionFor(key, serverUrl) {
    const id = `${key}\n${serverUrl}`;
    let pending = sessions.get(id);
    if (!pending) {
        pending = openSession(key, serverUrl);
        sessions.set(id, pending);
    }
    return await pending;
}
/** Closes every redirect listener. Called when the skill MCP servers close. */
export async function closeOAuthSessions() {
    const open = [...sessions.values()];
    sessions.clear();
    await Promise.all(open.map(async (pending) => (await pending.catch(() => undefined))?.close()));
}
