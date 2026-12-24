/**
 * Regression tests: Amazon Bedrock Claude model IDs are never rewritten to a
 * bare Anthropic ID, which Bedrock would reject.
 */
import { describe, it, expect } from 'vitest';
import { getHighVariant } from '../switcher.js';
import { createThinkModeHook } from '../index.js';
import type { ThinkModeInput } from '../types.js';

describe('think-mode high variant for Bedrock-style Claude IDs', () => {
  it('does not rewrite a region-prefixed Bedrock Claude ID', () => {
    expect(getHighVariant('us.anthropic.claude-sonnet-4-6-v1:0')).toBeNull();
  });

  it('does not rewrite a provider-prefixed Bedrock Claude ID', () => {
    expect(getHighVariant('anthropic.claude-3-sonnet')).toBeNull();
  });

  it('still resolves plain and slash-prefixed Claude IDs', () => {
    expect(getHighVariant('claude-sonnet-4-6')).toBe('claude-sonnet-5-high');
    expect(getHighVariant('vertex_ai/claude-sonnet-4-6')).toBe('vertex_ai/claude-sonnet-5-high');
  });

  it('keeps the Bedrock model ID unchanged in an amazon-bedrock request', () => {
    const modelId = 'us.anthropic.claude-sonnet-4-6-v1:0';
    const input: ThinkModeInput = {
      parts: [{ type: 'text', text: 'think about this' }],
      message: { model: { providerId: 'amazon-bedrock', modelId } },
    };

    createThinkModeHook().processChatParams('session-bedrock', input);

    expect(input.message.model?.modelId).toBe(modelId);
  });
});
