import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fluxEars } from '../flux-ears.js';
import type { NovaResult, NovaWord, OpenWords, WordEvents } from '../nova-words.js';
import type { Ears, EarsEvents } from '../stream-ports.js';
import { acceptWebSocket, type WsConnection } from '../ws.js';

const KEY = 'secret-key-123';
const FLUX_PATH =
  '/v2/listen?model=flux-general-multi-v1.5&language_hint=pl&encoding=mulaw&sample_rate=8000&eot_threshold=0.7&eager_eot_threshold=0.4';
const NOVA_PATH =
  '/v1/listen?model=nova-3&language=pl&encoding=mulaw&sample_rate=8000&channels=1&interim_results=true&endpointing=300&punctuate=true';
const CLOSE_STREAM = JSON.stringify({ type: 'CloseStream' });
const FINALIZE = JSON.stringify({ type: 'Finalize' });
/** Limits for tests that do not check them: far longer than any test takes, so they never decide. */
const SLOW = 5000;

/** What the local server has seen on one of its sockets. */
interface Side {
  path: string;
  auth: string;
  conn?: WsConnection;
  binary: Buffer[];
  texts: string[];
  closed: boolean;
  /** The remote address and port of the socket, as the local server saw them. */
  endpoint: string;
}

/** Splits `text` into words spread evenly over [start, end). */
function spread(text: string, start: number, end: number): NovaWord[] {
  const parts = text.split(' ').filter((part) => part !== '');
  const step = (end - start) / Math.max(parts.length, 1);
  return parts.map((part, i) => ({ text: part, start: start + i * step, end: start + (i + 1) * step }));
}

/** Nova-3 stand-in: records the audio and Finalize requests, and gives results on demand. */
class FakeWords {
  heard: Buffer[] = [];
  finalizes = 0;
  closed = false;
  private events: WordEvents | undefined;

  readonly open: OpenWords = (_language, events) => {
    this.events = events;
    return {
      hear: (mulaw) => {
        this.heard.push(Buffer.from(mulaw));
      },
      finalize: () => {
        this.finalizes += 1;
      },
      close: () => {
        this.closed = true;
      },
    };
  };

  /** A result over [start, end) whose words are spread evenly over the span. */
  say(start: number, end: number, text: string, isFinal = false): void {
    this.push({ start, end, isFinal, words: spread(text, start, end) });
  }

  push(result: NovaResult): void {
    this.events?.result(result);
  }

  fail(): void {
    this.events?.failed('Deepgram error: nova down');
  }
}

interface Recorder {
  calls: string[];
  events: EarsEvents;
}

interface EarsOptions {
  idleTimeoutMs?: number;
  finalizeWaitMs?: number;
  novaSilenceMs?: number;
}

let server: Server;
let port: number;
let flux: Side;
let nova: Side;
/** How the local server treats the Nova-3 upgrade: accepts it, refuses it, or holds it until the test releases it. */
let novaMode: 'accept' | 'refuse' | 'hold';
let held: { socket: Duplex; endpoint: string; release: () => void } | undefined;
let words: FakeWords;
let opened: Ears[];
/** Every TCP socket the local server accepted in the current test, so afterEach can end the ones a test left open. */
let sockets: Set<Socket>;

function newSide(): Side {
  return { path: '', auth: '', binary: [], texts: [], closed: false, endpoint: '' };
}

function endpointOf(request: IncomingMessage): string {
  return `${request.socket.remoteAddress}:${request.socket.remotePort}`;
}

function attach(side: Side, request: IncomingMessage, socket: Duplex, head: Buffer): void {
  side.path = request.url ?? '';
  side.auth = String(request.headers.authorization);
  side.endpoint = endpointOf(request);
  const conn = acceptWebSocket(request, socket, head);
  if (conn === undefined) return;
  side.conn = conn;
  conn.on('binary', (bytes: Buffer) => side.binary.push(bytes));
  conn.on('message', (text: string) => side.texts.push(text));
  conn.on('close', () => {
    side.closed = true;
  });
}

