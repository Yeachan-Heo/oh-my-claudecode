import { reason } from './core.js';
import { openStreamLine } from './stream-line.js';
import { STREAM_PATH_PREFIX } from './twilio.js';
import { acceptWebSocket } from './ws.js';
const DEFAULT_SILENCE_MS = 10_000;
const DEFAULT_HANDOVER_MS = 15_000;
const DEFAULT_MAX_CALL_MS = 600_000;
/** Silent periods in a row that end the call. */
const SILENT_PERIODS_LIMIT = 3;
/** Speech rate used to estimate how much of a reply the callee heard while the mouth still speaks. */
const SPEECH_CHARS_PER_SECOND = 12;
const CLOSE_NORMAL = 1000;
/** Close code for a connection whose start message names another call. */
const CLOSE_POLICY = 1008;
const SILENT = { heardMs: 0, sentMs: 0 };
/** One call's session: the agent, the mouth, the ears and the Twilio connection. The manager holds it as the live call. */
class StreamSession {
    deps;
    limits;
    callId;
    agent;
    mouth;
    forget;
    queue = [];
    /** Owner lines not yet given to an agent turn. */
    ownerLines = [];
    /** Notes given back by a stopped turn. They go to the next turn before the new notes. */
    pendingNotes = [];
    notesSeen = 0;
    /** Callee audio that came before the ears were open. */
    pendingAudio = [];
    events;
    connection = undefined;
    attached = false;
    ready = false;
    closed = false;
    failure = undefined;
    line = undefined;
    ears = undefined;
    /** Words of callee lines that ended without a reply. They are joined in front of the next reply. */
    owed = null;
    /** What the callee heard of the last reply that was cut. Given to the next agent turn. */
    cutHeard = undefined;
    /**
     * Claude has the callee's words of a reply that was given up after its first text, but no reply was heard. The next agent turn
     * is started without new words, so the question is answered once.
     */
    unheard = false;
    /** The last cut reply was heard in no word. Cleared by a reply that plays in full and by a cut that the callee heard words of. */
    cutUnheard = false;
    calleeSpeaking = false;
    silentPeriods = 0;
    greetingSpoken = false;
    silenceTimer = undefined;
    maxTimer = undefined;
    handoverTimer = undefined;
    startTimer = undefined;
    constructor(deps, limits, callId, agent, mouth, forget) {
        this.deps = deps;
        this.limits = limits;
        this.callId = callId;
        this.agent = agent;
        this.mouth = mouth;
        this.forget = forget;
        agent.onExit((why) => this.fail(`agent: ${why}`));
        this.events = {
            started: () => this.onCalleeSpeaking(),
            likelyEnded: (text) => this.onLikelyEnded(text),
            resumed: () => this.onCalleeSpeaking(),
            ended: (text) => this.onEnded(text),
            dropped: () => this.onDropped(),
            failed: (why) => this.fail(`ears: ${why}`),
        };
    }
    get failed() {
        return this.failure;
    }
    /** Starts the greeting. Its audio waits for the start of the stream. */
    greet() {
        this.startAgentTurn('greeting', null, null, true);
    }
    /** Whether a Twilio connection may attach now: one only, and only while the call is open. */
    admits() {
        if (this.attached || this.closed || this.failure !== undefined)
            return false;
        const { state } = this.deps.manager.get(this.callId);
        return state !== 'completed' && state !== 'failed';
    }
    attach(connection) {
        this.connection = connection;
        this.attached = true;
        this.startTimer = setTimeout(() => this.fail('twilio: no start message'), this.limits.handoverMs);
        connection.on('message', (text) => this.onMessage(text));
        connection.on('close', () => this.onConnectionClosed());
    }
    /**
     * Says an owner line. It sounds after the speech already on the line, and before every reply that has not sounded, so a
     * probe or a waiting reply does not hold it back. The replies stay queued and are answered after it.
     */
    say(text) {
        if (this.closed)
            throw new Error('the call has ended');
        if (this.failure !== undefined)
            throw new Error('the call has failed');
        if (!this.ready)
            throw new Error('the call is not connected yet');
        if (text.trim() === '')
            throw new Error('the line is empty');
        this.silentPeriods = 0;
        this.ownerLines.push(text);
        const turn = this.newTurn('owner', null, null, true);
        turn.text = text;
        turn.speech.write(text);
        turn.speech.end();
        const at = this.queue.findIndex((item) => !item.sounding && item.kind !== 'owner');
        if (at === -1)
            this.queue.push(turn);
        else
            this.queue.splice(at, 0, turn);
        this.answerOwed();
        this.advance();
        this.refresh();
    }
    /**
     * Stops the call here. Synchronous and idempotent. The rest is what was said and is not recorded yet, the callee words with
     * no reply, whether the greeting was not spoken, and whether the callee missed the last reply. The agent, the ears and the mouth are closed.
     */
    close() {
        if (this.closed)
            return { lines: [], unanswered: null, opening: false };
        this.closed = true;
        const head = this.queue[0];
        // Only the head can be on the line. Its audio is cleared once, and what it made the callee hear is recorded below.
        const report = head?.sounding && head.audioSent && this.line !== undefined ? this.line.clear() : SILENT;
        // Counted before the flags are read: a head the callee heard part of is not a reply the callee missed.
        const headHeard = head?.sounding && head.audioSent ? heardWords(head, report) : '';
        const lines = [];
        // The flag is set now, or a turn that took it leaves unfinished: the callee has not heard the last reply.
        let unheard = this.unheard;
        for (const turn of this.queue.splice(0)) {
            if (turn.unheardBefore && (turn !== head || headHeard === ''))
                unheard = true;
            if (turn === head && turn.kind !== 'owner' && turn.sounding && turn.audioSent) {
                lines.push(...spokenLines(turn, headHeard));
            }
            else if (turn.kind === 'owner') {
                if (turn === head && turn.sounding && turn.audioSent)
                    lines.push(...spokenLines(turn, headHeard));
            }
            else if (turn.kind === 'answer') {
                this.owed = joinWords(this.owed, turn.heard);
            }
            lines.push(...turn.after);
            stopTurn(turn);
        }
        if (this.cutUnheard && headHeard === '')
            unheard = true;
        const unanswered = this.owed;
        this.owed = null;
        this.clearTimers();
        this.stopEars();
        this.line?.close();
        this.agent.close();
        this.mouth.close();
        this.connection?.close(CLOSE_NORMAL);
        this.forget();
        const rest = { lines, unanswered, opening: !this.greetingSpoken };
        if (unheard)
            rest.unheard = true;
        return rest;
    }
    onMessage(text) {
        if (this.closed)
            return;
        const message = parseMessage(text);
        if (message === undefined) {
            this.fail('twilio: malformed message');
            return;
        }
        try {
            this.dispatch(message);
        }
        catch (error) {
            this.fail(reason(error));
        }
    }
    dispatch(message) {
        switch (message.event) {
            case 'start':
                this.onStart(objectOf(message.start));
                return;
            case 'media':
                this.onMedia(objectOf(message.media).payload);
                return;
            case 'mark':
                this.line?.markReceived(stringOf(objectOf(message.mark).name));
                return;
            case 'stop':
                this.onStop();
                return;
            default:
                return;
        }
    }
    onStart(start) {
        if (this.ready || this.closed || this.failure !== undefined)
            return;
        const connection = this.connection;
        if (connection === undefined)
            return;
        if (stringOf(start.callSid) !== this.deps.manager.get(this.callId).providerCallId) {
            this.fail('twilio: the call sid does not match the call', CLOSE_POLICY);
            return;
        }
        const streamSid = stringOf(start.streamSid);
        if (streamSid === '') {
            this.fail('twilio: the stream has no sid');
            return;
        }
        this.ready = true;
        this.clearStart();
        this.deps.manager.setState(this.callId, 'answered');
        this.line = openStreamLine(connection, streamSid);
        this.maxTimer = setTimeout(() => this.endCall(), this.limits.maxCallMs);
        this.deps.openEars(this.deps.language, this.events).then((ears) => this.onEars(ears), (error) => this.fail(`ears: ${reason(error)}`));
        this.advance();
        this.refresh();
    }
    onEars(ears) {
        if (this.closed || this.failure !== undefined) {
            ears.close();
            return;
        }
        this.ears = ears;
        for (const audio of this.pendingAudio.splice(0))
            ears.hear(audio);
    }
    /** Every callee audio message goes to the ears at once, while the agent speaks as well. */
    onMedia(payload) {
        if (typeof payload !== 'string' || this.closed || this.failure !== undefined)
            return;
        const audio = Buffer.from(payload, 'base64');
        if (this.ears === undefined)
            this.pendingAudio.push(audio);
        else
            this.ears.hear(audio);
    }
    onStop() {
        if (this.closed || this.failure !== undefined)
            return;
        this.deps.manager.setState(this.callId, 'completed', { hungUp: true });
    }
    onConnectionClosed() {
        this.connection = undefined;
        if (this.closed || this.failure !== undefined)
            return;
        this.fail('twilio: the connection closed');
    }
    /**
     * Ends the speech and the listening, and closes the stream. Once the stream was attached, the handover timer fails the call
     * unless Twilio's action changes it first. Before any stream attached, no timer starts: the call keeps its state, and the
     * manager reads the failure from `failed`, as relay.ts does while the call still rings.
     */
    fail(failure, code = CLOSE_NORMAL) {
        if (this.closed || this.failure !== undefined)
            return;
        this.failure = failure;
        for (const turn of this.queue)
            stopTurn(turn);
        this.stopEars();
        this.clearSilence();
        this.clearMax();
        this.clearStart();
        if (this.attached)
            this.handoverTimer = setTimeout(() => this.handoverExpired(), this.limits.handoverMs);
        this.connection?.close(code);
    }
    handoverExpired() {
        this.handoverTimer = undefined;
        if (this.closed || this.failure === undefined)
            return;
        const { state } = this.deps.manager.get(this.callId);
        if (state === 'completed' || state === 'failed')
            return;
        this.deps.manager.setState(this.callId, 'failed', { failure: `stream: ${this.failure}` });
        this.endCall();
    }
    stopEars() {
        this.ears?.close();
        this.ears = undefined;
        this.pendingAudio.length = 0;
    }
    /**
     * Callee words began, or the callee resumed. A sounding reply is cut at once. Replies that have not sounded give their words
     * back: a probe's words are a line still in progress and are dropped, since the next event carries the whole line again.
     */
    onCalleeSpeaking() {
        if (this.closed || this.failure !== undefined)
            return;
        this.calleeSpeaking = true;
        this.silentPeriods = 0;
        const head = this.queue[0];
        if (head !== undefined && head.kind === 'answer' && head.sounding && head.audioSent)
            this.cut(head);
        for (const turn of [...this.queue]) {
            if (turn.kind === 'answer' && !turn.audioSent)
                this.giveBack(turn);
        }
        this.advance();
        this.refresh();
    }
    /** The callee's line has probably ended: its reply starts, but its speech does not sound until `ended`. */
    onLikelyEnded(text) {
        if (this.closed || this.failure !== undefined)
            return;
        const probe = this.queue.find((turn) => turn.kind === 'answer' && !turn.go);
        if (probe !== undefined) {
            if (sameLine(probe.calleeLine, text))
                return;
            this.giveBack(probe);
        }
        const line = text === '' ? null : text;
        const carried = this.owed;
        this.owed = null;
        if (carried === null && line === null)
            return;
        this.startAgentTurn('answer', carried, line, false);
        this.refresh();
    }
    /** The callee's line has ended: the reply sounds once the queue reaches it. A probe for the same line is kept. */
    onEnded(text) {
        if (this.closed || this.failure !== undefined)
            return;
        this.calleeSpeaking = false;
        this.silentPeriods = 0;
        const probe = this.queue.find((turn) => turn.kind === 'answer' && !turn.go);
        if (probe !== undefined && sameLine(probe.calleeLine, text)) {
            // Same words, but the text that ends the line is the one kept: the record and the owed words take it, not the early text.
            probe.calleeLine = text === '' ? null : text;
            probe.heard = joinWords(probe.carried, probe.calleeLine);
            probe.go = true;
            this.advance();
        }
        else {
            if (probe !== undefined)
                this.giveBack(probe);
            const line = text === '' ? null : text;
            const carried = this.owed;
            this.owed = null;
            if (carried !== null || line !== null || this.unheard)
                this.startAgentTurn('answer', carried, line, true);
        }
        this.refresh();
    }
    /** A line that started and ended without words. The owed words that no reply took are answered now. */
    onDropped() {
        if (this.closed || this.failure !== undefined)
            return;
        this.calleeSpeaking = false;
        this.answerOwed();
        this.refresh();
    }
    /**
     * Starts a reply to the owed words, or to the unheard question when the callee has said nothing new. It waits while the callee
     * speaks, since the line is not finished, and while a reply that may sound is already queued.
     */
    answerOwed() {
        const unheard = this.unheard && !this.calleeSpeaking;
        if (this.owed === null && !unheard)
            return;
        if (this.queue.some((turn) => turn.kind === 'answer' && turn.go))
            return;
        const carried = this.owed;
        this.owed = null;
        this.startAgentTurn('answer', carried, null, true);
    }
    /**
     * The head is on the line and has sent audio: clear the line, stop the reply and record what was heard. One synchronous step.
     * The heard part is taken before the stop, while the mouth still runs.
     */
    cut(turn) {
        const report = this.line?.clear() ?? SILENT;
        const heard = heardWords(turn, report);
        stopTurn(turn);
        this.record(turn, heard, true);
        this.drop(turn);
        this.cutHeard = heard;
        this.cutUnheard = heard === '';
    }
    /**
     * Stops a reply that has not sounded. Claude forgets a turn it has not begun, so the turn's words, notes, owner lines and any
     * earlier cut go back to the next turn: a reply to an ended line gives its words back to the owed words, while a probe gives back only
     * the words it carried, since its own line is still in progress. A turn claude has begun stays in its memory, so nothing goes
     * back to it: its words are recorded once here, and the next turn is told the reply was not heard. The unheard question is
     * answered by the next turn, unless the callee speaks first and that line replaces it.
     */
    giveBack(turn) {
        const begun = turn.fast?.textStarted === true;
        stopTurn(turn);
        if (begun) {
            const words = turn.go ? turn.heard : turn.carried;
            this.drop(turn, words === null ? [] : [{ who: 'callee', text: words }]);
            this.cutHeard = '';
            if (words !== null || turn.unheardBefore)
                this.unheard = true;
            return;
        }
        this.drop(turn);
        this.owed = joinWords(turn.go ? turn.heard : turn.carried, this.owed);
        this.ownerLines.unshift(...turn.ownerLines);
        this.pendingNotes.unshift(...turn.notes);
        if (turn.previousHeard !== undefined)
            this.cutHeard = turn.previousHeard;
        if (turn.unheardBefore)
            this.unheard = true;
    }
    startAgentTurn(kind, carried, calleeLine, go) {
        const turn = this.newTurn(kind, carried, calleeLine, go);
        if (kind === 'answer') {
            turn.unheardBefore = this.unheard;
            this.unheard = false;
        }
        this.queue.push(turn);
        turn.notes.push(...this.takeNotes());
        turn.ownerLines.push(...this.ownerLines.splice(0));
        const input = {
            heard: turn.heard,
            opening: kind === 'greeting',
            notes: [...turn.notes],
            ownerLines: [...turn.ownerLines],
        };
        if (this.cutHeard !== undefined) {
            input.previousHeard = this.cutHeard;
            turn.previousHeard = this.cutHeard;
            this.cutHeard = undefined;
        }
        const fast = this.agent.turn(input, (chunk) => this.onChunk(turn, chunk));
        turn.fast = fast;
        fast.done.then((result) => this.onAgentDone(turn, result), (error) => this.onAgentError(turn, error));
        this.advance();
    }
    newTurn(kind, carried, calleeLine, go) {
        const turn = {
            kind,
            carried,
            calleeLine,
            heard: joinWords(carried, calleeLine),
            go,
            notes: [],
            ownerLines: [],
            after: [],
            unheardBefore: false,
            speech: this.mouth.speak((pcm) => this.onAudio(turn, pcm)),
            text: '',
            held: [],
            sounding: false,
            audioSent: false,
            done: false,
            stopped: false,
            markSent: false,
            startedAt: Date.now(),
        };
        turn.speech.done.then(() => this.onSpeechDone(turn), (error) => this.onSpeechError(turn, error));
        return turn;
    }
    /** The notes the next agent turn is given: the ones given back, then the ones added since the last turn. */
    takeNotes() {
        const notes = this.deps.manager.get(this.callId).notes;
        const fresh = notes.slice(this.notesSeen);
        this.notesSeen = notes.length;
        const taken = [...this.pendingNotes, ...fresh];
        this.pendingNotes = [];
        return taken;
    }
    onChunk(turn, chunk) {
        if (this.closed || turn.stopped || chunk === '')
            return;
        if (turn.firstSentAt === undefined)
            turn.firstSentAt = Date.now();
        turn.text += chunk;
        turn.speech.write(chunk);
    }
    onAgentDone(turn, result) {
        if (this.closed || turn.stopped || result === 'cancelled')
            return;
        turn.result = result;
        turn.speech.end();
    }
    onAgentError(turn, error) {
        if (this.closed || turn.stopped)
            return;
        this.fail(`agent: ${reason(error)}`);
    }
    onSpeechDone(turn) {
        if (turn.stopped)
            return;
        turn.done = true;
        this.markIfDone(turn);
    }
    onSpeechError(turn, error) {
        if (this.closed || turn.stopped)
            return;
        this.fail(`mouth: ${reason(error)}`);
    }
    onAudio(turn, pcm) {
        if (this.closed || turn.stopped)
            return;
        if (turn.sounding)
            this.sendAudio(turn, pcm);
        else
            turn.held.push(pcm);
    }
    sendAudio(turn, pcm) {
        this.line?.play(pcm);
        turn.audioSent = true;
    }
    /** The head of the queue goes on the line once it may sound and the stream is up. */
    advance() {
        const head = this.queue[0];
        if (head === undefined || head.sounding || !head.go || head.stopped || this.line === undefined)
            return;
        this.release(head);
    }
    release(turn) {
        turn.sounding = true;
        for (const pcm of turn.held.splice(0))
            this.sendAudio(turn, pcm);
        this.markIfDone(turn);
    }
    /** Sends the mark that Twilio returns once the utterance has played. Only for a sounding turn whose speech is finished. */
    markIfDone(turn) {
        const line = this.line;
        if (this.closed || line === undefined || !turn.sounding || !turn.done || turn.stopped || turn.markSent)
            return;
        turn.markSent = true;
        line.endUtterance(() => this.played(turn));
    }
    /** Twilio has played the turn: it is recorded, the next turn goes on the line, and a farewell ends the call. */
    played(turn) {
        if (this.closed || turn.stopped)
            return;
        if (turn.kind === 'greeting')
            this.greetingSpoken = true;
        if (turn.kind === 'answer')
            this.cutUnheard = false;
        try {
            this.record(turn, turn.text, false);
            this.drop(turn);
        }
        catch (error) {
            this.fail(reason(error));
            return;
        }
        const farewell = turn.kind === 'answer' && turn.result?.hangup === true;
        this.advance();
        if (farewell && this.queue.length === 0 && !this.calleeSpeaking)
            this.endCall();
        this.refresh();
    }
    /**
     * Takes a turn off the queue. The lines given with it, and the lines kept after it, go to the turn before it in the queue, or to
     * the record when no turn is before it, so the transcript keeps the order of the conversation.
     */
    drop(turn, lines = []) {
        const index = this.queue.indexOf(turn);
        if (index !== -1)
            this.queue.splice(index, 1);
        const kept = [...lines, ...turn.after];
        turn.after = [];
        if (kept.length === 0)
            return;
        const before = index > 0 ? this.queue[index - 1] : undefined;
        if (before !== undefined)
            before.after.push(...kept);
        else
            this.deps.manager.recordTurn(this.callId, kept);
    }
    /** Writes the lines of a turn. The greeting carries no timing: the time spent before the callee answers is not a turn. */
    record(turn, spoken, interrupted) {
        const lines = spokenLines(turn, spoken);
        if (lines.length === 0)
            return;
        const timing = turn.kind === 'answer' ? timingOf(turn, interrupted) : undefined;
        this.deps.manager.recordTurn(this.callId, lines, timing);
    }
    /**
     * Runs the silence counter while the line is idle: connected, open, no callee speech and no turn in the queue. A busy call
     * stops the counter, and the next idle stretch starts a new period.
     */
    refresh() {
        const busy = this.calleeSpeaking || this.queue.length > 0;
        if (!this.ready || this.closed || this.failure !== undefined || busy) {
            this.clearSilence();
            return;
        }
        if (this.silenceTimer === undefined) {
            this.silenceTimer = setTimeout(() => this.silencePeriod(), this.limits.silenceMs);
        }
    }
    silencePeriod() {
        this.silenceTimer = undefined;
        this.silentPeriods += 1;
        if (this.silentPeriods >= SILENT_PERIODS_LIMIT)
            this.endCall();
        this.refresh();
    }
    /** Ends the call at the provider. The manager closes this session in the write that sets the final state. */
    endCall() {
        void this.deps.manager.end(this.callId).catch(() => undefined);
    }
    clearSilence() {
        if (this.silenceTimer !== undefined)
            clearTimeout(this.silenceTimer);
        this.silenceTimer = undefined;
    }
    clearStart() {
        if (this.startTimer !== undefined)
            clearTimeout(this.startTimer);
        this.startTimer = undefined;
    }
    clearMax() {
        if (this.maxTimer !== undefined)
            clearTimeout(this.maxTimer);
        this.maxTimer = undefined;
    }
    clearTimers() {
        this.clearSilence();
        this.clearStart();
        this.clearMax();
        if (this.handoverTimer !== undefined)
            clearTimeout(this.handoverTimer);
        this.handoverTimer = undefined;
    }
}
/** Stops a turn: no more text, audio or mark goes out for it. */
function stopTurn(turn) {
    if (turn.stopped)
        return;
    turn.stopped = true;
    turn.fast?.cancel();
    turn.speech.cancel();
}
/** The lines of a turn: the callee words it answers, then what was spoken. */
function spokenLines(turn, spoken) {
    const lines = [];
    if (turn.heard !== null)
        lines.push({ who: 'callee', text: turn.heard });
    if (spoken !== '')
        lines.push({ who: turn.kind === 'owner' ? 'owner' : 'agent', text: spoken });
    return lines;
}
function timingOf(turn, interrupted) {
    const timing = { totalMs: turn.result?.totalMs ?? Date.now() - turn.startedAt };
    if (turn.result !== undefined)
        timing.firstTextMs = turn.result.firstTextMs;
    if (turn.firstSentAt !== undefined)
        timing.firstSentMs = turn.firstSentAt - turn.startedAt;
    if (interrupted)
        timing.interrupted = true;
    return timing;
}
/**
 * The part of the text the callee heard. Once the mouth has finished, the share of the audio heard is the share of the text.
 * While it still speaks, the share of the audio can count text not yet voiced, so the heard part is estimated from the time heard
 * and never exceeds the share. The result is cut to the last whole word.
 */
