/**
 * Speech input of one call. Deepgram Flux decides the turns; Nova-3 gives their words. Both get the same audio, joined
 * into 80 ms frames. Times are on one clock: seconds of audio sent to the sockets, counted in whole frames from the start
 * of the call. Nova-3 reports each result's span on that clock. Flux reports the audio window a turn event ends at.
 *
 * A word belongs to the turn its middle falls in. A likely end or a turn end is reported at once when final results cover
 * its time. Otherwise a Finalize is sent and the event waits for final results that cover it, for at most
 * `finalizeWaitMs`. At that limit the words are read when any Nova-3 result reaches the event time; when none does, the
 * event takes Flux's text, and that alone does not make Nova-3 unavailable. Nova-3 is unavailable from then on, like one
 * that failed, when it sends no result for `novaSilenceMs` after a Finalize while audio is sent: its socket closes and
 * every turn takes Flux's text. Any result clears that silence. Nothing is reported after close(). A Flux failure reports
 * the waiting turn events first; a Nova-3 failure leaves the turns to Flux's text.
 */
import { novaWords, type NovaResult, type NovaWord, type OpenWords, type Words } from './nova-words.js';
import type { Ears, EarsEvents, OpenEars } from './stream-ports.js';
import { connectWebSocket, type WsConnection } from './ws.js';

const DEFAULT_BASE_URL = 'wss://api.deepgram.com';
/** 80 ms of 8 kHz mu-law, one byte per sample. */
const FRAME_BYTES = 640;
const BYTES_PER_SECOND = 8000;
/** A final result may end this much before the event time and still cover it: one frame, and the silence after the words. */
const COVER_TOLERANCE_S = 0.2;
/** Time without any message from Flux, while audio is sent, after which the ears fail. */
const DEFAULT_IDLE_TIMEOUT_MS = 5000;
/** Longest wait for final results that cover a likely end or a turn end. */
const DEFAULT_FINALIZE_WAIT_MS = 300;
/** Time without any result from Nova-3 after a Finalize, while audio is sent, after which Nova-3 is unavailable. */
const DEFAULT_NOVA_SILENCE_MS = 3000;

export interface FluxOptions {
  /** Address without the path. Tests point this at a local server. */
  baseUrl?: string;
  /** Time without any message from Flux, while audio is sent, after which the ears fail. Tests pass a shorter value. */
  idleTimeoutMs?: number;
  /** Longest wait for final results that cover a likely end or a turn end. Tests pass a shorter value. */
  finalizeWaitMs?: number;
  /** Time without any result from Nova-3 after a Finalize, while audio is sent, after which it is unavailable. Tests pass less. */
  novaSilenceMs?: number;
  /** Source of Nova-3 words. Defaults to Nova-3 on `baseUrl`; tests and live checks may pass another. */
  openWords?: OpenWords;
  /** Every parsed message from Flux, for live checks. */
  onMessage?: (message: Record<string, unknown>) => void;
}

/** A word Nova-3 gave. `mid` is the middle of the word in milliseconds, which decides the turn it belongs to. */
interface Item {
  text: string;
  final: boolean;
  mid: number;
}

