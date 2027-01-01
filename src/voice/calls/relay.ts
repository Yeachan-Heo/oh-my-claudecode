/**
 * Fast voice calls over Twilio ConversationRelay. Twilio turns the callee's speech into `prompt` messages and speaks the
 * `text` messages this module sends. One agent session (fast-agent.ts) lives for the whole call: each callee turn is one
 * agent turn, and its text goes out as the agent produces it. This module knows the Twilio messages only and changes the
 * call through the LiveCallWriter; the manager writes the record. A connection is admitted once per call, while the call
 * is answered, and only with the Twilio signature of its wss address. The path carries an unguessable per-call secret.
 * Reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CallRecord, LiveCall, LiveCallWriter, LiveRest, SpokenLine, TurnTiming } from './core.js';
import { reason } from './core.js';
import type { FastAgent, FastReply, FastTurn, FastTurnInput, StartFastAgent } from './fast-agent.js';
import { relayUrl, verifyTwilioSignature } from './twilio.js';
import { acceptWebSocket, type WsConnection } from './ws.js';

export interface RelayDeps {
  manager: LiveCallWriter;
  authToken: string;
  publicBaseUrl: string;
  model: string;
  /** Starts the agent for a call. Not called for policy none. */
  startAgent: StartFastAgent;
  /** Length of one silent period. Defaults to 10 s. */
  silenceMs?: number;
  /** How long a failed call waits for the action callback before it is failed and hung up. Defaults to 15 s. */
  handoverMs?: number;
  /** Grace time after Twilio's off event before a farewell ends the call. Defaults to 400 ms. */
  hangupGraceMs?: number;
  /** Time after the estimated end of a farewell that Twilio never reported as over. Defaults to 3 s. */
  hangupMarginMs?: number;
}

