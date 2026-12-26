/**
 * Trigger patterns of the memory capture: a user line that matches one of them becomes a candidate.
 * The English directive patterns come first; the word triggers (Polish, and their English equivalents) and memory.captureTriggers follow.
 */

import { DIRECTIVE_PATTERNS } from '../project-memory/directive-detector.js';

/** Words that mark a line the user wants kept: the Polish ones and their English equivalents. */
const WORD_TRIGGERS = ['zapamiętaj', 'pamiętaj', 'zawsze', 'nigdy', 'od teraz', 'preferuję', 'nie używaj', 'remember', 'always', 'never', 'from now on', 'I prefer', "don't use"];

/** At most this many phrases are read from memory.captureTriggers; each is at most this many characters. */
const MAX_CONFIG_TRIGGERS = 20;
const MAX_CONFIG_TRIGGER_CHARS = 100;

/** A phrase as a pattern: case-insensitive, and no letter may stand right before or after it. */
function phrasePattern(phrase: string): RegExp {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, 'iu');
}

/** The configured phrases that are usable: non-empty strings of at most MAX_CONFIG_TRIGGER_CHARS characters, at most MAX_CONFIG_TRIGGERS of them. */
function configuredPhrases(configured: unknown): string[] {
  if (!Array.isArray(configured)) return [];
  return configured
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim())
    .filter(value => value !== '' && value.length <= MAX_CONFIG_TRIGGER_CHARS)
    .slice(0, MAX_CONFIG_TRIGGERS);
}

/** The patterns that make a user line a candidate. `configured` is the memory.captureTriggers value of .omc-config.json, if any. */
export function captureTriggerPatterns(configured: unknown): RegExp[] {
  return [
    ...DIRECTIVE_PATTERNS,
    ...WORD_TRIGGERS.map(phrasePattern),
    ...configuredPhrases(configured).map(phrasePattern),
  ];
}
