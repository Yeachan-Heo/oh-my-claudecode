/**
 * OAuth 2.0 for a skill's streamable HTTP server. The SDK runs the flow (resource and server discovery, dynamic client
 * registration, PKCE, token refresh); this module keeps its state. The first call that meets a 401 gets the authorization
 * address in its result, and the browser returns the code to a listener on 127.0.0.1 on a random port. Tokens and the
 * client registration are kept in a 0600 file under the OMC config root, never in logs or in the model context.
 */

import { createHash, randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { dirname } from 'path';
import type { AddressInfo } from 'net';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { getGlobalOmcConfigPath } from '../utils/paths.js';

/** The server needs the user to authorize. `url` is the address to open in a browser on this machine. */
export class AuthorizationRequired extends Error {
  readonly url: string;

  constructor(server: string, url: string, redirect: string) {
    super(
      `MCP server ${server} needs authorization: open ${url} in a browser on this machine. ` +
        `The browser returns to ${redirect}; then repeat the call.`,
    );
    this.name = 'AuthorizationRequired';
    this.url = url;
  }
}

interface StoredState {
  clientInformation?: OAuthClientInformationFull;
  tokens?: OAuthTokens;
}

/** Keeps the registration and the tokens in one 0600 file; the PKCE verifier and the pending address stay in memory. */
export class FileOAuthProvider implements OAuthClientProvider {
  pendingUrl: string | undefined;
  private expectedState: string | null = null;
  private verifier: string | undefined;

  constructor(
    private readonly file: string,
    private readonly redirect: string,
  ) {}

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'OMC skill MCP',
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  /** A registration whose redirect is another listener's port is not returned, so the SDK registers this listener again. */
  clientInformation(): OAuthClientInformationFull | undefined {
    const information = this.read().clientInformation;
    if (information && !information.redirect_uris.includes(this.redirect)) return undefined;
    return information;
  }

  saveClientInformation(information: OAuthClientInformationFull): void {
    this.write({ ...this.read(), clientInformation: information });
  }

  tokens(): OAuthTokens | undefined {
    return this.read().tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.write({ ...this.read(), tokens });
  }

  redirectToAuthorization(url: URL): void {
    this.pendingUrl = url.toString();
    this.expectedState = url.searchParams.get('state');
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (this.verifier === undefined) throw new Error('no authorization is pending');
    return this.verifier;
  }

  /** The state of the next authorization request; the SDK puts it in the address and the browser returns it. */
  state(): string {
    this.expectedState = randomUUID();
    return this.expectedState;
  }

  /** Whether a redirect with this state answers the pending request. Without a pending request nothing is accepted. */
  acceptsState(state: string | null): boolean {
    return this.expectedState !== null && state === this.expectedState;
  }

  private read(): StoredState {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, 'utf-8')) as StoredState;
    } catch {
      return {};
    }
  }

  private write(state: StoredState): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(state), { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }
}

export interface OAuthSession {
  provider: FileOAuthProvider;
  serverUrl: string;
  redirect: string;
}

interface OpenSession extends OAuthSession {
  close: () => Promise<void>;
}

const sessions = new Map<string, Promise<OpenSession>>();

/** The token file of one skill server at one URL. A hash of both keeps names apart and a token bound to its URL. */
function tokenFile(key: string, serverUrl: string): string {
  const digest = createHash('sha256').update(`${key}\n${serverUrl}`).digest('hex');
  return getGlobalOmcConfigPath('mcp-oauth', `${digest}.json`);
}

/** Answers the browser's redirect: the code goes to the SDK, which exchanges it for tokens. The text is never echoed. */
async function answerRedirect(
  request: IncomingMessage,
  response: ServerResponse,
  holder: { session?: OpenSession },
): Promise<void> {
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
  } catch {
    response.writeHead(500, { 'Content-Type': 'text/plain' }).end('The authorization failed.');
  }
}

async function openSession(key: string, serverUrl: string): Promise<OpenSession> {
  const holder: { session?: OpenSession } = {};
  const listener: Server = createServer((request, response) => {
    void answerRedirect(request, response, holder);
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => resolve());
  });
  listener.unref();
  const { port } = listener.address() as AddressInfo;
  const redirect = `http://127.0.0.1:${port}/callback`;
  const session: OpenSession = {
    provider: new FileOAuthProvider(tokenFile(key, serverUrl), redirect),
    serverUrl,
    redirect,
    close: () =>
      new Promise<void>((resolve) => {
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
export async function oauthSessionFor(key: string, serverUrl: string): Promise<OAuthSession> {
  const id = `${key}\n${serverUrl}`;
  let pending = sessions.get(id);
  if (!pending) {
    pending = openSession(key, serverUrl);
    sessions.set(id, pending);
  }
  return await pending;
}

/** Closes every redirect listener. Called when the skill MCP servers close. */
export async function closeOAuthSessions(): Promise<void> {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.all(open.map(async (pending) => (await pending.catch(() => undefined))?.close()));
}