function heardWords(turn, report) {
    if (report.sentMs <= 0)
        return '';
    const share = Math.floor(turn.text.length * Math.min(1, report.heardMs / report.sentMs));
    if (turn.done)
        return wordsWithin(turn.text, share);
    const estimate = Math.floor((report.heardMs / 1000) * SPEECH_CHARS_PER_SECOND);
    return wordsWithin(turn.text, Math.min(share, estimate));
}
/** The first `count` characters of the text, cut back to the last whole word unless the text ends exactly at a word. */
function wordsWithin(text, count) {
    if (count >= text.length)
        return text.trim();
    const head = text.slice(0, count);
    if (/\s/.test(text.charAt(count)))
        return head.trim();
    const lastSpace = head.search(/\s\S*$/);
    return lastSpace === -1 ? '' : head.slice(0, lastSpace).trim();
}
/** Whether two callee lines are the same words: case and spacing do not count, nor punctuation except a mark right before a digit and the % and ‰ signs. `null` equals only `null` or an empty line. */
function sameLine(first, second) {
    if (first === null || second === null)
        return (first ?? '') === '' && (second ?? '') === '';
    const words = (text) => text.toLowerCase().replace(/(?![%‰])\p{P}(?!\p{N})/gu, '').replace(/\s+/g, ' ').trim();
    return words(first) === words(second);
}
/** Joins two pieces of callee words. An empty side leaves the other one as it is; both empty gives null. */
function joinWords(first, second) {
    const parts = [first, second].filter((part) => part !== null && part !== '');
    return parts.length === 0 ? null : parts.join(' ');
}
/** Admits the upgrade of a stream path with a known secret. A wrong secret is refused; a second connection is refused. */
export function createStreamCalls(deps) {
    const sessions = new Map();
    const limits = {
        silenceMs: deps.silenceMs ?? DEFAULT_SILENCE_MS,
        handoverMs: deps.handoverMs ?? DEFAULT_HANDOVER_MS,
        maxCallMs: deps.maxCallMs ?? DEFAULT_MAX_CALL_MS,
    };
    return {
        async open(record) {
            if (record.policy === 'none')
                throw new Error('a stream call needs an agent: its policy is none');
            const [agent, mouth] = await Promise.allSettled([
                deps.startAgent({ task: record.task, policy: record.policy, model: deps.model }),
                deps.openMouth(),
            ]);
            if (agent.status === 'rejected') {
                if (mouth.status === 'fulfilled')
                    mouth.value.close();
                throw agent.reason;
            }
            if (mouth.status === 'rejected') {
                agent.value.close();
                throw mouth.reason;
            }
            const session = new StreamSession(deps, limits, record.callId, agent.value, mouth.value, () => sessions.delete(record.streamSecret));
            sessions.set(record.streamSecret, session);
            session.greet();
            return session;
        },
        upgrade(pathname, request, socket, head) {
            const secret = pathname.startsWith(STREAM_PATH_PREFIX) ? pathname.slice(STREAM_PATH_PREFIX.length) : '';
            const session = sessions.get(secret);
            if (session === undefined)
                return refuse(socket, 404, 'Not Found');
            if (!session.admits())
                return refuse(socket, 409, 'Conflict');
            const connection = acceptWebSocket(request, socket, head);
            if (connection !== undefined)
                session.attach(connection);
        },
    };
}
function refuse(socket, status, text) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
}
function parseMessage(text) {
    try {
        const value = JSON.parse(text);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
    }
    catch {
        return undefined;
    }
}
function objectOf(value) {
    return typeof value === 'object' && value !== null ? value : {};
}
function stringOf(value) {
    return typeof value === 'string' ? value : '';
}
