/**
 * Requests to speech providers and the reading of their audio replies: one POST with the status check, the bounded
 * body and the short, redacted message of an error reply.
 */
import { redactTokens } from '../../notifications/redact.js';
import { frameUntrusted } from '../tool-output.js';
/** One speech request ends after this long. */
export const TTS_TIMEOUT_MS = 60 * 1000;
/** A reply larger than this is refused (32 MiB). */
export const TTS_REPLY_MAX_BYTES = 32 * 1024 * 1024;
const ERROR_EXCERPT_CHARS = 300;
/** A non-2xx reply is read only this far: its text is cut to ERROR_EXCERPT_CHARS anyway. */
const ERROR_READ_MAX_BYTES = 4 * 1024;
/**
 * Masks the literal key first, then the key shapes, so a key the provider echoes back does not reach the model. The
 * order matters: the shape rule would rewrite the key before the literal match.
 */
export function maskSecrets(text, apiKey) {
    const literal = apiKey ? text.split(apiKey).join('[redacted]') : text;
    return redactTokens(literal, { keyShapes: true });
}
/** The body as bytes. Refused, and the stream cancelled, once it passes TTS_REPLY_MAX_BYTES. */
export async function readReplyBytes(response) {
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > TTS_REPLY_MAX_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('The speech reply is larger than 32 MB.');
    }
    if (!response.body)
        return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        total += value.byteLength;
        if (total > TTS_REPLY_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new Error('The speech reply is larger than 32 MB.');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}
/** The first ERROR_READ_MAX_BYTES of an error reply. The rest is cancelled unread. */
async function readErrorBytes(response) {
    if (!response.body)
        return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < ERROR_READ_MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done)
            break;
        chunks.push(value);
        total += value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    return Buffer.concat(chunks).subarray(0, ERROR_READ_MAX_BYTES);
}
/**
 * One POST that returns audio, limited to TTS_TIMEOUT_MS from the start of the request. A non-2xx reply throws
 * `<label> failed (<status>): <excerpt>`, where the reply text is masked, cut to 300 characters and framed as an
 * untrusted CLI response. An empty audio reply is an error.
 */
export async function postForAudio(url, headers, body, label, apiKey) {
    const signal = AbortSignal.timeout(TTS_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });
        if (!response.ok) {
            const excerpt = maskSecrets((await readErrorBytes(response)).toString('utf8'), apiKey).slice(0, ERROR_EXCERPT_CHARS);
            throw new Error(`${label} failed (${response.status}): ${frameUntrusted(excerpt, { tool: 'tts', source: 'reply' })}`);
        }
        const bytes = await readReplyBytes(response);
        if (bytes.length === 0)
            throw new Error(`${label} returned no audio.`);
        return bytes;
    }
    catch (error) {
        if (signal.aborted)
            throw new Error(`${label} did not finish within ${TTS_TIMEOUT_MS / 1000} seconds.`);
        throw error;
    }
}
