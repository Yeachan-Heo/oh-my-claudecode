import { describe, expect, it } from "vitest";
import { unifiedDiff } from "../unified-diff.js";

const header = ["--- a/f.json", "+++ b/f.json"];

describe("unifiedDiff", () => {
  it("shows a change in the middle with three context lines on each side", () => {
    expect(unifiedDiff("f.json", "1\n2\n3\n4\n5\n6\n7\n8\n9", "1\n2\n3\nX\n5\n6\n7\n8\n9")).toBe(
      [...header, "@@ -1,7 +1,7 @@", " 1", " 2", " 3", "-4", "+X", " 5", " 6", " 7"].join("\n"),
    );
  });

  it("shows a change on the first line, with no context before it", () => {
    expect(unifiedDiff("f.json", "a\nb", "X\nb")).toBe(
      [...header, "@@ -1,2 +1,2 @@", "-a", "+X", " b"].join("\n"),
    );
  });

  it("shows a change on the last line, with no context after it", () => {
    expect(unifiedDiff("f.json", "a\nb\nc", "a\nb\nX")).toBe(
      [...header, "@@ -1,3 +1,3 @@", " a", " b", "-c", "+X"].join("\n"),
    );
  });

  it("shows a pure insertion as added lines only", () => {
    expect(unifiedDiff("f.json", "a\nb", "a\nX\nb")).toBe(
      [...header, "@@ -1,2 +1,3 @@", " a", "+X", " b"].join("\n"),
    );
  });

  it("shows a pure deletion as removed lines only", () => {
    expect(unifiedDiff("f.json", "a\nX\nb", "a\nb")).toBe(
      [...header, "@@ -1,3 +1,2 @@", " a", "-X", " b"].join("\n"),
    );
  });

  it("returns an empty string for an unchanged file, including an empty one", () => {
    expect(unifiedDiff("f.json", "a\nb", "a\nb")).toBe("");
    expect(unifiedDiff("f.json", "", "")).toBe("");
  });

  it("shows an empty file that gains a line", () => {
    expect(unifiedDiff("f.json", "", "x")).toBe([...header, "@@ -1,1 +1,1 @@", "-", "+x"].join("\n"));
  });

  it("shows a removed final newline as a change of the empty last line", () => {
    expect(unifiedDiff("f.json", "a\nb\n", "a\nb")).toBe(
      [...header, "@@ -1,3 +1,2 @@", " a", " b", "-"].join("\n"),
    );
  });

  it("keeps the carriage returns of CRLF input in the diff lines", () => {
    expect(unifiedDiff("f.json", "a\r\nb\r\n", "a\r\nc\r\n")).toBe(
      [...header, "@@ -1,3 +1,3 @@", " a\r", "-b\r", "+c\r", " "].join("\n"),
    );
  });
});