function recorder(): Recorder {
  const calls: string[] = [];
  return {
    calls,
    events: {
      started: () => {
        calls.push('started');
      },
      likelyEnded: (text) => {
        calls.push(`likelyEnded:${text}`);
      },
      resumed: () => {
        calls.push('resumed');
      },
      ended: (text) => {
        calls.push(`ended:${text}`);
      },
      dropped: () => {
        calls.push('dropped');
      },
      failed: (reason) => {
        calls.push(`failed:${reason}`);
      },
    },
  };
}

function fluxPeer(): WsConnection {
  if (!flux.conn) throw new Error('no Flux connection on the fake server');
  return flux.conn;
}

function turn(event: string, transcript: string): string {
  return JSON.stringify({ type: 'TurnInfo', event, transcript });
}

/** A Flux turn event that ends at `windowEnd` on the audio clock. */
function turnAt(event: string, transcript: string, windowEnd: number): string {
  return JSON.stringify({ type: 'TurnInfo', event, transcript, audio_window_end: windowEnd });
}

/** A Nova-3 Results message on the wire, with word times. */
function novaJson(start: number, end: number, text: string, isFinal: boolean): string {
  return JSON.stringify({
    type: 'Results',
    start,
    duration: end - start,
    is_final: isFinal,
    channel: {
      alternatives: [
        {
          transcript: text,
          words: spread(text, start, end).map((word) => ({
            word: word.text.toLowerCase(),
            punctuated_word: word.text,
            start: word.start,
            end: word.end,
          })),
        },
      ],
    },
  });
}

/** Audio time passes on the ears: 8000 bytes of mu-law per second, sent at once. */
function feed(ears: Ears, seconds: number): void {
  for (let i = 0; i < seconds * 50; i += 1) ears.hear(new Uint8Array(160));
}

/** Audio keeps flowing, one 20 ms piece every 20 ms, until `check` holds: silence counts only while audio is sent. */
async function hearUntil(ears: Ears, check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    ears.hear(new Uint8Array(160));
    await sleep(20);
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lets a frame already on its way reach the client before a negative check. */
function settle(): Promise<void> {
  return sleep(100);
}

/** Ears with the stand-in for Nova-3. */
async function openEars(rec: Recorder, options: EarsOptions = {}): Promise<Ears> {
  const ears = await fluxEars(KEY, {
    baseUrl: `ws://127.0.0.1:${port}`,
    openWords: words.open,
    finalizeWaitMs: SLOW,
    novaSilenceMs: SLOW,
    ...options,
  })('pl-PL', rec.events);
  opened.push(ears);
  return ears;
}

/** Ears with Nova-3 on the local server, as in production. */
async function openRealEars(rec: Recorder, options: EarsOptions = {}): Promise<Ears> {
  const ears = await fluxEars(KEY, {
    baseUrl: `ws://127.0.0.1:${port}`,
    finalizeWaitMs: SLOW,
    novaSilenceMs: SLOW,
    ...options,
  })('pl-PL', rec.events);
  opened.push(ears);
  return ears;
}

function listen(target: Server): Promise<number> {
  return new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve((target.address() as { port: number }).port)));
}