export interface Relay {
  /** Starts the agent of a call, if the policy allows one, before the number is dialled. */
  open(record: CallRecord): Promise<LiveCall>;
  /** Upgrade handler for the relay path. A path with no open call, a bad signature or a second connection is refused. */
  upgrade: (pathname: string, request: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

const PATH_PREFIX = '/voice/relay/';
const DEFAULT_SILENCE_MS = 10_000;
const DEFAULT_HANDOVER_MS = 15_000;
/** Silent periods in a row that end the call. */
const SILENT_PERIODS_LIMIT = 3;
/** Speech rate used to estimate how long the agent talks when Twilio does not report the end of its speech. */
const SPEECH_CHARS_PER_SECOND = 12;
/** Time between Twilio's off event and the end of a call whose farewell was spoken, so an interrupt that follows at once still cuts it. */
const DEFAULT_HANGUP_GRACE_MS = 400;
/** Time after the estimated end of a farewell that Twilio never reported as over, before the call ends. */
const DEFAULT_HANGUP_MARGIN_MS = 3_000;

export function createRelay(deps: RelayDeps): Relay {
  const sessions = new Map<string, FastSession>();
  const limits: SessionLimits = {
    silenceMs: deps.silenceMs ?? DEFAULT_SILENCE_MS,
    handoverMs: deps.handoverMs ?? DEFAULT_HANDOVER_MS,
    hangupGraceMs: deps.hangupGraceMs ?? DEFAULT_HANGUP_GRACE_MS,
    hangupMarginMs: deps.hangupMarginMs ?? DEFAULT_HANGUP_MARGIN_MS,
  };
  return {
    async open(record: CallRecord): Promise<LiveCall> {
      const session = new FastSession(deps.manager, record.callId, limits, () => {
        sessions.delete(record.streamSecret);
      });
      const policy = record.policy;
      if (policy !== 'none') {
        session.begin(await deps.startAgent({ task: record.task, policy, model: deps.model }));
      }
      sessions.set(record.streamSecret, session);
      return session;
    },
    upgrade(pathname, request, socket, head) {
      const secret = pathname.startsWith(PATH_PREFIX) ? pathname.slice(PATH_PREFIX.length) : '';
      const session = sessions.get(secret);
      if (session === undefined) return refuse(socket, 404, 'Not Found');
      const header = request.headers['x-twilio-signature'];
      const signature = Array.isArray(header) ? header[0] : header;
      if (!verifyTwilioSignature(deps.authToken, relayUrl(deps.publicBaseUrl, secret), {}, signature)) {
        return refuse(socket, 403, 'Forbidden');
      }
      if (!session.admits()) return refuse(socket, 409, 'Conflict');
      const connection = acceptWebSocket(request, socket, head);
      if (connection !== undefined) session.attach(connection);
    },
  };
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
}

interface SessionLimits {
  silenceMs: number;
  handoverMs: number;
  hangupGraceMs: number;
  hangupMarginMs: number;
}

/** One agent reply: the callee words it answers, the text sent to Twilio so far, and the text still waiting for the connection. */
class Reply {
  /** Text sent to Twilio, in order. */
  sent = '';
  /** Text produced before the connection was ready. It goes out at setup. */
  queue: string[] = [];
  /** Set once the agent has finished the reply. */
  result: FastReply | undefined = undefined;
  /** Set when the reply has been stopped: no text goes out for it after this. */
  cancelled = false;
  /** Set once the closing token with last set has gone out. */
  lastSent = false;
  firstSentAt: number | undefined = undefined;
  /** Time from the start of the reply to its end: the agent's own total, or the moment the reply was stopped. */
  totalMs: number | undefined = undefined;
  fast: FastTurn | undefined = undefined;
  readonly startedAt = Date.now();
  /** What the agent was given with this turn. It goes back to the next turn if claude forgets the turn. */
  notesFrom = 0;
  ownerLines: string[] = [];
  previousHeard: string | undefined = undefined;
  /** Set when callee words came in while the reply was in progress: its hang-up does not end the call. */
  hangupCancelled = false;

  /**
   * `heard` is what the callee said for this reply, or null for the greeting. `opening` marks the greeting itself, which is
   * not interruptible and cannot end the call. `openingAsked` is set when the agent was asked to open: the greeting, or a
   * greeting given back, which is then answered with the callee words.
   */
  constructor(
    readonly heard: string | null,
    readonly opening: boolean,
    readonly openingAsked: boolean,
  ) {}
}

/** One call's relay: the agent, the WebSocket and the reply being spoken. The manager holds it as the live call. */
class FastSession implements LiveCall {
  private connection: WsConnection | undefined = undefined;
  /** Set once a connection has been admitted. The call admits no second one. */
  private attached = false;
  /** Set once the setup message has matched the call. Text goes out only from then on. */
  private ready = false;
  private closed = false;
  private failure: string | undefined = undefined;
  private agent: FastAgent | undefined = undefined;
  /** The reply being generated, or waiting for the connection. */
  private turn: Reply | undefined = undefined;
  /** A reply that spoke and whose lines are not recorded yet, because its speech may still play. */
  private unrecorded: Reply | undefined = undefined;
  /** Callee words that have no reply yet. */
  private owed: string | null = null;
  /** Set by an owner line. When that line's speech ends, the owed words are answered. Cleared by a new turn and by an interrupt. */
  private ownerLinePending = false;
  /** True while the greeting is still open: not spoken, and no later turn has started. */
  private greetingOpen = false;
  /** Owner lines said since the last agent turn started. */
  private ownerLines: string[] = [];
  private notesSeen = 0;
  /** What the callee heard of the last reply that was cut by an interruption. */
  private cutHeard: string | undefined = undefined;
  /** The greeting was given up before claude began it: the next turn opens the conversation. */
  private openingOwed = false;
  /** Twilio says the agent is speaking, until it says it has stopped. */
  private speaking = false;
  /** Set when Twilio's off event came after the last text sent; cleared when text goes out or the agent speaks again. */
  private offAfterText = false;
  /** Set when Twilio's on event came after the first text of the current reply or owner line. */
  private speechSeenAfterText = false;
  /** Estimated end of the agent's speech, used when Twilio does not report it. */
  private speechDeadline = 0;
  private speechTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  /** The pending end of a farewell call: the grace time after Twilio's off event, or the margin after the estimate ran out. */
  private hangupTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private silentPeriods = 0;
  private handoverTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  /**
   * Set when the agent's reply ended the call. The call ends once that reply's speech is over, unless the callee or the owner
   * speaks first.
   */
  private hangupPending = false;
  /** Set while the call is being ended. Owner lines are refused then, because the record is being written. */
  private ending = false;

  constructor(
    private readonly manager: LiveCallWriter,
    readonly callId: string,
    private readonly limits: SessionLimits,
    private readonly forget: () => void,
  ) {}

  get failed(): string | undefined {
    return this.failure;
  }

  /** Starts the agent's greeting. It is prepared now and sent once the connection is set up. */
  begin(agent: FastAgent): void {
    this.agent = agent;
    this.greetingOpen = true;
    agent.onExit((why) => this.fail(why));
    this.startTurn(agent, null, true);
  }

  /** Whether a Twilio connection may attach now: only one, and only while the call is answered. */
  admits(): boolean {
    if (this.attached || this.closed) return false;
    const record = this.manager.get(this.callId);
    return record.mode === 'fast' && record.state === 'answered';
  }

  attach(connection: WsConnection): void {
    this.connection = connection;
    this.attached = true;
    connection.on('message', (text: string) => this.onMessage(text));
    connection.on('close', () => this.onConnectionClosed());
  }

  /** Says the owner's line on the call. The line is a turn of its own: a reply in progress is closed before it. */
  say(text: string): void {
    if (this.closed) throw new Error('the call has ended');
    if (this.ending) throw new Error('the call is ending');
    if (this.failure !== undefined) throw new Error('the call is switching to classic: say the line again in a moment');
    if (!this.ready) throw new Error('the call is not connected yet');
    if (text.trim() === '') throw new Error('the line is empty');
    this.cancelHangup();
    const current = this.turn;
    if (current !== undefined) this.stop(current, true);
    this.flushUnrecorded();
    this.greetingOpen = false;
    this.openingOwed = false;
    this.silentPeriods = 0;
    this.ownerLines.push(text);
    this.ownerLinePending = true;
    this.offAfterText = false;
    this.speechSeenAfterText = false;
    this.send({ type: 'text', token: text, last: true, interruptible: false });
    this.extendSpeech(text.length);
    let unrecorded: string | undefined;
    try {
      this.manager.recordTurn(this.callId, [{ who: 'owner', text }]);
    } catch (error) {
      unrecorded = reason(error);
    }
    this.refresh();
    // The line has been said: only its record failed, so the caller must not say it again.
    if (unrecorded !== undefined) throw new Error(`the line was said but is not recorded: ${unrecorded}`);
  }

  /** Stops the call here. The rest is what the manager writes to the record: lines not yet recorded and the callee words without a reply. */
  close(): LiveRest {
    if (this.closed) return { lines: [], unanswered: null, opening: false };
    this.closed = true;
    const current = this.turn;
    if (current !== undefined) this.stop(current, false);
    this.clearTimers();
    const unrecorded = this.unrecorded;
    const rest: LiveRest = {
      lines: unrecorded === undefined ? [] : replyLines(unrecorded),
      unanswered: this.owed,
      opening: this.greetingOpen || this.openingOwed,
    };
    if (unrecorded !== undefined && !unrecorded.opening) rest.timing = timingOf(unrecorded, false);
    // The last cut reply was heard in no word: the next turn says it again.
    if (this.cutHeard === '') rest.unheard = true;
    this.unrecorded = undefined;
    this.agent?.close();
    this.connection?.close(1000);
    this.forget();
    return rest;
  }

  private onMessage(text: string): void {
    if (this.closed) return;
    const message = parseMessage(text);
    if (message === undefined) {
      this.fail('twilio: malformed message');
      return;
    }
    try {
      this.dispatch(message);
    } catch (error) {
      this.fail(reason(error));
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    switch (message.type) {
      case 'setup':
        return this.onSetup(stringOf(message.callSid));
      case 'prompt':
        return this.onPrompt(stringOf(message.voicePrompt), message.last === true);
      case 'interrupt':
        return this.onInterrupt(stringOf(message.utteranceUntilInterrupt));
      case 'info':
        if (message.name === 'agentSpeaking') this.onSpeaking(message.value === 'on');
        return;
      case 'error':
        return this.fail(`twilio: ${stringOf(message.description) || 'error'}`);
      default:
        return;
    }
  }

  private onSetup(callSid: string): void {
    if (this.ready) return;
    if (this.manager.get(this.callId).providerCallId !== callSid) {
      this.fail('twilio: the call sid does not match the call');
      this.connection?.close(1008);
      return;
    }
    this.ready = true;
    const turn = this.turn;
    if (turn !== undefined) {
      if (turn.result !== undefined) this.closeReply(turn);
      else this.flush(turn);
    }
    this.settleFailure();
    this.refresh();
  }

  private onPrompt(voicePrompt: string, last: boolean): void {
    const text = voicePrompt.trim();
    // Any words of the callee keep the call open: a farewell that the callee answers is not the end.
    if (text !== '') this.cancelHangup();
    if (!last || text === '' || this.closed) return;
    if (this.failure !== undefined) {
      // After a failure no agent answers: the callee's words wait for the close, which hands them back as unanswered.
      this.owed = joinWords(this.owed, text);
      return;
    }
    this.silentPeriods = 0;
    const agent = this.agent;
    if (agent === undefined) {
      // Policy none: no agent answers, so the callee's line is recorded as it is.
      this.manager.recordTurn(this.callId, [{ who: 'callee', text }]);
      this.refresh();
      return;
    }
    // Words of a reply that has said nothing are not lost: they join the new line into one turn.
    const previous = this.turn;
    if (previous !== undefined) this.stop(previous, true);
    const heard = joinWords(this.owed, text);
    this.owed = null;
    this.startTurn(agent, heard, false);
  }

  private onInterrupt(heard: string): void {
    if (this.closed || this.failure !== undefined) return;
    this.cancelHangup();
    const current = this.turn;
    if (current !== undefined) this.stop(current, false);
    this.stopSpeech();
    this.speaking = false;
    this.ownerLinePending = false;
    const cut = this.unrecorded;
    if (cut !== undefined) {
      this.cutHeard = heard;
      // An interrupted reply is timed to the interruption, even when the agent had already reported its total.
      cut.totalMs = Date.now() - cut.startedAt;
      // The reply stays unrecorded until its lines are written: a failed write leaves them for the close to save.
      this.recordReply(cut, true);
      this.unrecorded = undefined;
      this.manager.trimLastLine(this.callId, cut.sent, heard);
    }
    this.refresh();
  }

  /**
   * Twilio's speaker event. An off event ends the speech and records the lines it carried. An on event is bounded by the
   * estimate of the text sent, so a missing off event cannot hold the call busy.
   */
  private onSpeaking(on: boolean): void {
    if (on) {
      this.speaking = true;
      this.speechSeenAfterText = true;
      this.offAfterText = false;
      this.extendSpeech(0);
    } else {
      this.speaking = false;
      // An off event with no on event since the last first text belongs to an earlier line, which Twilio reports late.
      // The estimate ends that speech, so the call is neither cut in the grace time nor left without an end.
      if (!this.speechSeenAfterText) {
        this.refresh();
        return;
      }
      this.offAfterText = true;
      this.stopSpeech();
      // A farewell keeps its lines unrecorded through the grace time, so an interrupt that follows can cut them.
      if (this.turn === undefined && !this.hangupPending) this.flushUnrecorded();
      this.answerOwedAfterLine();
      this.endAfterFarewell();
    }
    this.refresh();
  }

  /**
   * Answers the callee words that a reply gave back when an owner line cut it. Once that line has finished nothing else starts
   * their turn, so the end of the line does. The owed words are taken here, so a second end of speech answers nothing.
   */
  private answerOwedAfterLine(): void {
    if (!this.ownerLinePending) return;
    this.ownerLinePending = false;
    const agent = this.agent;
    if (agent === undefined || this.owed === null || this.turn !== undefined) return;
    if (this.closed || this.ending || this.failure !== undefined) return;
    const heard = this.owed;
    this.owed = null;
    this.startTurn(agent, heard, false);
  }

  private onConnectionClosed(): void {
    this.connection = undefined;
    this.ready = false;
    if (this.closed) return;
    this.fail('twilio: the connection closed');
    this.settleFailure();
  }

  private startTurn(agent: FastAgent, heard: string | null, first: boolean): void {
    this.ownerLinePending = false;
    this.flushUnrecorded();
    // A failed write has failed the call: no turn starts, and its callee words wait for the close, which saves them as unanswered.
    if (this.failure !== undefined) {
      this.owed = joinWords(this.owed, heard);
      return;
    }
    const record = this.manager.get(this.callId);
    const opening = first || this.openingOwed;
    this.openingOwed = false;
    const input: FastTurnInput = {
      heard,
      opening,
      notes: record.notes.slice(this.notesSeen),
      ownerLines: this.ownerLines,
    };
    const reply = new Reply(heard, first, opening);
    reply.notesFrom = this.notesSeen;
    reply.ownerLines = this.ownerLines;
    reply.previousHeard = this.cutHeard;
    if (this.cutHeard !== undefined) input.previousHeard = this.cutHeard;
    this.notesSeen = record.notes.length;
    this.ownerLines = [];
    this.cutHeard = undefined;
    if (!opening) this.greetingOpen = false;
    this.turn = reply;
    const fast = agent.turn(input, (chunk) => this.onChunk(reply, chunk));
    reply.fast = fast;
    void fast.done
      .then((result) => {
        if (result !== 'cancelled') this.onReply(reply, result);
      })
      .catch((error: unknown) => this.onReplyError(reply, error));
    this.refresh();
  }

  private onChunk(reply: Reply, chunk: string): void {
    if (reply.cancelled || chunk === '') return;
    if (this.ready) this.sendToken(reply, chunk);
    else reply.queue.push(chunk);
  }

  private onReply(reply: Reply, result: FastReply): void {
    if (reply.cancelled || this.closed) return;
    reply.result = result;
    reply.totalMs = result.totalMs;
    if (this.ready) this.closeReply(reply);
  }

  private onReplyError(reply: Reply, error: unknown): void {
    if (reply.cancelled || this.closed) return;
    this.fail(reason(error));
  }

  /** The agent is done with the reply. Its queued text goes out with the closing token, and its lines are recorded once its speech ends. */
  private closeReply(reply: Reply): void {
    this.flush(reply);
    if (this.turn === reply) this.turn = undefined;
    if (reply.openingAsked) this.greetingOpen = false;
    if (reply.sent === '') this.recordReply(reply, false);
    else this.unrecorded = reply;
    // The greeting cannot end the call: a hang-up is read only from a reply to the callee.
    if (reply.result?.hangup === true && !reply.opening && !reply.hangupCancelled) this.hangupPending = true;
    this.endAfterFarewell();
    this.refresh();
  }

  /** Sends the queued text of a reply, and closes its stream once the agent has finished it. */
  private flush(reply: Reply): void {
    for (const token of reply.queue.splice(0)) this.sendToken(reply, token);
    if (reply.result !== undefined) this.closeStream(reply);
  }

  private sendToken(reply: Reply, token: string): void {
    if (reply.firstSentAt === undefined) {
      reply.firstSentAt = Date.now();
      this.speechSeenAfterText = false;
    }
    if (reply.openingAsked) this.greetingOpen = false;
    reply.sent += token;
    this.offAfterText = false;
    this.send({ type: 'text', token, last: false, interruptible: !reply.opening });
    this.extendSpeech(token.length);
  }

  /** Closes the stream of a reply that has said something, with an empty token that has last set. */
  private closeStream(reply: Reply): void {
    if (reply.sent === '' || reply.lastSent || !this.ready) return;
    reply.lastSent = true;
    this.send({ type: 'text', token: '', last: true, interruptible: !reply.opening });
  }

  /**
   * Stops a reply: no more text goes out for it. What it said is recorded later. A reply that claude has not begun is forgotten
   * by it, so what it was given goes back to the next turn. A reply that claude has begun stays in its memory: its callee words
   * are recorded here once, and the next turn is told that the reply was not heard. While the call is closing or failing, nothing
   * is recorded here: the record is being written, and the words go back to the owed words, which the write saves.
   */
  private stop(reply: Reply, closing: boolean): void {
    reply.cancelled = true;
    if (reply.totalMs === undefined) reply.totalMs = Date.now() - reply.startedAt;
    const begun = reply.fast?.textStarted === true;
    reply.fast?.cancel();
    reply.queue = [];
    if (this.turn === reply) this.turn = undefined;
    if (closing) this.closeStream(reply);
    if (reply.sent !== '') this.unrecorded = reply;
    else if (begun && !this.closed && this.failure === undefined) {
      if (reply.heard !== null) this.manager.recordTurn(this.callId, [{ who: 'callee', text: reply.heard }]);
      this.cutHeard = '';
    } else this.giveBack(reply);
    this.refresh();
  }

  /** Gives back what a reply was given: its words, notes, owner lines, cut and, when it asked for it, the opening. */
  private giveBack(reply: Reply): void {
    this.owed = joinWords(this.owed, reply.heard);
    this.ownerLines.unshift(...reply.ownerLines);
    this.notesSeen = reply.notesFrom;
    if (reply.previousHeard !== undefined) this.cutHeard = reply.previousHeard;
    if (reply.openingAsked) this.openingOwed = true;
  }

  private flushUnrecorded(): void {
    const reply = this.unrecorded;
    if (reply === undefined) return;
    // The lines stay unrecorded until the write succeeds: a failed write fails the call, and the close saves them.
    try {
      this.recordReply(reply, false);
    } catch (error) {
      this.fail(reason(error));
      return;
    }
    this.unrecorded = undefined;
  }

  /**
   * Starts the end of a farewell once it is no longer being spoken. Twilio's off event after the last text sends the grace
   * time. Without that event the estimate ran out, so the margin applies: a farewell Twilio never reports as over is not cut.
   */
  private endAfterFarewell(): void {
    if (!this.hangupPending || this.speaking || this.speechTimer !== undefined) return;
    this.scheduleHangup(this.offAfterText ? this.limits.hangupGraceMs : this.limits.hangupMarginMs);
  }

  /** Ends the call after the delay. A later schedule replaces the pending one. */
  private scheduleHangup(delayMs: number): void {
    if (this.hangupTimer !== undefined) clearTimeout(this.hangupTimer);
    this.hangupTimer = setTimeout(() => this.hangupDue(), delayMs);
  }

  /**
   * Records the farewell, then ends the call. Speech that started again during the delay holds the end: the estimate of that
   * speech schedules it again once that speech is over. A failed hang-up leaves the call open, as the silence counter does.
   */
  private hangupDue(): void {
    this.hangupTimer = undefined;
    if (!this.hangupPending || this.speaking || this.speechTimer !== undefined) return;
    this.hangupPending = false;
    this.flushUnrecorded();
    this.ending = true;
    void this.manager.end(this.callId).catch(() => {
      // A failed hang-up leaves the call open, so owner lines are accepted again.
      this.ending = false;
    });
  }

  /** Drops a pending hang-up: a callee or owner line, an interrupt, a failure or the close of the call. */
  private cancelHangup(): void {
    this.hangupPending = false;
    if (this.hangupTimer !== undefined) clearTimeout(this.hangupTimer);
    this.hangupTimer = undefined;
    // Words that came in while a reply is in progress mean its hang-up does not end the call.
    if (this.turn !== undefined) this.turn.hangupCancelled = true;
  }

  /** The greeting is recorded without timing: the time spent dialling before the callee answers is not a turn. */
  private recordReply(reply: Reply, interrupted: boolean): void {
    this.manager.recordTurn(this.callId, replyLines(reply), reply.opening ? undefined : timingOf(reply, interrupted));
  }

  /**
   * Ends the call on the Twilio side. The agent stops, and the end message asks Twilio for the action callback. The
   * record stays open: the action callback switches the call to classic, and the handover timer fails it when no
   * action comes.
   */
  private fail(failure: string): void {
    if (this.closed || this.failure !== undefined) return;
    this.failure = failure;
    this.cancelHangup();
    const turn = this.turn;
    // The spoken text is closed with its last token, so the end message comes after it.
    if (turn !== undefined) this.stop(turn, true);
    this.stopSpeech();
    this.clearSilence();
    this.settleFailure();
  }

  /** Sends the end message once the connection is up, or starts the handover timer when the connection is already gone. */
  private settleFailure(): void {
    if (this.failure === undefined || this.handoverTimer !== undefined) return;
    if (this.connection !== undefined) {
      if (!this.ready) return;
      this.send({ type: 'end', handoffData: JSON.stringify({ reason: this.failure }) });
    } else if (!this.attached) {
      return;
    }
    this.handoverTimer = setTimeout(() => this.handoverExpired(), this.limits.handoverMs);
  }

  private handoverExpired(): void {
    this.handoverTimer = undefined;
    const failure = this.failure;
    if (this.closed || failure === undefined) return;
    const state = this.manager.get(this.callId).state;
    if (state === 'completed' || state === 'failed') return;
    try {
      this.manager.setState(this.callId, 'failed', { failure: `fast: ${failure}` });
    } catch (error) {
      console.error(`[omc-voice] fast call ${this.callId} not marked failed: ${reason(error)}`);
    }
    // A failed hangup leaves the call failed, as the manager documents.
    void this.manager.end(this.callId).catch(() => undefined);
  }

  /**
   * Runs the silence counter while the call is idle: connected, no failure, no reply in progress, and the agent is not
   * speaking. A busy call stops the counter; the next idle stretch starts a new period.
   */
  private refresh(): void {
    const busy = this.turn !== undefined || this.speaking || this.speechTimer !== undefined;
    if (!this.ready || this.closed || this.failure !== undefined || busy) {
      this.clearSilence();
      return;
    }
    if (this.silenceTimer === undefined) {
      this.silenceTimer = setTimeout(() => this.silencePeriod(), this.limits.silenceMs);
    }
  }

  private silencePeriod(): void {
    this.silenceTimer = undefined;
    this.silentPeriods += 1;
    if (this.silentPeriods >= SILENT_PERIODS_LIMIT) {
      // A failed hangup is tried again in the next period, while the call stays open.
      void this.manager.end(this.callId).catch(() => undefined);
    }
    this.refresh();
  }

  /** Extends the estimated end of the agent's speech by the time the characters take to say. */
  private extendSpeech(chars: number): void {
    const now = Date.now();
    this.speechDeadline = Math.max(now, this.speechDeadline) + (chars / SPEECH_CHARS_PER_SECOND) * 1000;
    if (this.speechTimer !== undefined) clearTimeout(this.speechTimer);
    this.speechTimer = setTimeout(() => {
      this.speechTimer = undefined;
      // The estimate has run out, so the agent is taken as done speaking even if Twilio never says so. A pending hang-up waits
      // the margin for an off event that does not come. The unrecorded lines wait for the off event, a new turn, the hang-up or
      // the close, because the callee may still cut in until then.
      this.speaking = false;
      if (this.hangupPending) this.scheduleHangup(this.limits.hangupMarginMs);
      this.answerOwedAfterLine();
      this.refresh();
    }, this.speechDeadline - now);
  }

  private stopSpeech(): void {
    if (this.speechTimer !== undefined) clearTimeout(this.speechTimer);
    this.speechTimer = undefined;
    this.speechDeadline = 0;
  }

  private clearSilence(): void {
    if (this.silenceTimer !== undefined) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private clearTimers(): void {
    this.cancelHangup();
    this.clearSilence();
    this.stopSpeech();
    if (this.handoverTimer !== undefined) clearTimeout(this.handoverTimer);
    this.handoverTimer = undefined;
  }

  private send(message: Record<string, unknown>): void {
    this.connection?.send(JSON.stringify(message));
  }
}

/** The timing of a reply that is a turn of its own. The greeting has none: the time spent dialling before the callee answers is not a turn. */
function timingOf(reply: Reply, interrupted: boolean): TurnTiming {
  const timing: TurnTiming = { totalMs: reply.totalMs ?? Date.now() - reply.startedAt };
  if (reply.result !== undefined) timing.firstTextMs = reply.result.firstTextMs;
  if (reply.firstSentAt !== undefined) timing.firstSentMs = reply.firstSentAt - reply.startedAt;
  if (interrupted) timing.interrupted = true;
  return timing;
}

function replyLines(reply: Reply): SpokenLine[] {
  const lines: SpokenLine[] = [];
  if (reply.heard !== null) lines.push({ who: 'callee', text: reply.heard });
  if (reply.sent !== '') lines.push({ who: 'agent', text: reply.sent });
  return lines;
}

/** Joins two pieces of callee words; a null or empty side leaves the other one as it is. */
function joinWords(first: string | null, second: string | null): string | null {
  if (first === null || first === '') return second;
  if (second === null || second === '') return first;
  return `${first} ${second}`;
}

function parseMessage(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
