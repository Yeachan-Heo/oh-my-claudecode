import { describe, expect, it } from "vitest";
import { unifiedDiff } from "../unified-diff.js";

const header = ["--- a/f.json", "+++ b/f.json"];
const NO_NEWLINE = "\\ No newline at end of file";

describe("unifiedDiff", () => {
  it("shows a change in the middle with three context lines on each side", () => {
    expect(unifiedDiff("f.json", "1\n2\n3\n4\n5\n6\n7\n8\n9", "1\n2\n3\nX\n5\n6\n7\n8\n9")).toBe(
      [...header, "@@ -1,7 +1,7 @@", " 1", " 2", " 3", "-4", "+X", " 5", " 6", " 7"].join("\n") + "\n",
    );
  });

  it("shows a change on the first line, with no context before it", () => {
    expect(unifiedDiff("f.json", "a\nb", "X\nb")).toBe(
      [...header, "@@ -1,2 +1,2 @@", "-a", "+X", " b", NO_NEWLINE].join("\n") + "\n",
    );
  });

  it("shows a change on the last line, with no context after it", () => {
    expect(unifiedDiff("f.json", "a\nb\nc", "a\nb\nX")).toBe(
      [...header, "@@ -1,3 +1,3 @@", " a", " b", "-c", NO_NEWLINE, "+X", NO_NEWLINE].join("\n") + "\n",
    );
  });

  it("shows a pure insertion as added lines only", () => {
    expect(unifiedDiff("f.json", "a\nb", "a\nX\nb")).toBe(
      [...header, "@@ -1,2 +1,3 @@", " a", "+X", " b", NO_NEWLINE].join("\n") + "\n",
    );
  });

  it("shows a pure deletion as removed lines only", () => {
    expect(unifiedDiff("f.json", "a\nX\nb", "a\nb")).toBe(
      [...header, "@@ -1,3 +1,2 @@", " a", "-X", " b", NO_NEWLINE].join("\n") + "\n",
    );
  });

  it("returns an empty string for an unchanged file, including an empty one", () => {
    expect(unifiedDiff("f.json", "a\nb", "a\nb")).toBe("");
    expect(unifiedDiff("f.json", "", "")).toBe("");
  });

  it("shows an empty file that gains a line, with an empty old range", () => {
    expect(unifiedDiff("f.json", "", "x")).toBe([...header, "@@ -0,0 +1,1 @@", "+x", NO_NEWLINE].join("\n") + "\n");
  });

  it("shows a removed final newline as a changed last line with the no-newline marker", () => {
    expect(unifiedDiff("f.json", "a\nb\n", "a\nb")).toBe(
      [...header, "@@ -1,2 +1,2 @@", " a", "-b", "+b", NO_NEWLINE].join("\n") + "\n",
    );
  });

  it("does not show a phantom context line after the final newline of a file", () => {
    expect(unifiedDiff("f.json", "a\nb\nc\n", "a\nb\nX\n")).toBe(
      [...header, "@@ -1,3 +1,3 @@", " a", " b", "-c", "+X"].join("\n") + "\n",
    );
  });

  it("keeps the carriage returns of CRLF input in the diff lines", () => {
    expect(unifiedDiff("f.json", "a\r\nb\r\n", "a\r\nc\r\n")).toBe(
      [...header, "@@ -1,2 +1,2 @@", " a\r", "-b\r", "+c\r"].join("\n") + "\n",
    );
  });

  it("terminates a nonempty diff with a newline so git apply accepts it", () => {
    const patch = unifiedDiff("f.json", '{"x":1}\n', '{"x":2}\n');
    expect(patch.endsWith("\n")).toBe(true);
    expect(patch).toBe(
      [...header, "@@ -1,1 +1,1 @@", '-{"x":1}', '+{"x":2}'].join("\n") + "\n",
    );
  });
});
