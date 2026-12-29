import { bytesToPcm16 } from './ulaw.js';
const PATH = '/v1/tts/live';
const SAMPLE_RATE = 8000;
/** How long Fish may stay silent after the text has ended before the utterance is given up. Each audio message restarts it. */
const SILENCE_LIMIT_MS = 5_000;
export const openMouth = (open, options) => openMouthWithSilenceLimit(open, options, SILENCE_LIMIT_MS);
/** `openMouth` with another silence limit after the text ends. Tests use a short one. */
export async function openMouthWithSilenceLimit(open, options, silenceMs) {
    let closed = false;
    let ahead = null;
    const active = new Set();
    /**
     * Opens a socket. If the socket opened ahead fails to open, or the server closes it while it idles, it is forgotten and
     * the next utterance opens a new one. A socket already taken by an utterance is not forgotten: that utterance rejects.
     */
    const openSocket = () => {
        const link = open(PATH, options.model).then((socket) => {
            socket.onClose(() => {
                if (ahead === link)
                    ahead = null;
            });
            return socket;
        }, (error) => {
            if (ahead === link)
                ahead = null;
            throw error;
        });
        // A failed open is reported by the utterance that takes it, not as an unhandled rejection.
        link.catch(() => { });
        return link;
    };
    ahead = openSocket();
    return {
        speak(onAudio) {
            if (closed)
                throw new Error('mouth is closed');
            const link = ahead ?? openSocket();
            ahead = openSocket();
            return startUtterance(link, options, onAudio, active, silenceMs);
        },
        close() {
            closed = true;
            for (const cancel of [...active])
                cancel();
            ahead?.then((socket) => socket.close(), () => { });
            ahead = null;
        },
    };
}
function startUtterance(link, options, onAudio, active, silenceMs) {
    let resolveDone;
    let rejectDone;
    const done = new Promise((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });
    // A caller that does not listen for the outcome must not turn a rejection into an unhandled one. The caller still gets
    // the rejection from `done`.
    done.catch(() => { });
    let socket;
    let settled = false;
    let ended = false;
    let carry = Buffer.alloc(0);
    let silenceTimer;
    const queued = [];
    /** Ends the utterance once: closes the socket and drops anything not yet sent. */
    const settle = (outcome) => {
        if (settled)
            return;
        settled = true;
        clearTimeout(silenceTimer);
        active.delete(cancel);
        queued.length = 0;
        socket?.close();
        if (outcome instanceof Error)
            rejectDone(outcome);
        else
            resolveDone(outcome);
    };
    const cancel = () => settle('cancelled');
    /** Starts the wait for Fish to finish again. Runs when the text ends and on every audio message after that. */
    const armSilenceTimer = () => {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => settle(new Error(`Fish stayed silent for ${silenceMs} ms after the text ended`)), silenceMs);
    };
    const send = (message) => {
        if (socket)
            socket.send(message);
        else
            queued.push(message);
    };
    link.then((ready) => {
        if (settled) {
            ready.close();
            return;
        }
        socket = ready;
        ready.onMessage((message) => {
            if (settled)
                return;
            if (message.event === 'audio') {
                const audio = message.audio;
                if (!(audio instanceof Uint8Array)) {
                    settle(new Error('Fish sent an audio message without audio bytes'));
                    return;
                }
                // An empty frame carries no samples. It is ignored and does not count as Fish still talking.
                if (audio.length === 0)
                    return;
                if (ended)
                    armSilenceTimer();
                // Samples are two bytes each; an odd byte waits for the next audio message.
                const bytes = Buffer.concat([carry, audio]);
                const whole = bytes.length - (bytes.length % 2);
                carry = bytes.subarray(whole);
                if (whole > 0)
                    onAudio(bytesToPcm16(bytes.subarray(0, whole)));
            }
            else if (message.event === 'finish') {
                if (message.reason === 'error')
                    settle(new Error(`Fish finished with an error: ${String(message.message ?? 'no message')}`));
                else
                    settle('finished');
            }
        });
        ready.onClose(() => settle(new Error('Fish socket closed before finish')));
        ready.send({
            event: 'start',
            request: { text: '', reference_id: options.voiceId, format: 'pcm', sample_rate: SAMPLE_RATE, latency: options.latency },
        });
        for (const message of queued)
            ready.send(message);
        queued.length = 0;
        // The text may have ended while the socket was opening; the silence wait starts only now.
        if (ended)
            armSilenceTimer();
    }, (error) => settle(error instanceof Error ? error : new Error(String(error))));
    active.add(cancel);
    return {
        write(text) {
            if (settled || ended)
                return;
            send({ event: 'text', text });
        },
        end() {
            if (settled || ended)
                return;
            ended = true;
            send({ event: 'flush' });
            send({ event: 'stop' });
            // Without a socket the wait starts when the socket opens and the queued text is sent.
            if (socket)
                armSilenceTimer();
        },
        cancel,
        done,
    };
}
