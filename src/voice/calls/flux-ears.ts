/**
 * Speech input over Deepgram Flux. One socket serves one call. Twilio's 20 ms mu-law pieces are joined into 80 ms frames
 * and sent as binary messages; Flux turn events go to the caller as they arrive. Nothing is reported after close() or
 * after a failure.
 */
import type { Ears, EarsEvents, OpenEars } from './stream-ports.js';
import { connectWebSocket, type WsConnection } from './ws.js';

const DEFAULT_BASE_URL = 'wss://api.deepgram.com';
/** 80 ms of 8 kHz mu-law, one byte per sample. */
const FRAME_BYTES = 640;
/** Time without any message from Flux, while audio is sent, after which the ears fail. */
const DEFAULT_IDLE_TIMEOUT_MS = 5000;

export interface FluxOptions {
  /** Address without the path. Tests point this at a local server. */
  baseUrl?: string;
  /** Time without any message from Flux, while audio is sent, after which the ears fail. Tests pass a shorter value. */
  idleTimeoutMs?: number;
}

/** Flux speech input for `apiKey`. The language is `pl-PL`; only its primary part goes to Flux as `language_hint`. */
export function fluxEars(apiKey: string, options: FluxOptions = {}): OpenEars {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  // The key never goes into a reason or an error message.
  const redact = (text: string): string => (apiKey === '' ? text : text.split(apiKey).join('[key]'));

  return async (language: string, events: EarsEvents): Promise<Ears> => {
    const hint = language.split('-')[0];
    const url = `${baseUrl}/v2/listen?model=flux-general-multi-v1.5&language_hint=${hint}&encoding=mulaw&sample_rate=8000&eot_threshold=0.7&eager_eot_threshold=0.4`;
    let socket: WsConnection;
    try {
      socket = await connectWebSocket(url, { Authorization: `Token ${apiKey}` });
    } catch (error) {
      throw new Error(redact(error instanceof Error ? error.message : String(error)));
    }
    if (!socket.isOpen) throw new Error('Deepgram closed the connection during the handshake');

    let over = false;
    let tail = Buffer.alloc(0);
    // When the audio sent since the last message from Flux began. Undefined while Flux has not been asked for an answer.
    let silentSince: number | undefined;

    /** Ends the ears once: reports the reason and closes the socket. */
    const fail = (reason: string): void => {
      if (over) return;
      over = true;
      events.failed(redact(reason));
      socket.close();
    };

    socket.on('message', (text: string) => {
      if (over) return;
      silentSince = undefined;
      const message = parseMessage(text);
      if (message === undefined) return;
      if (message.type === 'Error') {
        fail(`Deepgram error: ${String(message.description ?? 'no description')}`);
        return;
      }
      if (message.type !== 'TurnInfo') return;
      const transcript = typeof message.transcript === 'string' ? message.transcript.trim() : '';
      switch (message.event) {
        case 'StartOfTurn':
          events.started();
          break;
        case 'EagerEndOfTurn':
          events.likelyEnded(transcript);
          break;
        case 'TurnResumed':
          events.resumed();
          break;
        case 'EndOfTurn':
          if (transcript === '') events.dropped();
          else events.ended(transcript);
          break;
      }
    });
    socket.on('close', () => fail('Deepgram connection closed'));

    return {
      hear(mulaw: Uint8Array): void {
        if (over) return;
        const now = Date.now();
        if (silentSince === undefined) silentSince = now;
        if (now - silentSince >= idleTimeoutMs) {
          fail(`Deepgram sent nothing for ${idleTimeoutMs} ms while audio was sent`);
          return;
        }
        tail = Buffer.concat([tail, mulaw]);
        while (tail.length >= FRAME_BYTES) {
          socket.sendBinary(tail.subarray(0, FRAME_BYTES));
          tail = tail.subarray(FRAME_BYTES);
        }
      },
      close(): void {
        if (over) return;
        over = true;
        if (tail.length > 0) socket.sendBinary(tail);
        tail = Buffer.alloc(0);
        socket.send(JSON.stringify({ type: 'CloseStream' }));
        socket.close();
      },
    };
  };
}

/** The text as a JSON object, or undefined when it is not one. A malformed message is skipped. */
function parseMessage(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
