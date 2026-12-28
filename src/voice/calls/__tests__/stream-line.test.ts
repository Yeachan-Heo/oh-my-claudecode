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

  it('runs each mark only for its own utterance', () => {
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
  });

  it('keeps two utterances apart: a cut while the second waits counts the first one as heard', () => {
    const line = open();
    line.play(tone(SECOND / 2));
    line.endUtterance(() => undefined);
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);

    // The first utterance plays from 0 to 500 ms and the second from 500 ms to 1500 ms. At 250 ms the callee has heard
    // 250 ms of the first one and none of the second one. Both are still waiting for their marks, so both are reported.
    vi.advanceTimersByTime(250);
    expect(line.clear()).toEqual({ heardMs: 250, sentMs: 1500 });
  });

  it('reports the heard part of the previous utterance and none of the one cut before it starts', () => {
    const line = open();
    line.play(tone(5 * SECOND));
    line.endUtterance(() => undefined);
    line.play(tone(3 * SECOND));
    vi.advanceTimersByTime(4000);
    expect(line.clear()).toEqual({ heardMs: 4000, sentMs: 8000 });
  });

  it('counts only the played pieces of an utterance that has a gap in its audio', () => {
    const line = open();
    line.play(tone(SECOND / 2));
    vi.advanceTimersByTime(2000);
    line.play(tone(3 * SECOND));
    // 500 ms played at 0, then silence until 2 s, then 200 ms of the second piece by 2.2 s.
    vi.advanceTimersByTime(200);
    expect(line.clear()).toEqual({ heardMs: 700, sentMs: 3500 });
  });

  it('does not report an utterance whose mark came back when the next one has no audio yet', () => {
    const line = open();
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);
    line.markReceived(twilio.nameOfLastMark());
    expect(line.clear()).toEqual({ heardMs: 0, sentMs: 0 });
  });

  it('reports the last ended utterance while its mark is pending and the next one has no audio yet', () => {
    const line = open();
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);
    vi.advanceTimersByTime(400);
    expect(line.clear()).toEqual({ heardMs: 400, sentMs: 1000 });
  });

  it('times the mark of an utterance that waits behind another from the end of the audio before it', () => {
    const line = open({ markGraceMs: 50 });
    const onPlayed = vi.fn();
    line.play(tone(10 * SECOND));
    line.endUtterance(() => undefined);
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);

    // The second utterance plays from 10 s to 11 s, so its mark is due at 11 s plus the grace time.
    vi.advanceTimersByTime(11 * 1000 + 49);
    expect(onPlayed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPlayed).toHaveBeenCalledTimes(1);
  });

  it('times the mark of an utterance with a gap from the end of its last piece', () => {
    const line = open({ markGraceMs: 50 });
    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    vi.advanceTimersByTime(2000);
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);

    // The last piece plays from 2 s to 3 s, so the mark is due at 3 s plus the grace time, not at 1 s.
    vi.advanceTimersByTime(1000 + 49);
    expect(onPlayed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPlayed).toHaveBeenCalledTimes(1);
  });

  it('starts audio sent after a clear at once, not behind the audio the clear dropped', () => {
    const line = open({ markGraceMs: 50 });
    line.play(tone(10 * SECOND));
    vi.advanceTimersByTime(1000);
    line.clear();

    const onPlayed = vi.fn();
    line.play(tone(SECOND));
    line.endUtterance(onPlayed);
    // The new second plays from 1 s to 2 s, so its mark is due at 2 s plus the grace time.
    vi.advanceTimersByTime(1000 + 49);
    expect(onPlayed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPlayed).toHaveBeenCalledTimes(1);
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

  it('reports the heard and sent time of every utterance whose mark has not come back', () => {
    const line = open();
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);
    line.play(tone(SECOND));
    line.endUtterance(() => undefined);

    // The first plays from 0 to 1 s and the second from 1 s to 2 s. At 1.5 s the callee has heard 1 s of the first one
    // and 0.5 s of the second one.
    vi.advanceTimersByTime(1500);
    expect(line.clear()).toEqual({ heardMs: 1500, sentMs: 2000 });
  });

  it('keeps the line working when a mark callback throws', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const line = open();
    const second = vi.fn();
    line.play(tone(SECOND / 2));
    line.endUtterance(() => {
      throw new Error('callback failed');
    });
    const firstName = twilio.nameOfLastMark();
    line.play(tone(SECOND / 2));
    line.endUtterance(second);
    const secondName = twilio.nameOfLastMark();

    expect(() => line.markReceived(firstName)).not.toThrow();
    expect(logged).toHaveBeenCalledTimes(1);
    line.markReceived(secondName);
    expect(second).toHaveBeenCalledTimes(1);
    logged.mockRestore();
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
