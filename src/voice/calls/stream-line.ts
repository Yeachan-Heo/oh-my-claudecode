/**
 * The Twilio media stream of one call as a PhoneLine: 16-bit PCM in, mu-law media messages out. Each utterance ends with a
 * mark; Twilio sends the mark back once the audio before it has played. A mark that does not come back in time counts as
 * played. A clear drops the pending marks, so the marks Twilio returns afterwards do nothing.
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

/** The audio of one utterance: when its first audio was sent, and how many samples were sent since. */
interface Utterance {
  firstSentAt: number | undefined;
  sentSamples: number;
}

interface PendingMark {
  onPlayed: () => void;
  timer: ReturnType<typeof setTimeout>;
}

function msOf(samples: number): number {
  return (samples * 1000) / SAMPLE_RATE;
}

/** Opens the line for one stream. The socket stays owned by the caller, which reads it and passes the marks in. */
export function openStreamLine(twilio: WsConnection, streamSid: string, options: StreamLineOptions = {}): StreamLine {
  const graceMs = options.markGraceMs ?? DEFAULT_MARK_GRACE_MS;
  const pending = new Map<string, PendingMark>();
  let current: Utterance = { firstSentAt: undefined, sentSamples: 0 };
  // The most recent utterance that has had audio sent, open or ended. clear() reports on it.
  let latest: Utterance | undefined;
  let markCount = 0;
  let closed = false;

  const settle = (name: string): void => {
    const mark = pending.get(name);
    if (mark === undefined) return;
    pending.delete(name);
    clearTimeout(mark.timer);
    mark.onPlayed();
  };

  const forgetPending = (): void => {
    for (const mark of pending.values()) clearTimeout(mark.timer);
    pending.clear();
  };

  return {
    play(pcm: Int16Array): void {
      if (closed || pcm.length === 0) return;
      if (current.firstSentAt === undefined) {
        current.firstSentAt = Date.now();
        latest = current;
      }
      current.sentSamples += pcm.length;
      const payload = Buffer.from(pcm16ToUlaw(pcm)).toString('base64');
      twilio.send(JSON.stringify({ event: 'media', streamSid, media: { payload } }));
    },

    endUtterance(onPlayed: () => void): void {
      if (closed) return;
      const ended = current;
      current = { firstSentAt: undefined, sentSamples: 0 };
      const remainingMs =
        ended.firstSentAt === undefined ? 0 : Math.max(0, ended.firstSentAt + msOf(ended.sentSamples) - Date.now());
      markCount += 1;
      const name = `utterance-${markCount}`;
      const timer = setTimeout(() => settle(name), remainingMs + graceMs);
      pending.set(name, { onPlayed, timer });
      twilio.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }));
    },

    clear(): { heardMs: number; sentMs: number } {
      let report = { heardMs: 0, sentMs: 0 };
      if (latest !== undefined && latest.firstSentAt !== undefined) {
        const sentMs = msOf(latest.sentSamples);
        report = { heardMs: Math.min(Date.now() - latest.firstSentAt, sentMs), sentMs };
      }
      forgetPending();
      if (!closed) twilio.send(JSON.stringify({ event: 'clear', streamSid }));
      current = { firstSentAt: undefined, sentSamples: 0 };
      latest = undefined;
      return report;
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