/** A turn event in the order Flux sent it. It is reported once settled; until then it holds back the events after it. */
interface Step {
  kind: 'likely' | 'ended' | 'plain';
  /** Flux's text for the turn, used when Nova-3 does not reach the event. */
  flux: string;
  /** Audio time of the event, in seconds. */
  upTo: number;
  done: boolean;
  report: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const noop = (): void => undefined;
/** Word times are kept in milliseconds, so one word always has one key. */
const ms = (seconds: number): number => Math.round(seconds * 1000);

/** Speech input for `apiKey`. The language is `pl-PL`; only its primary part goes to Flux as `language_hint`. */
export function fluxEars(apiKey: string, options: FluxOptions = {}): OpenEars {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const finalizeWaitMs = options.finalizeWaitMs ?? DEFAULT_FINALIZE_WAIT_MS;
  const novaSilenceMs = options.novaSilenceMs ?? DEFAULT_NOVA_SILENCE_MS;
  const openWords = options.openWords ?? novaWords(apiKey, { baseUrl });
  // The key never goes into a reason or an error message.
  const redact = (text: string): string => (apiKey === '' ? text : text.split(apiKey).join('[key]'));

  return async (language: string, events: EarsEvents): Promise<Ears> => {
    const hint = language.split('-')[0];
    const url = `${baseUrl}/v2/listen?model=flux-general-multi-v1.5&language_hint=${hint}&encoding=mulaw&sample_rate=8000&eot_threshold=0.7&eager_eot_threshold=0.4`;

    let over = false;
    let socket: WsConnection;
    let tail = Buffer.alloc(0);
    // When the audio sent since the last message from Flux began. Undefined while Flux has not been asked for an answer.
    let silentSince: number | undefined;
    // When the last audio from the call arrived, in milliseconds.
    let lastHearAt: number | undefined;
    // Audio sent to both sockets, in bytes. Only whole frames count.
    let sentBytes = 0;
    // Words by start time in milliseconds. A final result replaces the words in its span; interim results replace interim ones.
    let items = new Map<number, Item>();
    // Words whose middle is before this time (milliseconds) belong to turns already reported.
    let turnMs = 0;
    // The latest end of a final result, and of any result, in seconds.
    let finalEnd = 0;
    let heardEnd = 0;
    // Audio time up to which a Finalize was sent, in seconds.
    let finalizedTo = -1;
    let novaAlive = true;
    // When the oldest Finalize Nova-3 has not answered was sent, in milliseconds. Undefined when none is unanswered.
    let novaSilentSince: number | undefined;
    // Turn events not yet reported, in the order Flux sent them.
    let steps: Step[] = [];
    // Steps waiting for final results that cover them, in order.
    let waiting: Step[] = [];

    const sentSeconds = (): number => sentBytes / BYTES_PER_SECOND;

    /**
     * When a turn event sits on the audio clock: the end of the audio window Flux reports for it. The event arrives after
     * the audio it ends, so its arrival time would take the first words of the next turn.
     */
    const eventTime = (message: Record<string, unknown>): number => {
      const windowEnd = typeof message.audio_window_end === 'number' ? message.audio_window_end : undefined;
      return windowEnd === undefined ? sentSeconds() : Math.min(windowEnd, sentSeconds());
    };

    const inTurn = (item: Item, upTo: number): boolean => item.mid >= turnMs && item.mid < ms(upTo);
    /** The words of the turn that ends at `upTo`, in order. */
    const turnText = (upTo: number): string =>
      [...items]
        .sort((a, b) => a[0] - b[0])
        .filter(([, item]) => inTurn(item, upTo))
        .map(([, item]) => item.text)
        .join(' ');
    const finalCovers = (upTo: number): boolean => finalEnd >= upTo - COVER_TOLERANCE_S;
    // Interim words reach the event only when they end at it; the tolerance is for final results alone.
    const heardReaches = (upTo: number): boolean => novaAlive && (finalCovers(upTo) || ms(heardEnd) >= ms(upTo));

    /** Fixes the step's report. Nova-3's words are used when it reached the event; otherwise Flux's text. */
    const settle = (step: Step): void => {
      if (step.done) return;
      step.done = true;
      clearTimeout(step.timer);
      waiting = waiting.filter((other) => other !== step);
      const text = (heardReaches(step.upTo) ? turnText(step.upTo) : '') || step.flux;
      if (step.kind === 'likely') {
        step.report = () => events.likelyEnded(text);
        return;
      }
      turnMs = Math.max(turnMs, ms(step.upTo));
      for (const [at, item] of [...items]) if (item.mid < turnMs) items.delete(at);
      step.report = text === '' ? () => events.dropped() : () => events.ended(text);
    };

    /**
     * Reports the settled steps, in order. A listener that throws ends the ears with its error, which does not reach the
     * socket.
     */
    const flush = (): void => {
      while (steps.length > 0 && steps[0].done) {
        try {
          steps.shift()?.report();
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
          return;
        }
      }
    };

    /** Settles the target step after the steps before it, then reports what is ready. */
    const settleThrough = (target: Step): void => {
      if (!steps.includes(target)) return;
      for (const step of steps) {
        settle(step);
        if (step === target) break;
      }
      flush();
    };

    const settleAll = (): void => {
      for (const step of [...steps]) settle(step);
      flush();
    };

    /** Nova-3 is unavailable from now on: its words are dropped, its socket closes, and turns take Flux's text. */
    const novaLost = (why: string): void => {
      if (over || !novaAlive) return;
      console.error(`[omc-voice] Nova-3 is unavailable, turns take Flux text: ${why}`);
      novaAlive = false;
      items = new Map();
      nova.close();
      settleAll();
    };

    const turnEvent = (kind: 'likely' | 'ended', flux: string, upTo: number): void => {
      const step: Step = { kind, flux, upTo, done: false, report: noop };
      steps.push(step);
      if (!novaAlive || finalCovers(upTo)) {
        settleThrough(step);
        return;
      }
      // One Finalize covers all audio sent before it; another is sent only for audio it does not reach.
      if (finalizedTo < upTo - COVER_TOLERANCE_S) {
        finalizedTo = upTo;
        if (novaSilentSince === undefined) novaSilentSince = Date.now();
        nova.finalize();
      }
      waiting.push(step);
      step.timer = setTimeout(() => settleThrough(step), finalizeWaitMs);
    };

    /** A start or a resume withdraws the likely ends still waiting: their text is never reported. */
    const withdrawLikely = (): void => {
      for (const step of steps) if (step.kind === 'likely' && !step.done) clearTimeout(step.timer);
      steps = steps.filter((step) => step.done || step.kind !== 'likely');
      waiting = waiting.filter((step) => step.kind !== 'likely');
      flush();
    };

    const plain = (report: () => void): void => {
      steps.push({ kind: 'plain', flux: '', upTo: 0, done: true, report });
      flush();
    };

    /** Keeps a word that belongs to the current or a later turn. */
    const addWord = (word: NovaWord, final: boolean): void => {
      const mid = ms((word.start + word.end) / 2);
      if (mid < turnMs) return;
      items.set(ms(word.start), { text: word.text, final, mid });
    };

    const onResult = (result: NovaResult): void => {
      if (over || !novaAlive) return;
      novaSilentSince = undefined;
      heardEnd = Math.max(heardEnd, result.end);
      const from = ms(result.start);
      const to = ms(result.end);
      const inSpan = (item: Item): boolean => item.mid >= from && item.mid < to;
      if (result.isFinal) {
        finalEnd = Math.max(finalEnd, result.end);
        // A final result replaces the words in its span. An empty one leaves the words already there.
        if (result.words.length > 0) {
          for (const [at, item] of [...items]) if (inSpan(item)) items.delete(at);
          for (const word of result.words) addWord(word, true);
        }
        for (const step of [...waiting]) if (finalCovers(step.upTo)) settleThrough(step);
        return;
      }
      for (const [at, item] of [...items]) if (inSpan(item) && !item.final) items.delete(at);
      for (const word of result.words) if (items.get(ms(word.start))?.final !== true) addWord(word, false);
    };

    const onWordsFailed = (reason: string): void => {
      if (over) return;
      novaLost(reason);
    };

    const nova: Words = openWords(language, { result: onResult, failed: onWordsFailed });

    /** Ends the ears: timers stop, Nova-3 closes, and nothing is reported after this. */
    const stop = (): void => {
      over = true;
      for (const step of steps) clearTimeout(step.timer);
      steps = [];
      waiting = [];
      items = new Map();
      nova.close();
    };

    /** Ends the ears on a Flux failure: the waiting turn events go out first, then the reason. */
    const fail = (reason: string): void => {
      if (over) return;
      settleAll();
      stop();
      events.failed(redact(reason));
      socket.close();
    };

    try {
      socket = await connectWebSocket(url, { Authorization: `Token ${apiKey}` });
    } catch (error) {
      nova.close();
      throw new Error(redact(error instanceof Error ? error.message : String(error)));
    }
    if (!socket.isOpen) {
      nova.close();
      throw new Error('Deepgram closed the connection during the handshake');
    }

    socket.on('message', (text: string) => {
      if (over) return;
      silentSince = undefined;
      const message = parseMessage(text);
      if (message === undefined) return;
      options.onMessage?.(message);
      if (message.type === 'Error') {
        fail(`Deepgram error: ${String(message.description ?? 'no description')}`);
        return;
      }
      if (message.type !== 'TurnInfo') return;
      const transcript = typeof message.transcript === 'string' ? message.transcript.trim() : '';
      switch (message.event) {
        case 'StartOfTurn':
          withdrawLikely();
          plain(() => events.started());
          break;
        case 'EagerEndOfTurn':
          turnEvent('likely', transcript, eventTime(message));
          break;
        case 'TurnResumed':
          withdrawLikely();
          plain(() => events.resumed());
          break;
        case 'EndOfTurn':
          turnEvent('ended', transcript, eventTime(message));
          break;
      }
    });
    socket.on('close', () => fail('Deepgram connection closed'));

    return {
      hear(mulaw: Uint8Array): void {
        if (over) return;
        const now = Date.now();
        // A pause in the call's audio is not silence from Flux: after one as long as the limit, the count starts again.
        if (silentSince === undefined || (lastHearAt !== undefined && now - lastHearAt >= idleTimeoutMs)) silentSince = now;
        // A pause in the call's audio is not silence from Nova-3 either: the count starts again after one this long.
        if (novaSilentSince !== undefined && lastHearAt !== undefined && now - lastHearAt >= novaSilenceMs) {
          novaSilentSince = now;
        }
        lastHearAt = now;
        if (now - silentSince >= idleTimeoutMs) {
          fail(`Deepgram sent nothing for ${idleTimeoutMs} ms while audio was sent`);
          return;
        }
        if (novaAlive && novaSilentSince !== undefined && now - novaSilentSince >= novaSilenceMs) {
          novaLost(`no result came after the Finalize, for ${novaSilenceMs} ms while audio was sent`);
          if (over) return;
        }
        tail = Buffer.concat([tail, mulaw]);
        while (tail.length >= FRAME_BYTES) {
          const frame = tail.subarray(0, FRAME_BYTES);
          socket.sendBinary(frame);
          nova.hear(frame);
          sentBytes += FRAME_BYTES;
          tail = tail.subarray(FRAME_BYTES);
        }
      },
      close(): void {
        if (over) return;
        if (tail.length > 0) {
          socket.sendBinary(tail);
          nova.hear(tail);
        }
        tail = Buffer.alloc(0);
        stop();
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
