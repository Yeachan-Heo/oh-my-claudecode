import { describe, expect, it } from 'vitest';
import { HOOK_TEXT_MAX_BYTES, lintPromptText, type PromptLintResult } from '../prompt-lint.js';

function resultFor(results: PromptLintResult[], rule: PromptLintResult['rule']): PromptLintResult {
  const found = results.find((result) => result.rule === rule);
  if (!found) throw new Error(`no ${rule} result`);
  return found;
}

describe('lintPromptText', () => {
  it('passes a plain sentence with acronyms in capitals', () => {
    const results = lintPromptText('Returns JSON from the LSP server.');
    expect(results.map((result) => result.rule)).toEqual(['caps', 'doubt', 'xml-directive']);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it('flags directive words in capitals and the phrase DO NOT, naming what it matched', () => {
    const caps = resultFor(lintPromptText('IMPORTANT NEVER use this.'), 'caps');
    expect(caps.ok).toBe(false);
    expect(caps.detail).toBe('IMPORTANT, NEVER');
    expect(resultFor(lintPromptText('DO NOT call it twice'), 'caps').ok).toBe(false);
  });

  it('does not flag directive words in lower case', () => {
    expect(resultFor(lintPromptText('You must never skip it.'), 'caps').ok).toBe(true);
  });

  it('flags doubt words and phrases in any case, as whole words only', () => {
    for (const text of ['Maybe later', 'It might fail', 'Perhaps not', 'Try to reuse it', 'Use it if possible', 'If in doubt, ask']) {
      expect(resultFor(lintPromptText(text), 'doubt').ok, text).toBe(false);
    }
    expect(resultFor(lintPromptText('Mayday and mighty tools'), 'doubt').ok).toBe(true);
  });

  it('flags a directive tag such as <important>', () => {
    const xml = resultFor(lintPromptText('<important>Use the tool first</important>'), 'xml-directive');
    expect(xml.ok).toBe(false);
    expect(xml.detail).toContain('<important>');
  });

  it('applies the length rule only to hook texts, counted in UTF-8 bytes', () => {
    expect(HOOK_TEXT_MAX_BYTES).toBe(450);
    const exact = lintPromptText('a'.repeat(HOOK_TEXT_MAX_BYTES), { hook: true });
    expect(resultFor(exact, 'length').ok).toBe(true);

    const over = lintPromptText('a'.repeat(HOOK_TEXT_MAX_BYTES + 1), { hook: true });
    expect(resultFor(over, 'length').ok).toBe(false);

    // 'ż' is two bytes: 226 of them are 452 bytes, over the limit although they are 226 characters.
    expect(resultFor(lintPromptText('ż'.repeat(226), { hook: true }), 'length').ok).toBe(false);

    expect(lintPromptText('a'.repeat(HOOK_TEXT_MAX_BYTES + 1)).map((result) => result.rule)).not.toContain('length');
  });
});
