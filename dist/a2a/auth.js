/**
 * Request credentials for a remote A2A agent. Secret values are resolved on
 * every call, so a `!command` or a gcloud token is fresh for each attempt.
 * A credential goes only to https or to loopback, and never into a header
 * value that contains a line break or NUL.
 */
import { execFile } from 'child_process';
import { oauthAccessToken } from './oauth.js';
import { isSecureEndpoint, resolveSecret } from './registry.js';
const GCLOUD_TIMEOUT_MS = 30_000;
/**
 * Hosts that google-credentials may send an access token to. Any other host is refused before gcloud runs. *.run.app is not
 * on the list: Cloud Run is multi-tenant, so any account can register a host there and receive the user's token.
 */
export function isGoogleOwnedHost(hostname) {
    return hostname.endsWith('.googleapis.com');
}
/** A resolved credential that becomes a header value. A line break or NUL would split the header, so it is refused and never printed. */
function headerValue(value, label) {
    if (/[\r\n\0]/.test(value))
        throw new Error(`${label} contains a line break or NUL and cannot be sent as a header value`);
    return value;
}
function runGcloudAccessToken(env) {
    return new Promise((resolve, reject) => {
        // On Windows gcloud is a .cmd file, which only a shell can start.
        execFile('gcloud', ['auth', 'print-access-token'], { env, timeout: GCLOUD_TIMEOUT_MS, windowsHide: true, shell: process.platform === 'win32' }, (error, stdout) => {
            if (error) {
                reject(new Error('gcloud auth print-access-token failed; run `gcloud auth login`'));
                return;
            }
            const token = stdout.trim();
            if (!token) {
                reject(new Error('gcloud auth print-access-token returned an empty token'));
                return;
            }
            resolve(token);
        });
    });
}
/**
 * Headers that authenticate one request to `url`. Returns an empty object when
 * the entry has no `auth` block. Throws (without a network request) when the
 * credential cannot be used for this URL.
 */
export async function buildAuthHeaders(agent, url, env = process.env, options = {}) {
    const auth = agent.auth;
    if (!auth)
        return {};
    // Checked before any secret is resolved or gcloud runs: a credential of any type goes only to https or to loopback.
    if (!isSecureEndpoint(url)) {
        throw new Error(`credentials are sent only over https or to loopback, not to ${new URL(url).origin}`);
    }
    const source = agent.source;
    switch (auth.type) {
        case 'apiKey': {
            const header = auth.name ?? 'X-API-Key';
            return { [header]: headerValue(await resolveSecret(auth.key, source, env), 'apiKey value') };
        }
        case 'http': {
            if ('token' in auth) {
                return { Authorization: `Bearer ${headerValue(await resolveSecret(auth.token, source, env), 'http token')}` };
            }
            if ('username' in auth) {
                const user = await resolveSecret(auth.username, source, env);
                const password = await resolveSecret(auth.password, source, env);
                return { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` };
            }
            return { Authorization: `${auth.scheme} ${headerValue(await resolveSecret(auth.value, source, env), 'http credential')}` };
        }
        case 'google-credentials': {
            const target = new URL(url);
            if (!isGoogleOwnedHost(target.hostname)) {
                throw new Error(`google-credentials is only sent to *.googleapis.com, not to ${target.hostname}`);
            }
            if (target.protocol !== 'https:') {
                throw new Error(`google-credentials is only sent over https, not to ${target.origin}`);
            }
            return { Authorization: `Bearer ${headerValue(await runGcloudAccessToken(env), 'gcloud access token')}` };
        }
        case 'oauth': {
            return { Authorization: `Bearer ${headerValue(await oauthAccessToken(agent, auth, env, options), 'OAuth access token')}` };
        }
    }
}