describe('fluxEars', () => {
  beforeEach(async () => {
    // The ears log an unavailable Nova-3; the tests that check the log read it from the spy.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    flux = newSide();
    nova = newSide();
    novaMode = 'accept';
    held = undefined;
    words = new FakeWords();
    opened = [];
    sockets = new Set();
    server = createServer();
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => {
        sockets.delete(socket);
      });
    });
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if ((request.url ?? '').startsWith('/v2/listen')) {
        attach(flux, request, socket, head);
        return;
      }
      if (novaMode === 'refuse') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      if (novaMode === 'hold') {
        held = { socket, endpoint: endpointOf(request), release: () => attach(nova, request, socket, head) };
        return;
      }
      attach(nova, request, socket, head);
    });
    port = await listen(server);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const ears of opened) ears.close();
    // Most tests leave their ears open, so the close gets a moment to reach the server before open sockets are checked.
    await settle();
    // Sockets still open when the test ends are logged with their addresses before they are destroyed below.
    for (const [name, side] of [['Flux', flux], ['Nova-3', nova]] as const) {
      if (side.conn?.isOpen) console.warn(`${name} socket still open at ${side.endpoint} (${side.path})`);
    }
    // A held socket that was never released is open too. After a release, nova owns the same socket, so it is not logged twice.
    if (held && !held.socket.destroyed && nova.endpoint !== held.endpoint) {
      console.warn(`held Nova-3 socket still open at ${held.endpoint}`);
    }
    flux.conn?.close();
    nova.conn?.close();
    held?.socket.destroy();
    // A socket still open here would keep server.close() waiting until the hook times out.
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('Flux events and framing', () => {
    it('opens the Flux listen address with the primary language and the token', async () => {
      await openEars(recorder());
      await waitUntil(() => flux.conn !== undefined);
      expect(flux.path).toBe(FLUX_PATH);
      expect(flux.auth).toBe(`Token ${KEY}`);
    });

    it('joins 20 ms pieces into 80 ms frames in order, for Flux and Nova-3 alike', async () => {
      const ears = await openEars(recorder());
      for (let i = 0; i < 8; i += 1) ears.hear(new Uint8Array(160).fill(i));
      await waitUntil(() => flux.binary.length === 2);
      expect(flux.binary.map((frame) => frame.length)).toEqual([640, 640]);
      const expected = Buffer.concat(Array.from({ length: 8 }, (_, i) => Buffer.alloc(160, i)));
      expect(Buffer.concat(flux.binary)).toEqual(expected);
      expect(Buffer.concat(words.heard)).toEqual(expected);
    });

    it('keeps every byte in order and sends the short tail on close', async () => {
      const input = [Buffer.alloc(50, 1), Buffer.alloc(300, 2), Buffer.alloc(290, 3), Buffer.alloc(100, 4)];
      const ears = await openEars(recorder());
      for (const piece of input) ears.hear(piece);
      ears.close();
      await waitUntil(() => flux.texts.includes(CLOSE_STREAM));
      expect(flux.binary.map((frame) => frame.length)).toEqual([640, 100]);
      expect(Buffer.concat(flux.binary)).toEqual(Buffer.concat(input));
      expect(Buffer.concat(words.heard)).toEqual(Buffer.concat(input));
    });

    it('reports each Flux turn event and ignores the rest, with Flux text when Nova-3 has no words', async () => {
      const rec = recorder();
      await openEars(rec);
      fluxPeer().send(JSON.stringify({ type: 'Connected', request_id: 'r1' }));
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('Update', 'dzień'));
      fluxPeer().send(turn('EagerEndOfTurn', 'Dzień dobry'));
      fluxPeer().send(turn('TurnResumed', ''));
      fluxPeer().send(turn('EndOfTurn', ' Dzień dobry, jak mija dzień '));
      await waitUntil(() => rec.calls.length === 4);
      expect(rec.calls).toEqual(['started', 'likelyEnded:Dzień dobry', 'resumed', 'ended:Dzień dobry, jak mija dzień']);
      expect(words.finalizes).toBe(0);
    });

    it('drops a line whose end has no words', async () => {
      const rec = recorder();
      await openEars(rec);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('EndOfTurn', '   '));
      await waitUntil(() => rec.calls.length === 2);
      expect(rec.calls).toEqual(['started', 'dropped']);
    });

    it('reports nothing after close()', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      ears.close();
      fluxPeer().send(turn('EndOfTurn', 'late words'));
      await waitUntil(() => flux.closed);
      await settle();
      expect(rec.calls).toEqual([]);
      expect(words.closed).toBe(true);
    });

    it('reports a server error once and without the key', async () => {
      const rec = recorder();
      await openEars(rec);
      fluxPeer().send(JSON.stringify({ type: 'Error', description: `bad audio, key ${KEY}` }));
      fluxPeer().close();
      await waitUntil(() => rec.calls.length > 0);
      await settle();
      expect(rec.calls).toEqual(['failed:Deepgram error: bad audio, key [key]']);
      expect(rec.calls[0]).not.toContain(KEY);
    });

    it('reports a connection closed by the server once', async () => {
      const rec = recorder();
      await openEars(rec);
      fluxPeer().close();
      await waitUntil(() => rec.calls.length > 0);
      await settle();
      expect(rec.calls).toEqual(['failed:Deepgram connection closed']);
    });

    it('rejects a refused Flux connection with the status and without the key', async () => {
      const refusing = createServer((_request: IncomingMessage, response: ServerResponse) => {
        response.writeHead(401);
        response.end();
      });
      const refusedPort = await listen(refusing);
      try {
        const open = fluxEars(KEY, { baseUrl: `ws://127.0.0.1:${refusedPort}`, openWords: words.open });
        const error = await open('pl-PL', recorder().events).then(
          () => undefined,
          (reason: unknown) => reason as Error,
        );
        expect(error?.message).toBe('websocket refused with HTTP 401');
        expect(error?.message).not.toContain(KEY);
        expect(words.closed).toBe(true);
      } finally {
        await new Promise<void>((resolve) => refusing.close(() => resolve()));
      }
    });

    it('fails once when Flux stays silent while audio is sent', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { idleTimeoutMs: 200 });
      // Audio keeps flowing for about a second; the first failure comes at about 200 ms and later audio is ignored.
      for (let i = 0; i < 40; i += 1) {
        ears.hear(new Uint8Array(160).fill(1));
        await sleep(25);
      }
      await waitUntil(() => flux.closed);
      await settle();
      expect(rec.calls).toEqual(['failed:Deepgram sent nothing for 200 ms while audio was sent']);
    });

    it('does not fail while Flux keeps sending updates', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { idleTimeoutMs: 300 });
      for (let i = 0; i < 40; i += 1) {
        ears.hear(new Uint8Array(160).fill(1));
        if (i % 4 === 0) fluxPeer().send(turn('Update', 'dzień'));
        await sleep(25);
      }
      await settle();
      expect(rec.calls).toEqual([]);
    });

    it('does not fail after a pause in the audio as long as the limit', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { idleTimeoutMs: 200 });
      ears.hear(new Uint8Array(160).fill(1));
      await sleep(300);
      ears.hear(new Uint8Array(160).fill(1));
      await settle();
      expect(rec.calls).toEqual([]);
    });

    it('does not fail while no audio is sent', async () => {
      const rec = recorder();
      await openEars(rec, { idleTimeoutMs: 100 });
      await sleep(300);
      expect(rec.calls).toEqual([]);
    });

    it('skips malformed messages without throwing', async () => {
      const rec = recorder();
      await openEars(rec);
      fluxPeer().send('not json {');
      fluxPeer().send('[1, 2]');
      fluxPeer().send('null');
      fluxPeer().send(turn('EndOfTurn', 'ok'));
      await waitUntil(() => rec.calls.length === 1);
      await settle();
      expect(rec.calls).toEqual(['ended:ok']);
    });
  });

  describe('Nova-3 words at turn ends', () => {
    it('takes Nova-3 words that end at the turn end despite float rounding of the result end', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 100 });
      feed(ears, 1);
      // 0.7 + 0.1 is 0.7999999999999999 in floating point: the interim result ends just before 0.8.
      words.say(0, 0.7 + 0.1, 'dzień');
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry', 0.8));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(rec.calls).toEqual(['ended:dzień']);
    });

    it('takes the turn end text from the final result once it covers the turn', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry jak mija dzień'));
      await waitUntil(() => words.finalizes === 1);
      words.say(0, 1.0, 'Dzień dobry, jak mija dzień.', true);
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['ended:Dzień dobry, jak mija dzień.']);
    });

    it('takes a last word that comes only in the Finalize answer', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 0.5, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      await settle();
      expect(rec.calls).toEqual([]);
      words.say(0, 1.0, 'dzień dobry', true);
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['ended:dzień dobry']);
    });

    it('waits at most finalizeWaitMs for the answer, then uses the words known', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      feed(ears, 1);
      words.say(0, 0.96, 'dzień');
      const sentAt = Date.now();
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(Date.now() - sentAt).toBeGreaterThanOrEqual(120);
      expect(rec.calls).toEqual(['ended:dzień']);
    });

    it('at the limit, a turn end whose words stop short of it takes the Flux text', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      feed(ears, 1);
      // The interim words end at 0.5 s; the turn ends at 0.96 s, so Nova-3 has not reached the turn end.
      words.say(0, 0.5, 'No wie');
      const sentAt = Date.now();
      fluxPeer().send(turn('EndOfTurn', 'No wie pan.'));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(Date.now() - sentAt).toBeGreaterThanOrEqual(120);
      expect(rec.calls).toEqual(['ended:No wie pan.']);
      expect(words.finalizes).toBe(1);
    });

    it('at the limit, a likely end whose words stop short of it takes the Flux text', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      feed(ears, 1);
      words.say(0, 0.5, 'No wie');
      fluxPeer().send(turn('EagerEndOfTurn', 'No wie pan.'));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(rec.calls).toEqual(['likelyEnded:No wie pan.']);
    });

    it('at the limit, interim words that end 0.1 s before the turn end do not stand for the Flux text', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      // 12 whole frames are sent, so the turn ends at 0.96 s.
      feed(ears, 1);
      words.say(0, 0.86, 'Dzień dobry jak mija');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry jak mija dzień.'));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(words.finalizes).toBe(1);
      expect(rec.calls).toEqual(['ended:Dzień dobry jak mija dzień.']);
    });

    it('takes final words that end 0.1 s before the turn end at once', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      // 12 whole frames are sent, so the turn ends at 0.96 s.
      feed(ears, 1);
      words.say(0, 0.86, 'Dzień dobry jak mija', true);
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry jak mija dzień.'));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(words.finalizes).toBe(0);
      expect(rec.calls).toEqual(['ended:Dzień dobry jak mija']);
    });

    it('sends no Finalize and does not wait when the last words are already final', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 1.0, 'dzień dobry', true);
      fluxPeer().send(turn('EndOfTurn', 'dzień dobry'));
      await waitUntil(() => rec.calls.length === 1, 1500);
      expect(rec.calls).toEqual(['ended:dzień dobry']);
      expect(words.finalizes).toBe(0);
    });

    it('sends a Finalize when the final results do not cover the turn end, even with no interim words', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      // The final words end at 0.5 s and the turn ends at 0.96 s: words can still come after the event.
      words.say(0, 0.5, 'dzień dobry', true);
      fluxPeer().send(turn('EndOfTurn', 'dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      words.say(0, 1.0, 'dzień dobry', true);
      await waitUntil(() => rec.calls.length === 1, 1500);
      expect(rec.calls).toEqual(['ended:dzień dobry']);
    });

    it('sends no second Finalize when the answer already covers the turn end', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EagerEndOfTurn', 'dzień'));
      await waitUntil(() => words.finalizes === 1);
      words.say(0, 1.0, 'dzień', true);
      await waitUntil(() => rec.calls.length === 1);
      fluxPeer().send(turn('EndOfTurn', 'dzień'));
      await waitUntil(() => rec.calls.length === 2, 1500);
      expect(words.finalizes).toBe(1);
      expect(rec.calls).toEqual(['likelyEnded:dzień', 'ended:dzień']);
    });

    it('sends a new Finalize for words after the covered audio', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EagerEndOfTurn', 'dzień'));
      await waitUntil(() => words.finalizes === 1);
      words.say(0, 1.0, 'dzień', true);
      await waitUntil(() => rec.calls.length === 1);
      feed(ears, 0.5);
      words.say(1.0, 1.4, 'jak');
      fluxPeer().send(turn('EndOfTurn', 'dzień jak'));
      await waitUntil(() => words.finalizes === 2);
      words.say(1.0, 1.5, 'jak mija', true);
      await waitUntil(() => rec.calls.length === 2);
      expect(rec.calls).toEqual(['likelyEnded:dzień', 'ended:dzień jak mija']);
    });

    it('withdraws a likely end when the callee resumes, and keeps the words of the turn', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień dobry');
      fluxPeer().send(turn('EagerEndOfTurn', 'dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      fluxPeer().send(turn('TurnResumed', ''));
      await waitUntil(() => rec.calls.length === 1);
      feed(ears, 0.5);
      words.say(0, 1.5, 'dzień dobry jak', true);
      await settle();
      fluxPeer().send(turn('EndOfTurn', 'dzień dobry jak'));
      await waitUntil(() => rec.calls.length === 2);
      expect(rec.calls).toEqual(['resumed', 'ended:dzień dobry jak']);
      expect(words.finalizes).toBe(1);
    });

    it('does not report a waiting likely end before the callee starts again', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EagerEndOfTurn', 'dzień'));
      await waitUntil(() => words.finalizes === 1);
      fluxPeer().send(turn('StartOfTurn', ''));
      await waitUntil(() => rec.calls.length === 1);
      words.say(0, 1.0, 'dzień', true);
      await settle();
      expect(rec.calls).toEqual(['started']);
    });

    it('a word on the turn boundary belongs to the turn its middle falls in', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 2.5);
      words.push({
        start: 0,
        end: 2.16,
        isFinal: true,
        words: [
          { text: 'Cześć,', start: 0.48, end: 0.88 },
          { text: 'słyszę', start: 1.28, end: 1.6 },
          { text: 'cię.', start: 1.6, end: 1.84 },
        ],
      });
      // The turn ends at 2.32. "Kto" runs 2.24-2.56: it starts before the boundary, but its middle is after it.
      fluxPeer().send(turnAt('EndOfTurn', 'Cześć, słyszę cię.', 2.32));
      await waitUntil(() => rec.calls.length === 1);
      words.push({
        start: 2.16,
        end: 2.88,
        isFinal: true,
        words: [
          { text: 'Kto', start: 2.24, end: 2.56 },
          { text: 'mówił?', start: 2.56, end: 2.88 },
        ],
      });
      feed(ears, 0.6);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turnAt('EndOfTurn', 'Kto mówił?', 2.9));
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Cześć, słyszę cię.', 'started', 'ended:Kto mówił?']);
    });

    it('a short word on the turn boundary goes to the turn its middle falls in, once it has arrived', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 2.5);
      // "krótko" runs 2.30-2.40: its middle, 2.35, is after the turn end at 2.32, so it belongs to the next turn.
      words.push({
        start: 0,
        end: 2.4,
        isFinal: true,
        words: [
          { text: 'Tak', start: 2.0, end: 2.2 },
          { text: 'krótko', start: 2.3, end: 2.4 },
        ],
      });
      fluxPeer().send(turnAt('EndOfTurn', 'Tak', 2.32));
      await waitUntil(() => rec.calls.length === 1);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turnAt('EndOfTurn', 'krótko', 2.5));
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Tak', 'started', 'ended:krótko']);
    });

    it('a listener that throws ends the ears with its error, and the error does not escape the socket', async () => {
      const rec = recorder();
      rec.events.ended = () => {
        throw new Error('listener broke');
      };
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 1.0, 'dzień dobry', true);
      fluxPeer().send(turn('EndOfTurn', 'dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['failed:listener broke']);
    });

    it('a result that starts before the turn boundary gives its later words to the next turn', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 1.0, 'Dzień dobry', true);
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      feed(ears, 0.6);
      // The result starts in the silence before the boundary; its words start after it.
      words.push({
        start: 0.9,
        end: 1.6,
        isFinal: true,
        words: [
          { text: 'jak', start: 1.1, end: 1.3 },
          { text: 'dalej', start: 1.35, end: 1.5 },
        ],
      });
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('EndOfTurn', 'jak dalej'));
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Dzień dobry', 'started', 'ended:jak dalej']);
    });

    it('an empty final result after interim words keeps those words', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 1.0, 'dzień dobry');
      words.push({ start: 0, end: 1.0, isFinal: true, words: [] });
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['ended:dzień dobry']);
      expect(words.finalizes).toBe(0);
    });

    it('a turn whose Finalize answer never comes does not take the next turn words', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.96, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      // Nova-3 keeps sending results, so it is not silent: only the answer to the Finalize never comes.
      words.say(0, 0.96, 'dzień');
      await waitUntil(() => rec.calls.length === 1);
      feed(ears, 0.5);
      fluxPeer().send(turn('StartOfTurn', ''));
      await waitUntil(() => rec.calls.length === 2);
      words.say(1.1, 1.4, 'jak dalej');
      fluxPeer().send(turn('EndOfTurn', 'jak dalej'));
      await waitUntil(() => words.finalizes === 2);
      words.say(1.1, 1.5, 'jak dalej mamy', true);
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:dzień', 'started', 'ended:jak dalej mamy']);
    });

    it('a late answer after the limit stays out of the next turn', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 200 });
      feed(ears, 1);
      words.say(0, 0.96, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      // Nova-3 keeps talking, so it is not silent: only the answer to the first turn's Finalize comes after the limit.
      words.say(0, 0.5, 'dzień');
      await waitUntil(() => rec.calls.length === 1);
      // Its words start in the first turn.
      words.say(0, 1.0, 'dzień dobry', true);
      await settle();
      feed(ears, 0.5);
      fluxPeer().send(turn('StartOfTurn', ''));
      await waitUntil(() => rec.calls.length === 2);
      words.say(1.1, 1.3, 'jak');
      fluxPeer().send(turn('EndOfTurn', 'jak'));
      await waitUntil(() => words.finalizes === 2);
      words.say(1.1, 1.5, 'jak dalej', true);
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:dzień', 'started', 'ended:jak dalej']);
    });

    it('uses Flux text when Nova-3 has no words in the turn, after the Finalize wait', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 150 });
      feed(ears, 1);
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['ended:Dzień dobry']);
      expect(words.finalizes).toBe(1);
    });

    it('settles a waiting likely end with Flux text when Nova-3 fails', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EagerEndOfTurn', 'Dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      words.fail();
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['likelyEnded:Dzień dobry']);
    });

    it('keeps the turns going on Flux text after a Nova-3 failure mid-turn', async () => {
      const rec = recorder();
      const ears = await openEars(rec);
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      words.fail();
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry jak'));
      await waitUntil(() => rec.calls.length === 1);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('EndOfTurn', 'Ok'));
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Dzień dobry jak', 'started', 'ended:Ok']);
      expect(words.finalizes).toBe(0);
    });

    it('closes a waiting turn end without reporting it, and closes the Nova-3 socket', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 200 });
      feed(ears, 1);
      words.say(0, 0.9, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'dzień'));
      await waitUntil(() => words.finalizes === 1);
      ears.close();
      await sleep(300);
      expect(rec.calls).toEqual([]);
      expect(words.closed).toBe(true);
    });

    it('a Nova-3 result that comes after 1.5 windows does not take Nova-3 as unavailable', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 200 });
      feed(ears, 1);
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry', 0.96));
      await waitUntil(() => words.finalizes === 1);
      // The window ends at 200 ms with Flux text; the Finalize is answered at 300 ms.
      await sleep(300);
      await waitUntil(() => rec.calls.length === 1);
      words.say(0, 0.96, 'Dzień dobry', true);
      await settle();
      expect(words.closed).toBe(false);
      expect(rec.calls).toEqual(['ended:Dzień dobry']);

      feed(ears, 0.5);
      fluxPeer().send(turn('StartOfTurn', ''));
      await waitUntil(() => rec.calls.length === 2);
      fluxPeer().send(turnAt('EndOfTurn', 'jak dalej', 1.5));
      await waitUntil(() => words.finalizes === 2);
      words.say(1.1, 1.5, 'jak dalej', true);
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Dzień dobry', 'started', 'ended:jak dalej']);
      expect(words.closed).toBe(false);
    });

    it('two overlapping Finalizes, with a result after the first: Nova-3 stays available for both turns', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 300 });
      feed(ears, 1);
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry', 0.96));
      await waitUntil(() => words.finalizes === 1);
      await sleep(100);
      // An interim result after the first Finalize; it does not reach the first turn end.
      words.say(0, 0.5, 'Dzień');
      feed(ears, 0.5);
      // The second Finalize goes out before the first window ends.
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry jak', 1.4));
      await waitUntil(() => words.finalizes === 2);
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(rec.calls).toEqual(['ended:Dzień dobry']);
      expect(words.closed).toBe(false);

      words.say(0, 1.4, 'Dzień dobry jak', true);
      await waitUntil(() => rec.calls.length === 2, 1000);
      expect(rec.calls).toEqual(['ended:Dzień dobry', 'ended:jak']);
      expect(words.closed).toBe(false);
    });

    it('takes Nova-3 as unavailable after a long silence with audio sent, so later turns take Flux text at once', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 100, novaSilenceMs: 300 });
      feed(ears, 1);
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry', 0.96));
      await waitUntil(() => rec.calls.length === 1, 1000);
      expect(rec.calls).toEqual(['ended:Dzień dobry']);
      expect(words.closed).toBe(false);

      await hearUntil(ears, () => words.closed);
      expect(vi.mocked(console.error)).toHaveBeenCalledWith(
        expect.stringContaining('no result came after the Finalize'),
      );
      feed(ears, 0.5);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('EndOfTurn', 'Ok'));
      await waitUntil(() => rec.calls.length === 3, 1000);
      expect(rec.calls).toEqual(['ended:Dzień dobry', 'started', 'ended:Ok']);
      expect(words.finalizes).toBe(1);
    });

    it('does not take Nova-3 as unavailable for a silence with no audio sent', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 100, novaSilenceMs: 200 });
      feed(ears, 1);
      fluxPeer().send(turnAt('EndOfTurn', 'Dzień dobry', 0.96));
      await waitUntil(() => words.finalizes === 1);
      await sleep(400);
      // Audio resumes after the silence: a pause in the audio does not count toward it.
      ears.hear(new Uint8Array(160));
      await settle();
      expect(words.closed).toBe(false);
      expect(vi.mocked(console.error)).not.toHaveBeenCalled();
    });

    it('logs the reason Nova-3 failed, and the turns go on with Flux text', async () => {
      const rec = recorder();
      await openEars(rec);
      words.fail();
      expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringContaining('Deepgram error: nova down'));
      expect(rec.calls).toEqual([]);
    });

    it('reports a waiting turn end before a Flux failure', async () => {
      const rec = recorder();
      const ears = await openEars(rec, { finalizeWaitMs: 1000 });
      feed(ears, 1);
      words.say(0, 0.96, 'dzień');
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => words.finalizes === 1);
      fluxPeer().close();
      await waitUntil(() => rec.calls.length === 2);
      expect(rec.calls).toEqual(['ended:dzień', 'failed:Deepgram connection closed']);
    });
  });

  describe('Nova-3 socket', () => {
    it('sends the same frames to Nova-3 on its listen address, and takes its words over the socket', async () => {
      const rec = recorder();
      const ears = await openRealEars(rec);
      feed(ears, 1);
      await waitUntil(() => flux.binary.length === 12 && nova.binary.length === 12);
      expect(nova.binary[0]).toEqual(flux.binary[0]);
      expect(nova.path).toBe(NOVA_PATH);
      expect(nova.auth).toBe(`Token ${KEY}`);
      nova.conn?.send(novaJson(0, 0.9, 'dzień', false));
      await sleep(50);
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => nova.texts.includes(FINALIZE));
      nova.conn?.send(novaJson(0, 1.0, 'Dzień dobry, jak mija dzień.', true));
      await waitUntil(() => rec.calls.length === 1);
      expect(rec.calls).toEqual(['ended:Dzień dobry, jak mija dzień.']);
    });

    it('a refused Nova-3 socket, with audio sent, gives the Flux text before the limit', async () => {
      novaMode = 'refuse';
      const rec = recorder();
      const ears = await openRealEars(rec);
      feed(ears, 1);
      await sleep(100);
      const sentAt = Date.now();
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      // The limit is SLOW: an answer that waited for it would arrive much later than this.
      expect(Date.now() - sentAt).toBeLessThan(1000);
      await settle();
      expect(rec.calls).toEqual(['ended:Dzień dobry']);
    });

    it('closes the real Nova-3 socket in the middle of a turn, and the turn goes on with Flux text', async () => {
      const rec = recorder();
      const ears = await openRealEars(rec);
      feed(ears, 1);
      await waitUntil(() => nova.binary.length === 12);
      nova.conn?.send(novaJson(0, 0.5, 'Dzień', false));
      await sleep(50);
      nova.conn?.close();
      await waitUntil(() => nova.closed);
      await sleep(100);
      fluxPeer().send(turn('EndOfTurn', 'Dzień dobry'));
      await waitUntil(() => rec.calls.length === 1);
      await settle();
      expect(rec.calls).toEqual(['ended:Dzień dobry']);
      fluxPeer().send(turn('StartOfTurn', ''));
      fluxPeer().send(turn('EndOfTurn', 'Ok'));
      await waitUntil(() => rec.calls.length === 3);
      expect(rec.calls).toEqual(['ended:Dzień dobry', 'started', 'ended:Ok']);
    });

    it('closes the Nova-3 socket that opens after close()', async () => {
      novaMode = 'hold';
      const rec = recorder();
      const ears = await openRealEars(rec);
      ears.close();
      await waitUntil(() => held !== undefined);
      held?.release();
      await waitUntil(() => nova.closed);
      expect(rec.calls).toEqual([]);
    });
  });
});
