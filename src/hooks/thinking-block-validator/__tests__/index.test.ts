import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createThinkingBlockValidatorHook,
  findPreviousThinkingContent,
  startsWithThinkingBlock,
  isExtendedThinkingModel,
  validateMessage,
} from '../index.js';
import type { MessagePart, MessageWithParts } from '../types.js';

const MODEL_ID = 'claude-sonnet-4-6';
const SYNTHETIC_THINKING_CONTENT = '[Synthetic thinking block inserted to preserve message structure]';

describe('thinking-block-validator issue #1386 regression', () => {
  it('does not reuse unrelated prior assistant thinking in validateMessage', () => {
    const staleThinking = 'Stale prior reasoning about a different task';
    const messages: MessageWithParts[] = [
      {
        info: { id: 'assistant-1', role: 'assistant' },
        parts: [{ type: 'thinking', thinking: staleThinking }],
      },
      {
        info: { id: 'assistant-2', role: 'assistant', sessionID: 'session-1' },
        parts: [{ type: 'text', text: 'Fresh answer content' }],
      },
    ];

    const result = validateMessage(messages[1], messages, 1, MODEL_ID);

    expect(result.fixed).toBe(true);
    expect(messages[1].parts[0]).toMatchObject({
      type: 'thinking',
      synthetic: true,
      thinking: SYNTHETIC_THINKING_CONTENT,
    });
    expect((messages[1].parts[0] as { thinking?: string }).thinking).not.toContain(staleThinking);
  });

  it('does not copy earlier assistant thinking when the transform hook fixes later messages', async () => {
    const staleThinking = 'Sensitive stale chain-of-thought from an older turn';
    const hook = createThinkingBlockValidatorHook();
    const output: { messages: MessageWithParts[] } = {
      messages: [
        {
          info: { id: 'assistant-1', role: 'assistant' as const },
          parts: [{ type: 'thinking', thinking: staleThinking }],
        },
        {
          info: { id: 'assistant-2', role: 'assistant' as const, sessionID: 'session-1' },
          parts: [{ type: 'tool_use', id: 'tool-1' }],
        },
        {
          info: { id: 'user-1', role: 'user' as const, modelID: MODEL_ID },
          parts: [{ type: 'text', text: 'Latest user request' }],
        },
      ],
    };

    await hook['experimental.chat.messages.transform']?.({}, output);

    const insertedPart = output.messages[1].parts[0];
    expect(insertedPart).toMatchObject({
      type: 'thinking',
      synthetic: true,
      thinking: SYNTHETIC_THINKING_CONTENT,
    });
    expect((insertedPart as { thinking?: string }).thinking).not.toContain(staleThinking);
  });
});

describe('thinking-block-validator redacted_thinking leading block', () => {
  it('treats a leading redacted_thinking part as a thinking block', () => {
    expect(
      startsWithThinkingBlock([{ type: 'redacted_thinking' }, { type: 'text', text: 'answer' }]),
    ).toBe(true);
  });

  it('does not prepend a synthetic block before a leading redacted_thinking part', () => {
    const messages: MessageWithParts[] = [
      {
        info: { id: 'assistant-1', role: 'assistant' },
        parts: [{ type: 'redacted_thinking' }, { type: 'tool_use', id: 'tool-1' }],
      },
    ];

    const result = validateMessage(messages[0], messages, 0, 'claude-opus-4-8');

    expect(result.fixed).toBe(false);
    expect(messages[0].parts.map((part) => part.type)).toEqual(['redacted_thinking', 'tool_use']);
  });

  it('skips a redacted_thinking part when it looks for the previous thinking text', () => {
    const messages: MessageWithParts[] = [
      {
        info: { id: 'assistant-1', role: 'assistant' },
        parts: [{ type: 'thinking', thinking: 'plain reasoning' }],
      },
      {
        info: { id: 'assistant-2', role: 'assistant' },
        parts: [{ type: 'redacted_thinking', data: 'ENCRYPTED-PAYLOAD' } as MessagePart],
      },
      {
        info: { id: 'user-1', role: 'user' },
        parts: [{ type: 'text', text: 'next question' }],
      },
    ];

    expect(findPreviousThinkingContent(messages, 2)).toBe('plain reasoning');
  });
});

describe('thinking-block-validator current Claude model families', () => {
  const SWITCH = 'OMC_THINKING_VALIDATOR_CURRENT_FAMILIES';

  beforeEach(() => {
    delete process.env[SWITCH];
  });

  afterEach(() => {
    delete process.env[SWITCH];
  });

  it('keeps the current families off by default and the 4.x Claude families on', () => {
    expect(isExtendedThinkingModel('claude-sonnet-5')).toBe(false);
    expect(isExtendedThinkingModel('claude-haiku-4-5')).toBe(false);
    expect(isExtendedThinkingModel('claude-fable-5')).toBe(false);
    expect(isExtendedThinkingModel('claude-sonnet-4-6')).toBe(true);
  });

  it.each(['claude-sonnet-5', 'claude-haiku-4-5', 'claude-fable-5'])(
    'treats %s as an extended-thinking model when the switch is set to 1',
    (modelID) => {
      process.env[SWITCH] = '1';
      expect(isExtendedThinkingModel(modelID)).toBe(true);
    },
  );

  it('keeps non-Claude models outside the extended-thinking check', () => {
    process.env[SWITCH] = '1';
    expect(isExtendedThinkingModel('gpt-4o')).toBe(false);
  });

  it('leaves a text-only assistant message on claude-sonnet-5 unchanged by default', () => {
    const messages: MessageWithParts[] = [
      {
        info: { id: 'assistant-1', role: 'assistant' },
        parts: [{ type: 'text', text: 'Answer without thinking' }],
      },
    ];

    const result = validateMessage(messages[0], messages, 0, 'claude-sonnet-5');

    expect(result.fixed).toBe(false);
    expect(messages[0].parts[0]).toMatchObject({ type: 'text' });
  });

  it('prepends a synthetic thinking block to a text-only assistant message on claude-sonnet-5 when the switch is set to 1', () => {
    process.env[SWITCH] = '1';
    const messages: MessageWithParts[] = [
      {
        info: { id: 'assistant-1', role: 'assistant' },
        parts: [{ type: 'text', text: 'Answer without thinking' }],
      },
    ];

    const result = validateMessage(messages[0], messages, 0, 'claude-sonnet-5');

    expect(result.fixed).toBe(true);
    expect(messages[0].parts[0]).toMatchObject({ type: 'thinking', synthetic: true });
  });
});
