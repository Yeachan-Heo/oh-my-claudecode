/**
 * Nova-3 words over Deepgram's /v1/listen: one socket per call, fed the same audio as Flux. The socket opens in the
 * background; audio and Finalize requests made before it is open wait in order. Each result is passed on with its span
 * and its words, both in seconds of audio sent to the socket. A failed socket is reported once, and nothing is sent to
 * it afterwards.
 */
import { connectWebSocket } from './ws.js';
const DEFAULT_BASE_URL = 'wss://api.deepgram.com';
const FINALIZE = JSON.stringify({ type: 'Finalize' });
const CLOSE_STREAM = JSON.stringify({ type: 'CloseStream' });
/** Nova-3 words for `apiKey`. The language is `pl-PL`; only its primary part goes to Nova-3 as `language`. */
export function novaWords(apiKey, options = {}) {
    const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    // The key never goes into a reason or an error message.
    const redact = (text) => (apiKey === '' ? text : text.split(apiKey).join('[key]'));
    return (language, events) => {
        const hint = language.split('-')[0];
        const url = `${baseUrl}/v1/listen?model=nova-3&language=${hint}&encoding=mulaw&sample_rate=8000&channels=1` +
            '&interim_results=true&endpointing=300&punctuate=true';
        let socket;
        let over = false;
        // Frames and Finalize requests made before the socket is open, in order.
        const outbox = [];
        const fail = (reason) => {
            if (over)
                return;
            over = true;
            outbox.length = 0;
            events.failed(redact(reason));
            socket?.close();
        };
        const onMessage = (text) => {
            if (over)
                return;
            const message = parseMessage(text);
            if (message === undefined)
                return;
            options.onMessage?.(message);
            if (message.type === 'Error') {
                fail(`Deepgram error: ${String(message.description ?? 'no description')}`);
                return;
            }
            if (message.type !== 'Results')
                return;
            const result = resultOf(message);
            if (result !== undefined)
                events.result(result);
        };
        connectWebSocket(url, { Authorization: `Token ${apiKey}` }).then((ws) => {
            // Closed while it was opening: the socket is closed as soon as it is up.
            if (over) {
                ws.close();
                return;
            }
            socket = ws;
            ws.on('message', onMessage);
            ws.on('close', () => fail('Deepgram connection closed'));
            for (const item of outbox.splice(0)) {
                if (item === 'finalize')
                    ws.send(FINALIZE);
                else
                    ws.sendBinary(item);
            }
        }, (error) => fail(error instanceof Error ? error.message : String(error)));
        return {
            hear(mulaw) {
                if (over)
                    return;
                if (socket === undefined)
                    outbox.push(Buffer.from(mulaw));
                else
                    socket.sendBinary(mulaw);
            },
            finalize() {
                if (over)
                    return;
                if (socket === undefined)
                    outbox.push('finalize');
                else
                    socket.send(FINALIZE);
            },
            close() {
                if (over)
                    return;
                over = true;
                outbox.length = 0;
                // A socket still opening is closed when it comes up; see the handler above.
                if (socket === undefined)
                    return;
                socket.send(CLOSE_STREAM);
                socket.close();
            },
        };
    };
}
/**
 * The result as a span with its words. A result that has a transcript but no word times gets the transcript as one
 * word over the span. Undefined when the message has no start.
 */
function resultOf(message) {
    const start = typeof message.start === 'number' ? message.start : undefined;
    if (start === undefined)
        return undefined;
    const duration = typeof message.duration === 'number' ? message.duration : 0;
    const end = start + duration;
    const alternative = message.channel?.alternatives?.[0];
    const words = [];
    for (const word of alternative?.words ?? []) {
        const text = String(word.punctuated_word ?? word.word ?? '').trim();
        if (text === '' || typeof word.start !== 'number' || typeof word.end !== 'number')
            continue;
        words.push({ text, start: word.start, end: word.end });
    }
    const transcript = typeof alternative?.transcript === 'string' ? alternative.transcript.trim() : '';
    if (words.length === 0 && transcript !== '')
        words.push({ text: transcript, start, end });
    return { start, end, isFinal: message.is_final === true, words };
}
/** The text as a JSON object, or undefined when it is not one. A malformed message is skipped. */
function parseMessage(text) {
    try {
        const value = JSON.parse(text);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
    }
    catch {
        return undefined;
    }
}
