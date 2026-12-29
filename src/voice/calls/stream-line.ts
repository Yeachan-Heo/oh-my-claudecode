/**
 * The Twilio media stream of one call as a PhoneLine: 16-bit PCM in, mu-law media messages out. Each utterance ends with a
 * mark; Twilio sends the mark back once the audio before it has played. A mark that does not come back in time counts as
 * played. A clear drops the pending marks, so the marks Twilio returns afterwards do nothing. Twilio plays the audio in
 * order, so each piece starts when the audio sent before it ends; the mark timers and the heard time follow that timeline.
 */
import type { PhoneLine } from './stream-ports.js';
import { pcm16ToUlaw } from './ulaw.js';
import type { WsConnection } from './ws.js';

const SAMPLE_RATE = 8000;
const DEFAULT_MARK_GRACE_MS = 3000;

export interface StreamLineOptions {
  /** Time allowed for a mark after the remaining audio has played. Tests pass a short value. */
  markGraceMs?: number;
}

/** A PhoneLine that also takes the mark messages read from the Twilio socket. */
export interface StreamLine extends PhoneLine {
  /** Called by the call session for each Twilio `mark` message. A name that is not pending is ignored. */
  markReceived(name: string): void;
}

/** A stretch of time in which audio plays, in epoch milliseconds. */
interface Span {
  start: number;
  end: number;
}

/** The audio of one utterance: the spans it plays in, and how many samples were sent. A gap in the audio starts a new span. */
interface Utterance {
  spans: Span[];
  sentSamples: number;
}

interface PendingMark {
  /** Position of the mark among the marks sent. Twilio plays in order, so a returned mark settles every earlier one too. */
  seq: number;
  onPlayed: () => void;
  timer: ReturnType<typeof setTimeout>;
}

function msOf(samples: number): number {
  return (samples * 1000) / SAMPLE_RATE;
}

function emptyUtterance(): Utterance {
  return { spans: [], sentSamples: 0 };
}

/** Milliseconds of the utterance that had played by `now`. Gaps between its spans are not counted. */
function heardMsOf(utterance: Utterance, now: number): number {
  let heard = 0;
  for (const span of utterance.spans) heard += Math.min(Math.max(now - span.start, 0), span.end - span.start);
  return heard;
}

/** Opens the line for one stream. The socket stays owned by the caller, which reads it and passes the marks in. */
export function openStreamLine(twilio: WsConnection, streamSid: string, options: StreamLineOptions = {}): StreamLine {
  const graceMs = options.markGraceMs ?? DEFAULT_MARK_GRACE_MS;
  const pending = new Map<string, PendingMark>();
  // Epoch ms at which the audio sent so far ends. The next piece starts no earlier than this.
  let playedUntil = 0;
  let current = emptyUtterance();
  // Ended utterances with audio whose mark has not come back, by mark position. clear() reports them with the open one.
  const unsettled = new Map<number, Utterance>();
  let markCount = 0;
  let closed = false;

  const settle = (name: string): void => {
    const mark = pending.get(name);
    if (mark === undefined) return;
    pending.delete(name);
    clearTimeout(mark.timer);
    // Twilio plays in order, so the return of this mark also settles every earlier utterance.
    for (const seq of unsettled.keys()) if (seq <= mark.seq) unsettled.delete(seq);
    try {
      mark.onPlayed();
    } catch (error) {
      console.error('[omc-voice] a stream mark callback failed:', error);
    }
  };

  const forgetPending = (): void => {
    for (const mark of pending.values()) clearTimeout(mark.timer);
    pending.clear();
  };

  return {
    play(pcm: Int16Array): void {
      if (closed || pcm.length === 0) return;
      const start = Math.max(Date.now(), playedUntil);
      const end = start + msOf(pcm.length);
      playedUntil = end;
      const last = current.spans[current.spans.length - 1];
      if (last !== undefined && last.end === start) {
        last.end = end;
      } else {
        current.spans.push({ start, end });
      }
      current.sentSamples += pcm.length;
      const payload = Buffer.from(pcm16ToUlaw(pcm)).toString('base64');
      twilio.send(JSON.stringify({ event: 'media', streamSid, media: { payload } }));
    },

    endUtterance(onPlayed: () => void): void {
      if (closed) return;
      const ended = current;
      current = emptyUtterance();
      markCount += 1;
      const name = `utterance-${markCount}`;
      if (ended.sentSamples > 0) unsettled.set(markCount, ended);
      // The mark comes back once all audio sent so far has played, so its deadline is the end of that audio.
      const remainingMs = Math.max(0, playedUntil - Date.now());
      const timer = setTimeout(() => settle(name), remainingMs + graceMs);
      pending.set(name, { seq: markCount, onPlayed, timer });
      twilio.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }));
    },

    clear(): { heardMs: number; sentMs: number } {
      const now = Date.now();
      let heardMs = 0;
      let sentSamples = 0;
      for (const utterance of [...unsettled.values(), current]) {
        heardMs += heardMsOf(utterance, now);
        sentSamples += utterance.sentSamples;
      }
      forgetPending();
      if (!closed) twilio.send(JSON.stringify({ event: 'clear', streamSid }));
      playedUntil = 0;
      current = emptyUtterance();
      unsettled.clear();
      return { heardMs, sentMs: msOf(sentSamples) };
    },

    markReceived(name: string): void {
      if (closed) return;
      settle(name);
    },

    close(): void {
      if (closed) return;
      closed = true;
      forgetPending();
    },
  };
}
