/**
 * Speech output over Fish Audio's live TTS socket. One socket serves one utterance. The next socket is opened as soon as
 * one is taken, so an utterance does not wait for the connection; text written before the socket is ready is queued.
 */
import type { FishSocket, Mouth, MouthOptions, OpenFishSocket, OpenMouth, Utterance } from './stream-ports.js';
import { bytesToPcm16 } from './ulaw.js';

const PATH = '/v1/tts/live';
const SAMPLE_RATE = 8000;

export const openMouth: OpenMouth = async (open: OpenFishSocket, options: MouthOptions): Promise<Mouth> => {
  let closed = false;
  let ahead: Promise<FishSocket> | null = null;
  const active = new Set<() => void>();

  /**
   * Opens a socket. If the socket opened ahead fails to open, or the server closes it while it idles, it is forgotten and
   * the next utterance opens a new one. A socket already taken by an utterance is not forgotten: that utterance rejects.
   */
  const openSocket = (): Promise<FishSocket> => {
    const link: Promise<FishSocket> = open(PATH, options.model).then(
      (socket) => {
        socket.onClose(() => {
          if (ahead === link) ahead = null;
        });
        return socket;
      },
      (error: unknown) => {
        if (ahead === link) ahead = null;
        throw error;
      },
    );
    // A failed open is reported by the utterance that takes it, not as an unhandled rejection.
    link.catch(() => {});
    return link;
  };

  ahead = openSocket();

  return {
    speak(onAudio) {
      if (closed) throw new Error('mouth is closed');
      const link = ahead ?? openSocket();
      ahead = openSocket();
      return startUtterance(link, options, onAudio, active);
    },
    close() {
      closed = true;
      for (const cancel of [...active]) cancel();
      ahead?.then((socket) => socket.close(), () => {});
      ahead = null;
    },
  };
};

function startUtterance(
  link: Promise<FishSocket>,
  options: MouthOptions,
  onAudio: (pcm: Int16Array) => void,
  active: Set<() => void>,
): Utterance {
  let resolveDone!: (outcome: 'finished' | 'cancelled') => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<'finished' | 'cancelled'>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  let socket: FishSocket | undefined;
  let settled = false;
  let ended = false;
  let carry = Buffer.alloc(0);
  const queued: Record<string, unknown>[] = [];

  /** Ends the utterance once: closes the socket and drops anything not yet sent. */
  const settle = (outcome: 'finished' | 'cancelled' | Error): void => {
    if (settled) return;
    settled = true;
    active.delete(cancel);
    queued.length = 0;
    socket?.close();
    if (outcome instanceof Error) rejectDone(outcome);
    else resolveDone(outcome);
  };

  const cancel = (): void => settle('cancelled');

  const send = (message: Record<string, unknown>): void => {
    if (socket) socket.send(message);
    else queued.push(message);
  };

  link.then(
    (ready) => {
      if (settled) {
        ready.close();
        return;
      }
      socket = ready;
      ready.onMessage((message) => {
        if (settled) return;
        if (message.event === 'audio') {
          // Samples are two bytes each; an odd byte waits for the next audio message.
          const bytes = Buffer.concat([carry, message.audio as Uint8Array]);
          const whole = bytes.length - (bytes.length % 2);
          carry = bytes.subarray(whole);
          if (whole > 0) onAudio(bytesToPcm16(bytes.subarray(0, whole)));
        } else if (message.event === 'finish') {
          if (message.reason === 'error') settle(new Error(`Fish finished with an error: ${String(message.message ?? 'no message')}`));
          else settle('finished');
        }
      });
      ready.onClose(() => settle(new Error('Fish socket closed before finish')));
      ready.send({
        event: 'start',
        request: { text: '', reference_id: options.voiceId, format: 'pcm', sample_rate: SAMPLE_RATE, latency: options.latency },
      });
      for (const message of queued) ready.send(message);
      queued.length = 0;
    },
    (error: unknown) => settle(error instanceof Error ? error : new Error(String(error))),
  );

  active.add(cancel);

  return {
    write(text) {
      if (settled || ended) return;
      send({ event: 'text', text });
    },
    end() {
      if (settled || ended) return;
      ended = true;
      send({ event: 'flush' });
      send({ event: 'stop' });
    },
    cancel,
    done,
  };
}
