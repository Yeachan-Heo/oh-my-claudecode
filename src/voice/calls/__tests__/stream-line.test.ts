import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStreamLine, type StreamLine } from '../stream-line.js';
import { pcm16ToUlaw } from '../ulaw.js';
import type { WsConnection } from '../ws.js';

/** An in-memory stand-in for the Twilio socket: it keeps every text message the line sends. */
class FakeTwilio {
  readonly sent: Array<Record<string, unknown>> = [];

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  eventsOf(event: string): Array<Record<string, unknown>> {
    return this.sent.filter((message) => message.event === event);
  }

  nameOfLastMark(): string {
    const marks = this.eventsOf('mark');
    const last = marks[marks.length - 1];
    if (last === undefined) throw new Error('no mark was sent');
    return (last.mark as { name: string }).name;
  }
}

const SID = 'MZ-test-stream';
// 8000 samples at 8 kHz is one second of audio.
const SECOND = 8000;

function tone(samples: number): Int16Array {
  return new Int16Array(samples).fill(1000);
}

describe('stream line to Twilio', () => {
  let twilio: FakeTwilio;

  beforeEach(() => {
    vi.useFakeTimers();
    twilio = new FakeTwilio();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function open(options?: { markGraceMs?: number }): StreamLine {
    return openStreamLine(twilio as unknown as WsConnection, SID, options);
  }

  it('sends each played chunk as one mu-law media message on the stream', () => {
    const line = open();
    const pcm = new Int16Array([0, 1000, -1000, 8000]);
    line.play(pcm);
    expect(twilio.sent).toEqual([
      { event: 'media', streamSid: SID, media: { payload: Buffer.from(pcm16ToUlaw(pcm)).toString('base64') } },
    ]);
  });

  it('sends nothing for an empty chunk', () => {
    open().play(new Int16Array(0));
    expect(twilio.sent).toEqual([]);
  });

  it('runs onPlayed once when the mark comes back, and ignores a repeated or unknown mark', () => {
    const line = open();
    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    expect(twilio.eventsOf('mark')).toEqual([{ event: 'mark', streamSid: SID, mark: { name: twilio.nameOfLastMark() } }]);
    expect(onPlayed).not.toHaveBeenCalled();

    line.markReceived('no-such-mark');
    expect(onPlayed).not.toHaveBeenCalled();

    line.markReceived(twilio.nameOfLastMark());
    line.markReceived(twilio.nameOfLastMark());
    expect(onPlayed).toHaveBeenCalledTimes(1);
  });

  it('never runs onPlayed for a mark that is cleared, even when Twilio returns it afterwards', () => {
    const line = open();
    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    const name = twilio.nameOfLastMark();

    line.clear();
    expect(twilio.eventsOf('clear')).toEqual([{ event: 'clear', streamSid: SID }]);
    line.markReceived(name);
    vi.advanceTimersByTime(10 * 1000);
    expect(onPlayed).not.toHaveBeenCalled();
  });

  it('reports heard time for an utterance cut in the middle', () => {
    const line = open();
    line.play(tone(SECOND));
    vi.advanceTimersByTime(400);
    expect(line.clear()).toEqual({ heardMs: 400, sentMs: 1000 });
  });

  it('reports nothing heard for an utterance cut before any audio', () => {
    const line = open();
    expect(line.clear()).toEqual({ heardMs: 0, sentMs: 0 });
  });

  it('reports nothing heard when the cut comes right after the first audio was sent', () => {
    const line = open();
    line.play(tone(SECOND / 10));
    expect(line.clear()).toEqual({ heardMs: 0, sentMs: 100 });
  });

  it('reports the whole utterance when it was cut after its end', () => {
    const line = open();
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);
    vi.advanceTimersByTime(1500);
    expect(line.clear()).toEqual({ heardMs: 1000, sentMs: 1000 });
  });

  it('keeps two utterances apart: each mark runs its own callback and clear reports the second', () => {
    const line = open();
    const firstPlayed = vi.fn();
    const secondPlayed = vi.fn();
    line.play(tone(SECOND / 2));
    line.endUtterance(firstPlayed);
    const firstName = twilio.nameOfLastMark();
    line.play(tone(SECOND));
    line.endUtterance(secondPlayed);
    const secondName = twilio.nameOfLastMark();
    expect(secondName).not.toBe(firstName);

    line.markReceived(firstName);
    expect(firstPlayed).toHaveBeenCalledTimes(1);
    expect(secondPlayed).not.toHaveBeenCalled();

    line.markReceived(secondName);
    expect(secondPlayed).toHaveBeenCalledTimes(1);
    expect(firstPlayed).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(250);
    expect(line.clear()).toEqual({ heardMs: 250, sentMs: 1000 });
  });

  it('counts an utterance as played when its mark does not come back in time', () => {
    const line = open({ markGraceMs: 50 });
    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    const name = twilio.nameOfLastMark();

    // The remaining audio is one second, so the deadline is one second plus the grace time.
    vi.advanceTimersByTime(1049);
    expect(onPlayed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPlayed).toHaveBeenCalledTimes(1);

    // A mark that comes back after the deadline does not run the callback a second time.
    line.markReceived(name);
    vi.advanceTimersByTime(10 * 1000);
    expect(onPlayed).toHaveBeenCalledTimes(1);
  });

  it('does nothing after close: no timers, no callbacks, no more messages', () => {
    const line = open({ markGraceMs: 50 });
    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    const name = twilio.nameOfLastMark();
    const sentBefore = twilio.sent.length;

    line.close();
    line.markReceived(name);
    vi.advanceTimersByTime(10 * 1000);
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    line.clear();
    expect(onPlayed).not.toHaveBeenCalled();
    expect(twilio.sent).toHaveLength(sentBefore);
  });
});
