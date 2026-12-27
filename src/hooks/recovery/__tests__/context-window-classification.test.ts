import { describe, expect, it } from 'vitest';
import { detectRecoverableError } from '../index.js';
import { parseTokenLimitError } from '../context-window.js';

describe('recovery error classification', () => {
  describe('non-empty content errors', () => {
    const message = 'messages.0: all messages must have non-empty content';

    it('reports a string error as empty content, not as a context window limit', () => {
      expect(detectRecoverableError(message)).toEqual({
        recoverable: true,
        type: 'empty_content',
      });
    });

    it('reports an Error object with the same message as empty content', () => {
      expect(detectRecoverableError(new Error(message))).toEqual({
        recoverable: true,
        type: 'empty_content',
      });
    });
  });

  describe('token counts in error messages', () => {
    it('takes the count written before "tokens" when a status code leads the message', () => {
      expect(
        parseTokenLimitError(
          'Error 400: context_length_exceeded: 215000 tokens over limit 200000'
        )
      ).toMatchObject({ currentTokens: 215000, maxTokens: 200000 });
    });

    it('takes the count written before "tokens" when "token limit" comes first', () => {
      expect(
        parseTokenLimitError(
          'HTTP 400: token limit exceeded (215000 tokens, limit 200000)'
        )
      ).toMatchObject({ currentTokens: 215000, maxTokens: 200000 });
    });

    it('ignores a message index such as messages.5', () => {
      expect(
        parseTokenLimitError(
          'messages.5: context_length_exceeded: 215000 tokens over limit 200000'
        )
      ).toMatchObject({ currentTokens: 215000, maxTokens: 200000 });
    });

    it('takes the count when one or two words sit between it and "tokens"', () => {
      expect(
        parseTokenLimitError(
          'HTTP 400: token limit exceeded: 215000 input tokens exceed the limit of 200000'
        )
      ).toMatchObject({ currentTokens: 215000, maxTokens: 200000 });
    });
  });
});
