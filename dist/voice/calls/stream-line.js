import { pcm16ToUlaw } from './ulaw.js';
const SAMPLE_RATE = 8000;
const DEFAULT_MARK_GRACE_MS = 3000;
function msOf(samples) {
    return (samples * 1000) / SAMPLE_RATE;
}
function emptyUtterance() {
    return { spans: [], sentSamples: 0 };
}
/** Milliseconds of the utterance that had played by `now`. Gaps between its spans are not counted. */
function heardMsOf(utterance, now) {
    let heard = 0;
    for (const span of utterance.spans)
        heard += Math.min(Math.max(now - span.start, 0), span.end - span.start);
    return heard;
}
/** Opens the line for one stream. The socket stays owned by the caller, which reads it and passes the marks in. */
export function openStreamLine(twilio, streamSid, options = {}) {
    const graceMs = options.markGraceMs ?? DEFAULT_MARK_GRACE_MS;
    const pending = new Map();
    // Epoch ms at which the audio sent so far ends. The next piece starts no earlier than this.
    let playedUntil = 0;
    let current = emptyUtterance();
    // Ended utterances with audio whose mark has not come back, by mark position. clear() reports them with the open one.
    const unsettled = new Map();
    let markCount = 0;
    let closed = false;
    const settle = (name) => {
        const mark = pending.get(name);
        if (mark === undefined)
            return;
        pending.delete(name);
        clearTimeout(mark.timer);
        // Twilio plays in order, so the return of this mark also settles every earlier utterance.
        for (const seq of unsettled.keys())
            if (seq <= mark.seq)
                unsettled.delete(seq);
        try {
            mark.onPlayed();
        }
        catch (error) {
            console.error('[omc-voice] a stream mark callback failed:', error);
        }
    };
    const forgetPending = () => {
        for (const mark of pending.values())
            clearTimeout(mark.timer);
        pending.clear();
    };
    return {
        play(pcm) {
            if (closed || pcm.length === 0)
                return;
            const start = Math.max(Date.now(), playedUntil);
            const end = start + msOf(pcm.length);
            playedUntil = end;
            const last = current.spans[current.spans.length - 1];
            if (last !== undefined && last.end === start) {
                last.end = end;
            }
            else {
                current.spans.push({ start, end });
            }
            current.sentSamples += pcm.length;
            const payload = Buffer.from(pcm16ToUlaw(pcm)).toString('base64');
            twilio.send(JSON.stringify({ event: 'media', streamSid, media: { payload } }));
        },
        endUtterance(onPlayed) {
            if (closed)
                return;
            const ended = current;
            current = emptyUtterance();
            markCount += 1;
            const name = `utterance-${markCount}`;
            if (ended.sentSamples > 0)
                unsettled.set(markCount, ended);
            // The mark comes back once all audio sent so far has played, so its deadline is the end of that audio.
            const remainingMs = Math.max(0, playedUntil - Date.now());
            const timer = setTimeout(() => settle(name), remainingMs + graceMs);
            pending.set(name, { seq: markCount, onPlayed, timer });
            twilio.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }));
        },
        clear() {
            const now = Date.now();
            let heardMs = 0;
            let sentSamples = 0;
            for (const utterance of [...unsettled.values(), current]) {
                heardMs += heardMsOf(utterance, now);
                sentSamples += utterance.sentSamples;
            }
            forgetPending();
            if (!closed)
                twilio.send(JSON.stringify({ event: 'clear', streamSid }));
            playedUntil = 0;
            current = emptyUtterance();
            unsettled.clear();
            return { heardMs, sentMs: msOf(sentSamples) };
        },
        markReceived(name) {
            if (closed)
                return;
            settle(name);
        },
        close() {
            if (closed)
                return;
            closed = true;
            forgetPending();
        },
    };
}
