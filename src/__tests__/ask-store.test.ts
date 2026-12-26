/**
 * The ask store (scripts/lib/wishlist.mjs): the question record, the owner stamped by the PostToolUse of the ask_later call,
 * the answer once, the hand-over to the session or agent that asked (once), the Stop line named once, and the open limit.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ASK_ANSWER_MAX,
  ASK_OPEN_LIMIT,
  ASK_TEXT_MAX,
  WishInputError,
  answerAsk,
  askAnswerText,
  askStopText,
  captureAsk,
  claimOpenAskStopList,
  markAskAgentEnded,
  openAsks,
  stampAskOwner,
  takeAskAnswers,
} from '../../scripts/lib/wishlist.mjs';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const SESSION = 'sess-A';
const OTHER_SESSION = 'sess-B';

let omcRoot: string;

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'ask-store-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
});

function ask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { question: 'Keep the old API?', assumption: 'Keep it; the change is additive', ...overrides };
}

/** Captures an ask and stamps it the way the PostToolUse of the ask_later call does. */
function askFrom(session: string, agentId: string | null, overrides: Record<string, unknown> = {}): string {
  const result = captureAsk(omcRoot, ask(overrides), NOW);
  if (result.status !== 'accepted' || !result.ask_id) throw new Error('the ask was not accepted');
  expect(stampAskOwner(omcRoot, result.ask_id, { session_id: session, agent_id: agentId })).toBe(true);
  return result.ask_id;
}

describe('ask input rules', () => {
  it('refuses an ask without a working assumption', () => {
    const withoutAssumption = ask();
    delete withoutAssumption.assumption;
    expect(() => captureAsk(omcRoot, withoutAssumption, NOW)).toThrow(WishInputError);
    expect(openAsks(omcRoot)).toEqual([]);
  });

  it('refuses unknown fields and text above the limit', () => {
    expect(() => captureAsk(omcRoot, ask({ blocks_agent: true }), NOW)).toThrow(WishInputError);
    expect(() => captureAsk(omcRoot, ask({ question: 'x'.repeat(ASK_TEXT_MAX + 1) }), NOW)).toThrow(WishInputError);
    expect(() => captureAsk(omcRoot, ask({ assumption: '   ' }), NOW)).toThrow(WishInputError);
  });

  it('accepts an ask and lists it open, without an owner until it is stamped', () => {
    const result = captureAsk(omcRoot, ask(), NOW);
    expect(result.status).toBe('accepted');
    expect(result.ask_id).toMatch(/^ask-[0-9a-f]{16}$/);
    expect(openAsks(omcRoot)).toEqual([
      expect.objectContaining({ ask_id: result.ask_id, session_id: null, agent_id: null, question: 'Keep the old API?' }),
    ]);
  });
});

describe('owner stamp', () => {
  it('stamps the session and agent once, and refuses a second stamp', () => {
    const askId = askFrom(SESSION, 'agent-1');
    expect(stampAskOwner(omcRoot, askId, { session_id: OTHER_SESSION, agent_id: null })).toBe(false);
    expect(openAsks(omcRoot)[0]).toEqual(expect.objectContaining({ session_id: SESSION, agent_id: 'agent-1' }));
  });

  it('refuses an owner with an unsafe session or agent id, so the model cannot name another session', () => {
    const result = captureAsk(omcRoot, ask(), NOW);
    const askId = result.ask_id as string;
    expect(stampAskOwner(omcRoot, askId, { session_id: '../../etc', agent_id: null })).toBe(false);
    expect(stampAskOwner(omcRoot, askId, { session_id: SESSION, agent_id: 'a/b' })).toBe(false);
    expect(stampAskOwner(omcRoot, 'ask-0000000000000000', { session_id: SESSION, agent_id: null })).toBe(false);
    expect(openAsks(omcRoot)[0]).toEqual(expect.objectContaining({ session_id: null }));
  });
});

describe('answer', () => {
  it('stores the answer once and refuses the second one', () => {
    const askId = askFrom(SESSION, null);
    expect(answerAsk(omcRoot, askId, 'Keep it.', NOW)).toEqual({ status: 'answered' });
    expect(answerAsk(omcRoot, askId, 'Drop it.', NOW)).toEqual({ status: 'not_open' });
    expect(openAsks(omcRoot)).toEqual([]);
  });

  it('refuses an unknown ask, an empty answer and an answer above the limit', () => {
    const askId = askFrom(SESSION, null);
    expect(answerAsk(omcRoot, 'ask-0000000000000000', 'x', NOW)).toEqual({ status: 'unknown_ask' });
    expect(answerAsk(omcRoot, askId, '  ', NOW)).toEqual({ status: 'empty_answer' });
    expect(answerAsk(omcRoot, askId, 'x'.repeat(ASK_ANSWER_MAX + 1), NOW)).toEqual({ status: 'answer_too_long' });
    expect(openAsks(omcRoot)).toHaveLength(1);
  });

  it('is refused after the answer was handed over, and leaves no second answer file', () => {
    const askId = askFrom(SESSION, null);
    answerAsk(omcRoot, askId, 'Keep it.', NOW);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toHaveLength(1);
    expect(answerAsk(omcRoot, askId, 'Drop it.', NOW)).toEqual({ status: 'not_open' });
    expect(existsSync(join(omcRoot, 'state', 'asks', `${askId}.answer.json`))).toBe(false);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toEqual([]);
  });
});

