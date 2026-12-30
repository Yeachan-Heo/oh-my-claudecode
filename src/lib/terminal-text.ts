/**
 * Text made safe to print in a terminal or to hand to a model: C0 and C1 controls and bidirectional marks show as
 * escapes instead of acting on the screen. Every command that prints text from GitHub or from a session uses it.
 */
export function terminalText(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (character) => {
    const code = character.charCodeAt(0);
    return code <= 0xff
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}
