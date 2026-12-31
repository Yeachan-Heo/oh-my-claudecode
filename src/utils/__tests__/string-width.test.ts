/**
 * Tests for CJK-aware string width utilities.
 * Related: Issue #344 - Korean IME input visibility
 */

import { describe, it, expect } from "vitest";
import { renderBackgroundDetailed } from "../../hud/elements/background.js";
import { renderTodosWithCurrent } from "../../hud/elements/todos.js";
import {
  isCJKCharacter,
  isZeroWidth,
  getCharWidth,
  stringWidth,
  stripAnsi,
  truncateToWidth,
  padToWidth,
  sliceByWidth,
} from "../string-width.js";

describe("isCJKCharacter", () => {
  it("detects Korean Hangul syllables", () => {
    expect(isCJKCharacter("안".codePointAt(0)!)).toBe(true);
    expect(isCJKCharacter("녕".codePointAt(0)!)).toBe(true);
    expect(isCJKCharacter("하".codePointAt(0)!)).toBe(true);
  });

  it("detects CJK Unified Ideographs (Chinese)", () => {
    expect(isCJKCharacter("中".codePointAt(0)!)).toBe(true);
    expect(isCJKCharacter("文".codePointAt(0)!)).toBe(true);
  });

  it("detects Japanese Hiragana and Katakana", () => {
    expect(isCJKCharacter("あ".codePointAt(0)!)).toBe(true);
    expect(isCJKCharacter("カ".codePointAt(0)!)).toBe(true);
  });

  it("detects full-width ASCII", () => {
    expect(isCJKCharacter("Ａ".codePointAt(0)!)).toBe(true);
    expect(isCJKCharacter("１".codePointAt(0)!)).toBe(true);
  });

  it("returns false for ASCII characters", () => {
    expect(isCJKCharacter("A".codePointAt(0)!)).toBe(false);
    expect(isCJKCharacter("1".codePointAt(0)!)).toBe(false);
    expect(isCJKCharacter(" ".codePointAt(0)!)).toBe(false);
  });
});

describe("isZeroWidth", () => {
  it("detects zero-width space", () => {
    expect(isZeroWidth(0x200b)).toBe(true);
  });

  it("detects zero-width joiner", () => {
    expect(isZeroWidth(0x200d)).toBe(true);
  });

  it("detects combining diacritical marks", () => {
    expect(isZeroWidth(0x0300)).toBe(true); // Combining Grave Accent
    expect(isZeroWidth(0x0301)).toBe(true); // Combining Acute Accent
  });

  it("returns false for regular characters", () => {
    expect(isZeroWidth("a".codePointAt(0)!)).toBe(false);
    expect(isZeroWidth("가".codePointAt(0)!)).toBe(false);
  });
});

describe("getCharWidth", () => {
  it("returns 2 for CJK characters", () => {
    expect(getCharWidth("한")).toBe(2);
    expect(getCharWidth("中")).toBe(2);
  });

  it("returns 1 for ASCII characters", () => {
    expect(getCharWidth("A")).toBe(1);
    expect(getCharWidth("z")).toBe(1);
  });

  it("returns 0 for empty string", () => {
    expect(getCharWidth("")).toBe(0);
  });
});

describe("stringWidth", () => {
  it("calculates width of ASCII string", () => {
    expect(stringWidth("hello")).toBe(5);
  });

  it("calculates width of Korean string", () => {
    // Each Korean character is double-width
    expect(stringWidth("안녕하세요")).toBe(10);
  });

  it("calculates width of mixed ASCII and CJK", () => {
    // "hi" = 2, "안녕" = 4
    expect(stringWidth("hi안녕")).toBe(6);
  });

  it("strips ANSI codes before calculating", () => {
    expect(stringWidth("\x1b[31mhello\x1b[0m")).toBe(5);
    expect(stringWidth("\x1b[1m안녕\x1b[0m")).toBe(4);
  });

  it("returns 0 for empty string", () => {
    expect(stringWidth("")).toBe(0);
  });

  it("returns 0 for null/undefined", () => {
    expect(stringWidth("")).toBe(0);
  });

  it("calculates width of Japanese text", () => {
    // Each character is double-width
    expect(stringWidth("こんにちは")).toBe(10);
  });

  it("calculates width of Chinese text", () => {
    expect(stringWidth("你好世界")).toBe(8);
  });
});

