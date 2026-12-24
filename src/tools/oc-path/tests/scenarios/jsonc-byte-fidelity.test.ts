import { describe, expect, it } from "vitest";
import { setJsoncOcPath } from "../../jsonc/edit.js";
import { parseJsonc } from "../../jsonc/parse.js";
import { parseOcPath } from "../../oc-path.js";

describe("jsonc byte-fidelity", () => {
  it("BOM preserved on raw, stripped for parse", () => {
    const raw = '﻿{ "x": 1 }';
    const ast = parseJsonc(raw);
    expect(ast.raw).toBe(raw);
    expect(ast.root?.kind).toBe("object");
  });

  it("preserves malformed input verbatim without an addressable root", () => {
    const raw = '{ broken json with "key": value }';
    const ast = parseJsonc(raw);
    expect(ast.raw).toBe(raw);
    expect(ast.root).toBeNull();
  });

  it("an edit keeps the BOM, the CRLF line endings and the comment after the replaced value", () => {
    const raw = '\uFEFF{\r\n  "a": 1,\r\n  "b": "old" // keep\r\n}\r\n';
    const edited = setJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/b"), {
      kind: "string",
      value: "new",
    });
    expect(edited.raw).toBe(raw.replace('"old"', '"new"'));
  });

  it("comments-only file preserved", () => {
    const raw = "// just a comment\n/* and a block */\n";
    const ast = parseJsonc(raw);
    expect(ast.raw).toBe(raw);
    expect(ast.root).toBeNull();
  });
});
