import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EVAL_LANGUAGES, type EvalLanguage, loadDataset } from './run.js';

const PROMPTS_PER_LANGUAGE = 13;

interface OrdinaryPrompt {
  id: string;
  language: EvalLanguage;
  text: string;
}

const prompts = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ordinary-prompts.json'), 'utf-8'),
) as OrdinaryPrompt[];

/** Scripts that a prompt of each language must use: Arabic for ar, kana for ja, Han characters for zh and ja. */
const SCRIPT_CHECKS: Record<EvalLanguage, { required: RegExp[]; forbidden: RegExp[] }> = {
  en: { required: [], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  pl: { required: [], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  de: { required: [], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  es: { required: [], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  tr: { required: [], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  ar: { required: [/\p{Script=Arabic}/u], forbidden: [/\p{Script=Han}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
  ja: { required: [/\p{Script=Katakana}|\p{Script=Hiragana}/u], forbidden: [/\p{Script=Arabic}/u] },
  zh: { required: [/\p{Script=Han}/u], forbidden: [/\p{Script=Arabic}/u, /\p{Script=Katakana}|\p{Script=Hiragana}/u] },
};

describe('ordinary prompts', () => {
  it('has 13 prompts in each of the eight languages', () => {
    expect(prompts).toHaveLength(PROMPTS_PER_LANGUAGE * EVAL_LANGUAGES.length);
    for (const language of EVAL_LANGUAGES) {
      expect(prompts.filter(prompt => prompt.language === language), language).toHaveLength(PROMPTS_PER_LANGUAGE);
    }
  });

  it('numbers the prompts of each language in order', () => {
    expect(new Set(prompts.map(prompt => prompt.id)).size).toBe(prompts.length);
    for (const language of EVAL_LANGUAGES) {
      const ofLanguage = prompts.filter(prompt => prompt.language === language);
      ofLanguage.forEach((prompt, index) => {
        expect(prompt.id).toBe(`${language}-o${String(index + 1).padStart(2, '0')}`);
      });
    }
  });

  it('has non-empty, distinct texts', () => {
    const texts = new Set<string>();
    for (const prompt of prompts) {
      expect(prompt.text.trim(), prompt.id).not.toBe('');
      expect(texts.has(prompt.text), `${prompt.id} repeats a text`).toBe(false);
      texts.add(prompt.text);
    }
  });

  it('has no text that is a question or an entry title of the fixtures', () => {
    const fixtureTexts = new Set<string>();
    for (const language of EVAL_LANGUAGES) {
      const dataset = loadDataset(language);
      for (const query of dataset.queries) fixtureTexts.add(query.text);
      for (const entry of dataset.entries) fixtureTexts.add(entry.title);
    }
    for (const prompt of prompts) {
      expect(fixtureTexts.has(prompt.text), `${prompt.id} is a fixture text`).toBe(false);
    }
  });

  it.each(EVAL_LANGUAGES)('%s: is written in the script of its language', (language: EvalLanguage) => {
    const { required, forbidden } = SCRIPT_CHECKS[language];
    for (const prompt of prompts.filter(item => item.language === language)) {
      for (const pattern of required) expect(pattern.test(prompt.text), prompt.id).toBe(true);
      for (const pattern of forbidden) expect(pattern.test(prompt.text), prompt.id).toBe(false);
    }
  });
});
