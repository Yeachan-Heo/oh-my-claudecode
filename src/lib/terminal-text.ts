/**
 * Text made safe to print in a terminal or to hand to a model: C0 and C1 controls, bidirectional marks, the zero-width space,
 * the line and paragraph separators and the Unicode tag block show as escapes instead of acting on the screen. The zero-width
 * joiner stays as it is, so emoji sequences are printed whole. The tag sequences of the England, Scotland and Wales flags stay
 * too: they are the only emoji built from tag characters, and a tag that follows none of them is escaped.
 * Every command that prints text from GitHub or from a session uses it.
 */

// The black flag, the tags that spell gbeng, gbsct or gbwls, and the cancel tag. Matched first, so a flag is kept whole.
const TERMINAL_TEXT_PATTERN =
  /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\x00-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu;

export function terminalText(value: string): string {
  return value.replace(TERMINAL_TEXT_PATTERN, (character, flag: string | undefined) => {
    if (flag !== undefined) return flag;
    const code = character.codePointAt(0)!;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, '0')}`;
    if (code <= 0xffff) return `\\u${code.toString(16).padStart(4, '0')}`;
    return `\\u{${code.toString(16)}}`;
  });
}