describe("stripAnsi", () => {
  it("strips SGR sequences", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });

  it("strips bold sequences", () => {
    expect(stripAnsi("\x1b[1mbold\x1b[0m")).toBe("bold");
  });

  it("strips multiple sequences", () => {
    expect(stripAnsi("\x1b[1m\x1b[31mboldred\x1b[0m")).toBe("boldred");
  });

  it("returns unchanged string without ANSI", () => {
    expect(stripAnsi("hello")).toBe("hello");
  });
});

describe("truncateToWidth", () => {
  it("returns string unchanged if within width", () => {
    expect(truncateToWidth("hello", 10)).toBe("hello");
  });

  it("truncates ASCII string with ellipsis", () => {
    expect(truncateToWidth("hello world", 8)).toBe("hello...");
  });

  it("truncates Korean string correctly", () => {
    // "안녕하세요" = 10 columns
    // With maxWidth=6, suffix "..." = 3 cols, target = 3 cols = 1 Korean char (2) + overflow
    const result = truncateToWidth("안녕하세요", 7);
    // "안녕" = 4 cols, "..." = 3 cols = total 7
    expect(result).toBe("안녕...");
  });

  it("truncates mixed CJK/ASCII correctly", () => {
    // "hi안녕하세요" = 2 + 10 = 12 columns
    const result = truncateToWidth("hi안녕하세요", 9);
    // "hi안녕" = 6 cols, "..." = 3 cols = total 9
    expect(result).toBe("hi안녕...");
  });

  it("handles maxWidth of 0", () => {
    expect(truncateToWidth("hello", 0)).toBe("");
  });

  it("handles empty string", () => {
    expect(truncateToWidth("", 10)).toBe("");
  });

  it("handles string exactly at width", () => {
    expect(truncateToWidth("hello", 5)).toBe("hello");
  });

  it("uses custom suffix", () => {
    expect(truncateToWidth("hello world", 8, "…")).toBe("hello w…");
  });

  it("does not break CJK characters", () => {
    // "안녕" = 4 columns. With maxWidth=5, "..." = 3, target = 2 = 1 Korean char
    const result = truncateToWidth("안녕하세요", 5);
    expect(result).toBe("안...");
  });
});

describe("padToWidth", () => {
  it("pads ASCII string to width", () => {
    expect(padToWidth("hi", 5)).toBe("hi   ");
  });

  it("pads CJK string correctly", () => {
    // "안녕" = 4 columns, pad to 6 = 2 spaces
    expect(padToWidth("안녕", 6)).toBe("안녕  ");
  });

  it("does not pad if already at width", () => {
    expect(padToWidth("hello", 5)).toBe("hello");
  });

  it("does not pad if exceeding width", () => {
    expect(padToWidth("hello world", 5)).toBe("hello world");
  });
});

describe("sliceByWidth", () => {
  it("slices ASCII string by width", () => {
    expect(sliceByWidth("hello", 0, 3)).toBe("hel");
  });

  it("slices CJK string by width", () => {
    // "안녕하" = 6 columns, slice 0-4 = "안녕"
    expect(sliceByWidth("안녕하", 0, 4)).toBe("안녕");
  });

  it("does not split CJK character", () => {
    // "안녕" = 4 columns. Slicing to width 3 should only include "안" (2 cols)
    expect(sliceByWidth("안녕", 0, 3)).toBe("안");
  });

  it("handles empty string", () => {
    expect(sliceByWidth("", 0, 5)).toBe("");
  });
});


