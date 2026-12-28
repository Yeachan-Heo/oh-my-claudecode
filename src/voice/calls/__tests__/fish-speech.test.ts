import { describe, expect, it } from 'vitest';
import { openMouth, openMouthWithSilenceLimit } from '../fish-speech.js';
import type { FishSocket, MouthOptions, OpenFishSocket } from '../stream-ports.js';

const options: MouthOptions = { voiceId: 'voice-test', model: 'model-test', latency: 'low' };

/** An in-memory socket: the test feeds it messages and decides when the server closes it. */
class FakeSocket implements FishSocket {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  private messageListeners: Array<(message: Record<string, unknown>) => void> = [];
  private closeListeners: Array<() => void> = [];

  send(message: Record<string, unknown>): void {
    this.sent.push(message);
  }

  onMessage(listener: (message: Record<string, unknown>) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    this.closed = true;
  }

  receive(message: Record<string, unknown>): void {
    for (const listener of this.messageListeners) listener(message);
  }

  closeFromServer(): void {
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }
}

/**
 * A fake Fish: every open attempt takes the next slot in `sockets`; while held, opens stay pending until released.
 * The next `failOpens` attempts reject once released, and their slot holds a socket that is never used.
 */
function fakeFish() {
  const sockets: FakeSocket[] = [];
  const opens: Array<{ path: string; model: string }> = [];
  let gate: Promise<void> | undefined;
  let release: () => void = () => {};
  let failures = 0;
  const open: OpenFishSocket = async (path, model) => {
    opens.push({ path, model });
    const socket = new FakeSocket();
    sockets.push(socket);
    const failing = failures > 0;
    if (failing) failures -= 1;
    await gate;
    if (failing) throw new Error('Fish unreachable');
    return socket;
  };
  return {
    open,
    sockets,
    opens,
    failOpens(count: number): void {
      failures = count;
    },
    holdOpens(): void {
      gate = new Promise((resolve) => {
        release = resolve;
      });
    },
    releaseOpens(): void {
      release();
      gate = undefined;
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const audio = (...bytes: number[]) => ({ event: 'audio', audio: new Uint8Array(bytes) });

/** Records unhandled promise rejections until `stop` is called. */
function watchUnhandled() {
  const reasons: unknown[] = [];
  const listener = (reason: unknown) => {
    reasons.push(reason);
  };
  process.on('unhandledRejection', listener);
  return { reasons, stop: () => process.off('unhandledRejection', listener) };
}

describe('openMouth', () => {
  it('sends start, text, flush and stop in order, with the voice and format in start', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    utterance.write('hello ');
    utterance.write('there');
    utterance.end();
    await tick();

    expect(fish.opens[0]).toEqual({ path: '/v1/tts/live', model: 'model-test' });
    expect(fish.sockets[0].sent).toEqual([
      { event: 'start', request: { text: '', reference_id: 'voice-test', format: 'pcm', sample_rate: 8000, latency: 'low' } },
      { event: 'text', text: 'hello ' },
      { event: 'text', text: 'there' },
      { event: 'flush' },
      { event: 'stop' },
    ]);
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('keeps text written before the socket opens, in order', async () => {
    const fish = fakeFish();
    fish.holdOpens();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    utterance.write('first ');
    utterance.write('second');
    utterance.end();
    expect(fish.sockets[0].sent).toEqual([]);

    fish.releaseOpens();
    await tick();
    expect(fish.sockets[0].sent.map((message) => message.event)).toEqual(['start', 'text', 'text', 'flush', 'stop']);
    expect(fish.sockets[0].sent.slice(1, 3)).toEqual([
      { event: 'text', text: 'first ' },
      { event: 'text', text: 'second' },
    ]);
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('carries an odd byte over to the next audio message', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const chunks: number[][] = [];
    const utterance = mouth.speak((pcm) => chunks.push(Array.from(pcm)));
    await tick();

    fish.sockets[0].receive(audio(1, 0, 2));
    fish.sockets[0].receive(audio(0, 3, 0));
    fish.sockets[0].receive(audio(5));
    expect(chunks).toEqual([[1], [2, 3]]);

    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('delivers no audio after cancel and closes the socket', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const chunks: number[][] = [];
    const utterance = mouth.speak((pcm) => chunks.push(Array.from(pcm)));
    await tick();

    fish.sockets[0].receive(audio(1, 0));
    utterance.cancel();
    fish.sockets[0].receive(audio(2, 0));

    expect(chunks).toEqual([[1]]);
    expect(fish.sockets[0].closed).toBe(true);
    await expect(utterance.done).resolves.toBe('cancelled');
  });

  it('gives the next utterance the socket opened ahead', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const first = mouth.speak(() => {});
    await tick();
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(first.done).resolves.toBe('finished');

    const second = mouth.speak(() => {});
    await tick();

    expect(fish.sockets).toHaveLength(3);
    expect(fish.sockets[1].sent[0]).toMatchObject({ event: 'start' });
    fish.sockets[1].receive({ event: 'finish', reason: 'stop' });
    await expect(second.done).resolves.toBe('finished');
  });

  it('rejects done with the message of a Fish error', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    await tick();

    fish.sockets[0].receive({ event: 'finish', reason: 'error', message: 'voice unavailable' });
    await expect(utterance.done).rejects.toThrow('voice unavailable');
  });

  it('rejects done when the socket closes before finish', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    await tick();

    fish.sockets[0].closeFromServer();
    await expect(utterance.done).rejects.toThrow('closed before finish');
  });

  it('replaces an idle socket that the server closed, without an error', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    await tick();
    fish.sockets[0].closeFromServer();

    const utterance = mouth.speak(() => {});
    await tick();

    expect(fish.sockets[0].sent).toEqual([]);
    expect(fish.sockets[1].sent[0]).toMatchObject({ event: 'start' });
    fish.sockets[1].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('closes the idle socket on close()', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    mouth.close();
    await tick();

    expect(fish.sockets[0].closed).toBe(true);
  });

  it('closes every socket on close(), including one still opening, and refuses new utterances', async () => {
    const fish = fakeFish();
    fish.holdOpens();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    expect(fish.sockets).toHaveLength(2);

    mouth.close();
    expect(() => mouth.speak(() => {})).toThrow('mouth is closed');
    fish.releaseOpens();
    await tick();

    expect(fish.sockets.every((socket) => socket.closed)).toBe(true);
    await expect(utterance.done).resolves.toBe('cancelled');
  });

  it('forgets the socket opened ahead when it fails to open, and the next utterance opens a new one', async () => {
    const fish = fakeFish();
    const unhandled = watchUnhandled();
    fish.failOpens(1);
    const mouth = await openMouth(fish.open, options);
    await tick();

    const utterance = mouth.speak(() => {});
    await tick();

    expect(fish.sockets).toHaveLength(3);
    expect(fish.sockets[0].sent).toEqual([]);
    expect(fish.sockets[1].sent[0]).toMatchObject({ event: 'start' });
    fish.sockets[1].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
    await tick();
    unhandled.stop();
    expect(unhandled.reasons).toEqual([]);
  });

  it('rejects done when the utterance opens its own socket and that open fails', async () => {
    const fish = fakeFish();
    const unhandled = watchUnhandled();
    fish.failOpens(2);
    const mouth = await openMouth(fish.open, options);
    await tick();

    const utterance = mouth.speak(() => {});
    await expect(utterance.done).rejects.toThrow('Fish unreachable');
    await tick();
    unhandled.stop();
    expect(unhandled.reasons).toEqual([]);
  });

  it('rejects done when the socket it took from ahead fails to open', async () => {
    const fish = fakeFish();
    const unhandled = watchUnhandled();
    fish.failOpens(1);
    fish.holdOpens();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    expect(fish.sockets).toHaveLength(2);

    fish.releaseOpens();
    await expect(utterance.done).rejects.toThrow('Fish unreachable');
    await tick();
    unhandled.stop();
    expect(unhandled.reasons).toEqual([]);
  });

  it('sends text written after the socket is open, in order', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const utterance = mouth.speak(() => {});
    await tick();

    utterance.write('one ');
    utterance.write('two ');
    utterance.write('three');
    utterance.end();
    expect(fish.sockets[0].sent).toEqual([
      { event: 'start', request: { text: '', reference_id: 'voice-test', format: 'pcm', sample_rate: 8000, latency: 'low' } },
      { event: 'text', text: 'one ' },
      { event: 'text', text: 'two ' },
      { event: 'text', text: 'three' },
      { event: 'flush' },
      { event: 'stop' },
    ]);
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('rejects done when Fish stays silent after the text ends, and closes the socket', async () => {
    const fish = fakeFish();
    const mouth = await openMouthWithSilenceLimit(fish.open, options, 30);
    const utterance = mouth.speak(() => {});
    await tick();

    utterance.write('hello');
    utterance.end();
    await expect(utterance.done).rejects.toThrow('stayed silent');
    expect(fish.sockets[0].closed).toBe(true);
  });

  it('does not give up while audio keeps arriving after the text ends', async () => {
    const fish = fakeFish();
    const mouth = await openMouthWithSilenceLimit(fish.open, options, 100);
    const utterance = mouth.speak(() => {});
    await tick();

    utterance.end();
    for (let i = 0; i < 15; i += 1) {
      await sleep(10);
      fish.sockets[0].receive(audio(1, 0));
    }
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('does not report an unhandled rejection when nobody listens for done', async () => {
    const fish = fakeFish();
    const unhandled = watchUnhandled();
    const mouth = await openMouth(fish.open, options);
    mouth.speak(() => {});
    await tick();

    fish.sockets[0].closeFromServer();
    await sleep(10);
    unhandled.stop();
    expect(unhandled.reasons).toEqual([]);
  });

  it('rejects done on an audio message with no audio field, or with text instead of bytes', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const first = mouth.speak(() => {});
    await tick();
    fish.sockets[0].receive({ event: 'audio' });
    await expect(first.done).rejects.toThrow('without audio bytes');

    const second = mouth.speak(() => {});
    await tick();
    fish.sockets[1].receive({ event: 'audio', audio: 'hello' });
    await expect(second.done).rejects.toThrow('without audio bytes');
  });

  it('ignores an empty audio message and keeps waiting for finish', async () => {
    const fish = fakeFish();
    const mouth = await openMouth(fish.open, options);
    const chunks: number[][] = [];
    const utterance = mouth.speak((pcm) => chunks.push(Array.from(pcm)));
    await tick();

    fish.sockets[0].receive(audio());
    expect(chunks).toEqual([]);
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('starts the silence wait only once the socket is open, so a slow open does not reject the utterance', async () => {
    const fish = fakeFish();
    fish.holdOpens();
    const mouth = await openMouthWithSilenceLimit(fish.open, options, 30);
    const utterance = mouth.speak(() => {});
    utterance.write('hello');
    utterance.end();

    await sleep(80);
    fish.releaseOpens();
    await tick();
    expect(fish.sockets[0].sent.map((message) => message.event)).toEqual(['start', 'text', 'flush', 'stop']);
    fish.sockets[0].receive({ event: 'finish', reason: 'stop' });
    await expect(utterance.done).resolves.toBe('finished');
  });

  it('does not restart the silence timer on an empty audio message', async () => {
    const fish = fakeFish();
    const mouth = await openMouthWithSilenceLimit(fish.open, options, 40);
    const utterance = mouth.speak(() => {});
    await tick();

    utterance.end();
    let outcome = 'pending';
    utterance.done.then(
      () => {
        outcome = 'finished';
      },
      (error: Error) => {
        outcome = error.message;
      },
    );
    await sleep(25);
    fish.sockets[0].receive(audio());
    await sleep(25);
    expect(outcome).toContain('stayed silent');
  });
});
