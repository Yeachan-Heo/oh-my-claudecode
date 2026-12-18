/**
 * The Azure DevOps REST client (api-version 7.1, the version the beads client uses: beads/internal/ado/types.go). It sends the token as
 * the basic credential of the request, and names only the method and the path of a failed request, so no error text carries the token.
 */
import type { AdoConnection } from './config.js';

export const API_VERSION = '7.1';
const TIMEOUT_MS = 30_000;

export class AdoError extends Error {
  /** The HTTP status, or null when no response arrived. */
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'AdoError';
    this.status = status;
  }
}

export interface AdoRequest {
  method: 'GET' | 'POST' | 'PATCH';
  /** The path under the base URL, starting with a slash. */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** The Content-Type of a body; application/json when omitted. */
  contentType?: string;
}

export class AdoClient {
  private readonly connection: AdoConnection;

  constructor(connection: AdoConnection) {
    this.connection = connection;
  }

  /** One request. The body of a 2xx response is parsed as JSON; any other status is an AdoError with that status. */
  async send(request: AdoRequest): Promise<unknown> {
    const query = new URLSearchParams({ 'api-version': API_VERSION, ...(request.query ?? {}) });
    const url = `${this.connection.baseUrl}${request.path}?${query.toString()}`;
    const headers: Record<string, string> = {
      authorization: `Basic ${Buffer.from(`:${this.connection.pat}`).toString('base64')}`,
      accept: 'application/json',
    };
    if (request.body !== undefined) headers['content-type'] = request.contentType ?? 'application/json';
    const where = `${request.method} ${request.path}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new AdoError(`request failed: ${where}: ${error instanceof Error ? error.message : String(error)}`, null);
    }
    const text = await response.text();
    if (!response.ok) throw new AdoError(`ADO ${response.status} for ${where}`, response.status);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new AdoError(`unreadable response for ${where}`, response.status);
    }
  }

  /** The team projects of the organization (or of the server). */
  async projects(): Promise<string[]> {
    const body = await this.send({ method: 'GET', path: '/_apis/projects' });
    const value = (body as { value?: unknown } | null)?.value;
    if (!Array.isArray(value)) throw new AdoError('unreadable project list', 200);
    return value.map((project) => {
      const name = (project as { name?: unknown } | null)?.name;
      if (typeof name !== 'string') throw new AdoError('unreadable project list', 200);
      return name;
    });
  }
}