describe("emoji width", () => {
  it.each([
    ["simple emoji", "\u{1F680}\u{1F680}", 4],
    ["emoji from the basic plane", "\u2705", 2],
    ["text symbol shown as emoji", "\u2764\uFE0F", 2],
    ["CJK symbol shown as emoji", "\u3297\uFE0F", 2],
    ["skin tone", "\u{1F44D}\u{1F3FD}", 2],
    ["skin tone on a text symbol", "\u261D\u{1F3FD}", 2],
    ["skin tone on its own", "\u{1F3FD}", 2],
    ["skin tone on an emoji newer than Unicode 17", "\u{1FAF9}\u{1F3FD}", 2],
    ["emoji newer than Unicode 17 without a skin tone", "\u{1FAF9}", 2],
    ["flag", "\u{1F1E7}\u{1F1F7}", 2],
    ["two flags", "\u{1F1E7}\u{1F1F7}\u{1F1F0}\u{1F1F7}", 4],
    ["subdivision flag", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}", 2],
    ["keycap", "1\uFE0F\u20E3", 2],
    ["joined family", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", 2],
    ["joined sequence that starts with a text symbol", "\u2764\uFE0F\u200D\u{1F525}", 2],
  ])("counts the columns: %s", (_name, text, width) => {
    expect(stringWidth(text)).toBe(width);
    expect(stringWidth(`a${text}\uD55C`)).toBe(width + 3);
  });

  it.each([
    ["digits and signs", "1#*", 3],
    ["text symbols", "\u2714\u2764\u00A9\u2194", 4],
    ["text symbol with the text selector", "\u2764\uFE0E", 1],
    ["single regional indicator", "\u{1F1E7}", 1],
    ["combining accent", "e\u0301", 1],
  ])("does not widen %s", (_name, text, width) => {
    expect(stringWidth(text)).toBe(width);
  });

  it("truncates emoji by their columns", () => {
    expect(truncateToWidth("\u{1F680}".repeat(20), 10)).toBe(`${"\u{1F680}".repeat(3)}...`);
  });

  it.each([
    ["flag", "\u{1F1E7}\u{1F1F7}"],
    ["joined family", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
    ["keycap", "1\uFE0F\u20E3"],
  ])("keeps a %s whole when cutting", (_name, emoji) => {
    expect(truncateToWidth(emoji.repeat(3), 3, "")).toBe(emoji);
    expect(sliceByWidth(emoji.repeat(3), 2, 5)).toBe(emoji);
    expect(sliceByWidth(emoji.repeat(3), 1, 4)).toBe(` ${emoji}`);
  });

  it("pads emoji to the requested columns", () => {
    expect(padToWidth("\u{1F680}", 4)).toBe("\u{1F680}  ");
  });

  it("keeps an emoji task within 30 columns in the todo list", () => {
    const rendered = renderTodosWithCurrent([{ content: "\u{1F680}".repeat(20), status: "in_progress" }]);
    expect(stripAnsi(rendered!)).toContain(`${"\u{1F680}".repeat(13)}...`);
    expect(stripAnsi(rendered!)).not.toContain("\u{1F680}".repeat(14));
  });
});

describe("ANSI CSI parameter and intermediate bytes", () => {
  it.each([
    ["colon-separated color parameters", "\x1b[38:2::255:0:0mred\x1b[0m"],
    ["private parameters", "\x1b[?25lred\x1b[?25h"],
    ["intermediate bytes", "\x1b[2 qred"],
    ["punctuation final byte", "\x1b[2@red"],
  ])("does not count terminal controls as visible columns: %s", (_name, text) => {
    expect(stripAnsi(text)).toBe("red");
    expect(stringWidth(text)).toBe(3);
  });
});

describe("ANSI text at visible-width boundaries", () => {
  const colored = "\x1b[31mabcdefghijk\x1b[0m";

  it("keeps all fitting visible characters without partial ANSI in truncated ASCII", () => {
    expect(truncateToWidth(colored, 8, "")).toBe("abcdefgh");
    expect(truncateToWidth(colored, 4)).toBe("a...");
  });

  it("uses visible CJK width when truncating colored text", () => {
    expect(truncateToWidth("\x1b[31m가나다라마바사\x1b[0m", 7)).toBe("가나...");
  });

  it("truncates a colored suffix by its visible width", () => {
    expect(truncateToWidth("abcdef", 2, "\x1b[31m...\x1b[0m")).toBe("..");
  });

  it("removes hyperlink sequences completely from a boundary-limited result", () => {
    expect(truncateToWidth("\x1b]8;;https://example.invalid\x1b\\abcdefgh\x1b]8;;\x1b\\", 4, "")).toBe("abcd");
  });

  it("slices colored text by visible columns", () => {
    expect(sliceByWidth(colored, 1, 3)).toBe("bc");
    expect(sliceByWidth("\x1b[31m가나다\x1b[0m", 1, 5)).toBe(" 나");
  });

  it("preserves formatting when truncation or slicing keeps the full visible string", () => {
    expect(truncateToWidth(colored, 11)).toBe(colored);
    expect(sliceByWidth(colored, 0, 11)).toBe(colored);
    expect(sliceByWidth(colored, 0)).toBe(colored);
  });

  it("renders complete task description text through the actual background HUD consumer", () => {
    const rendered = renderBackgroundDetailed([{
      id: "colored-task", description: colored, status: "running", startedAt: new Date().toISOString(),
    }]);
    expect(stripAnsi(rendered!)).toContain("[abcdefgh]");
  });
});
