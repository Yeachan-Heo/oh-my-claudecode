import { describe, it, expect } from 'vitest';
import { BUILTIN_AGENT_TYPES, isBuiltinAgentType, isKnownProvider } from '../providers.js';

describe('team provider list', () => {
  it('lists the nine built-in CLI providers in order', () => {
    expect([...BUILTIN_AGENT_TYPES]).toEqual([
      'claude',
      'codex',
      'gemini',
      'grok',
      'cursor',
      'antigravity',
      'opencode',
      'blackbox',
      'openhands',
    ]);
  });

  it('recognises built-in provider names', () => {
    for (const name of BUILTIN_AGENT_TYPES) {
      expect(isBuiltinAgentType(name)).toBe(true);
      expect(isKnownProvider(name)).toBe(true);
    }
  });

  it('rejects unknown, differently cased, and non-string values', () => {
    expect(isKnownProvider('mycli')).toBe(false);
    expect(isKnownProvider('Codex')).toBe(false);
    expect(isKnownProvider('')).toBe(false);
    expect(isKnownProvider(undefined)).toBe(false);
    expect(isKnownProvider(['codex'])).toBe(false);
  });
});
