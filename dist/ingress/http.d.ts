/**
 * Local ingress receiver. It listens on 127.0.0.1 only. A route is a method and a path with a handler that returns a status.
 * Only the routes given by the caller are served, so each feature registers its own path. A route authenticates with the
 * receiver token (`bearer`, the default) or verifies its own provider signature (`signature`), and reads a JSON body
 * (default) or a urlencoded form. An upgrade handler takes WebSocket connections that do not fit a route.
 */
import { type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
/** What a route sees of the request besides its body. */
export interface IngressRequest {
    /** Path and query string as sent. A signature check adds the public host in front of it. */
    target: string;
    headers: IncomingMessage['headers'];
}
export interface IngressResult {
    status: number;
    /** Response body and its media type, for routes that answer with a document such as TwiML. */
    body?: string;
    contentType?: string;
}
export interface IngressRoute {
    method: string;
    path: string;
    /** `bearer` (default): the receiver token is required. `signature`: the route checks its own provider signature. */
    auth?: 'bearer' | 'signature';
    /**
     * `json` (default): the body is parsed as JSON. `form`: a urlencoded body, given as a record of strings. `raw`: the body
     * text as it arrived, for a signature over the exact bytes.
     */
    body?: 'json' | 'form' | 'raw';
    handle: (body: unknown, request: IngressRequest) => Promise<IngressResult>;
}
export interface IngressOptions {
    port: number;
    /** Required when a route uses bearer auth. It is never logged. */
    token?: string;
    maxBodyBytes?: number;
    routes: readonly IngressRoute[];
    /** Takes a WebSocket upgrade. It owns the socket: it accepts it or destroys it. */
    upgrade?: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}
export interface IngressServer {
    readonly port: number;
    close(): Promise<void>;
}
export declare function startIngress(options: IngressOptions): Promise<IngressServer>;
