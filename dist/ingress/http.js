/**
 * Local ingress receiver. It listens on 127.0.0.1 only. A route is a method and a path with a handler that returns a status.
 * Only the routes given by the caller are served, so each feature registers its own path. A route authenticates with the
 * receiver token (`bearer`, the default) or verifies its own provider signature (`signature`), and reads a JSON body
 * (default) or a urlencoded form. An upgrade handler takes WebSocket connections that do not fit a route.
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MIN_TOKEN_LENGTH = 16;
export async function startIngress(options) {
    // Only a receiver whose every route checks its own signature starts without a token.
    const signatureOnly = options.routes.length > 0 && options.routes.every((route) => route.auth === 'signature');
    let expected;
    if (!signatureOnly) {
        if (options.token === undefined || options.token.length < MIN_TOKEN_LENGTH) {
            throw new Error(`ingress token must be at least ${MIN_TOKEN_LENGTH} characters`);
        }
        expected = Buffer.from(`Bearer ${options.token}`);
    }
    const maxBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const server = createServer((request, response) => {
        // A rejection drops that one socket and the server keeps running.
        serve(request, response, options.routes, expected, maxBytes).catch(() => response.destroy());
    });
    if (options.upgrade !== undefined) {
        const upgrade = options.upgrade;
        server.on('upgrade', (request, socket, head) => {
            const pathname = requestPath(request.url ?? '/');
            if (pathname === undefined) {
                socket.destroy();
                return;
            }
            // A failing upgrade closes that one socket; the server keeps running.
            try {
                upgrade(pathname, request, socket, head);
            }
            catch {
                socket.destroy();
            }
        });
    }
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, '127.0.0.1', () => {
            server.off('error', reject);
            const { port } = server.address();
            resolve({
                port,
                close: () => new Promise((done, fail) => {
                    server.close((error) => (error ? fail(error) : done()));
                    server.closeAllConnections();
                }),
            });
        });
    });
}
async function serve(request, response, routes, expected, maxBytes) {
    const target = request.url ?? '/';
    const path = requestPath(target);
    if (path === undefined) {
        request.resume();
        send(response, 400, { Connection: 'close' });
        return;
    }
    const onPath = routes.filter((route) => route.path === path);
    const needsBearer = onPath.length === 0 ? expected !== undefined : onPath.some((route) => (route.auth ?? 'bearer') === 'bearer');
    if (needsBearer && (expected === undefined || !sameToken(request.headers.authorization ?? '', expected))) {
        request.resume();
        send(response, 401, { 'WWW-Authenticate': 'Bearer' });
        return;
    }
    if (onPath.length === 0) {
        request.resume();
        send(response, 404);
        return;
    }
    const route = onPath.find((candidate) => candidate.method === request.method);
    if (route === undefined) {
        request.resume();
        send(response, 405);
        return;
    }
    let body;
    try {
        body = await readBody(request, maxBytes);
    }
    catch {
        // The client dropped the connection while sending the body. The answer is for a socket that may already be closed.
        send(response, 400, { Connection: 'close' });
        return;
    }
    if (body === 'too-large') {
        send(response, 413, { Connection: 'close' });
        return;
    }
    let parsed;
    try {
        if (route.body === 'raw')
            parsed = body;
        else if (route.body === 'form')
            parsed = Object.fromEntries(new URLSearchParams(body));
        else
            parsed = JSON.parse(body);
    }
    catch {
        send(response, 400);
        return;
    }
    try {
        const result = await route.handle(parsed, { target, headers: request.headers });
        send(response, result.status, result.contentType ? { 'Content-Type': result.contentType } : {}, result.body);
    }
    catch {
        send(response, 500);
    }
}
/** Reads the whole body, or gives up with `too-large` once it passes the limit. The rest of the body is drained. */
function readBody(request, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        request.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                tooLarge = true;
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => resolve(tooLarge ? 'too-large' : Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
    });
}
/** The path of a request target, or undefined when the target is not a URL, such as `//[`. */
function requestPath(target) {
    try {
        return new URL(target, 'http://127.0.0.1').pathname;
    }
    catch {
        return undefined;
    }
}
function sameToken(header, expected) {
    const given = Buffer.from(header);
    return given.length === expected.length && timingSafeEqual(given, expected);
}
function send(response, status, headers = {}, body) {
    response.writeHead(status, headers);
    response.end(body);
}