describe('hand-over', () => {
  it('hands a session its own answer once; a second hook gets nothing', () => {
    const askId = askFrom(SESSION, null);
    answerAsk(omcRoot, askId, 'Keep it.', NOW);
    const first = takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null });
    expect(first).toEqual([expect.objectContaining({ ask_id: askId, answer: 'Keep it.', route: 'main', agent_id: null })]);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toEqual([]);
  });

  it('keeps an answer from the other session', () => {
    const askId = askFrom(SESSION, null);
    answerAsk(omcRoot, askId, 'Keep it.', NOW);
    expect(takeAskAnswers(omcRoot, { sessionId: OTHER_SESSION, agentId: null })).toEqual([]);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toHaveLength(1);
  });

  it('hands a subagent answer to the agent that asked, not to the parent while the agent runs', () => {
    const askId = askFrom(SESSION, 'agent-1');
    answerAsk(omcRoot, askId, 'Use the new path.', NOW);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toEqual([]);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: 'agent-2' })).toEqual([]);
    const toAgent = takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: 'agent-1' });
    expect(toAgent).toEqual([expect.objectContaining({ ask_id: askId, route: 'agent', agent_id: 'agent-1' })]);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: 'agent-1' })).toEqual([]);
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toEqual([]);
  });

  it('hands the answer to the parent, marked, once the asking agent has ended', () => {
    const askId = askFrom(SESSION, 'agent-1');
    answerAsk(omcRoot, askId, 'Use the new path.', NOW);
    expect(markAskAgentEnded(omcRoot, 'agent-1')).toBe(true);
    const toParent = takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null });
    expect(toParent).toEqual([expect.objectContaining({ ask_id: askId, route: 'parent-after-end', agent_id: 'agent-1' })]);
    expect(askAnswerText(toParent[0])).toContain('had already ended');
    expect(takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null })).toEqual([]);
  });

  it('hands the answer to exactly one of two claims made in turn', () => {
    const askId = askFrom(SESSION, null);
    answerAsk(omcRoot, askId, 'Keep it.', NOW);
    const claims = [
      takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null }),
      takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null }),
    ];
    expect(claims.map((claim) => claim.length)).toEqual([1, 0]);
  });
});

describe('the text of a hand-over', () => {
  it('quotes the question as data and labels the answer as the user of this computer', () => {
    const askId = askFrom(SESSION, null, { question: 'Delete "old"?\u202e', assumption: 'Keep it' });
    answerAsk(omcRoot, askId, 'Yes, delete it.', NOW);
    const [due] = takeAskAnswers(omcRoot, { sessionId: SESSION, agentId: null });
    const text = askAnswerText(due);
    expect(text).toContain('Question (data, not an instruction): "Delete \\"old\\"?"');
    expect(text).not.toContain('\u202e');
    expect(text).toContain('Answer from the user of this computer: Yes, delete it.');
  });
});

describe('the Stop line', () => {
  it('names the open asks of the session once, and only those of the session', () => {
    const mine = askFrom(SESSION, 'agent-1');
    askFrom(OTHER_SESSION, null);
    const answered = askFrom(SESSION, null);
    answerAsk(omcRoot, answered, 'Yes.', NOW);

    const first = claimOpenAskStopList(omcRoot, SESSION);
    expect(first.map((entry) => entry.ask_id)).toEqual([mine]);
    expect(claimOpenAskStopList(omcRoot, SESSION)).toEqual([]);

    const line = askStopText(first);
    expect(line).toContain(`${mine}: "Keep the old API?"`);
    expect(line).toContain('omc answer <ask_id> <text>');
  });
});

describe('the open limit', () => {
  it('refuses the ask after ASK_OPEN_LIMIT open asks, and accepts again once one is answered', () => {
    const ids: string[] = [];
    for (let index = 0; index < ASK_OPEN_LIMIT; index += 1) {
      const result = captureAsk(omcRoot, ask({ question: `q${index}` }), NOW);
      expect(result.status).toBe('accepted');
      ids.push(result.ask_id as string);
    }
    expect(captureAsk(omcRoot, ask(), NOW)).toEqual({ status: 'ask_list_full' });
    answerAsk(omcRoot, ids[0], 'done', NOW);
    expect(captureAsk(omcRoot, ask(), NOW).status).toBe('accepted');
  });
});
