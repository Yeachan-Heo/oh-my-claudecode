import { describe, expect, it } from "vitest";
import { parse } from "jsonc-parser";
import { insertJsoncOcPath, setJsoncOcPath } from "../../jsonc/edit.js";
import { parseJsonc } from "../../jsonc/parse.js";
import { parseOcPath } from "../../oc-path.js";

describe("setJsoncOcPath — value replacement", () => {
  const config = `{
  "plugins": {"entries":{"shadowed":true}}, "plugins": {
    "entries": {
      "github": {
        "token": "old"
      }
    }
  }
}`;

  it("replaces the effective nested object", () => {
    const ast = parseJsonc(config);
    const r = setJsoncOcPath(ast, parseOcPath("oc://config/plugins.entries"), {
      kind: "object",
      entries: [{ key: "gitlab", line: 0, value: { kind: "string", value: "tok" } }],
    });
    expect(JSON.parse(r.raw)).toEqual({
      plugins: { entries: { gitlab: "tok" } },
    });
  });

  it("reports no-root on empty AST", () => {
    const ast = parseJsonc("");
    expect(() =>
      setJsoncOcPath(ast, parseOcPath("oc://config/x"), {
        kind: "string",
        value: "y",
      }),
    ).toThrow(expect.objectContaining({ reason: "no-root" }));
  });
});

describe("setJsoncOcPath — bytes outside the replaced value are kept", () => {
  const num = (value: number) => ({ kind: "number" as const, value });

  it("replaces a scalar in a file with a BOM and CRLF line endings and keeps every other byte", () => {
    const raw = "\uFEFF{\r\n  \"a\": 1,\r\n  \"b\": 2\r\n}\r\n";
    const r = setJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/b"), num(5));
    expect(r.raw).toBe(raw.replace('"b": 2', '"b": 5'));
  });

  it("keeps a trailing comma after the replaced value", () => {
    const raw = '{\n  "a": 1,\n  "b": 2,\n}\n';
    const r = setJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/b"), num(9));
    expect(r.raw).toBe('{\n  "a": 1,\n  "b": 9,\n}\n');
  });

  it("replaces a value in a minified object without reformatting the line", () => {
    const r = setJsoncOcPath(parseJsonc('{"a":1,"b":2}'), parseOcPath("oc://config.jsonc/a"), num(2));
    expect(r.raw).toBe('{"a":2,"b":2}');
  });

  it("keeps a comment after the replaced value and the tab indentation", () => {
    const raw = '{\n\t"a": 1, // note\n\t"b": 2\n}\n';
    const r = setJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/a"), num(3));
    expect(r.raw).toBe('{\n\t"a": 3, // note\n\t"b": 2\n}\n');
  });

  it("keeps the bytes around a multi-line object that replaces a scalar in a CRLF file", () => {
    const raw = '{\r\n  "x": 1,\r\n  "y": 2\r\n}\r\n';
    const r = setJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), {
      kind: "object",
      entries: [{ key: "k", line: 0, value: num(1) }],
    });
    expect(r.raw.startsWith('{\r\n  "x": ')).toBe(true);
    expect(r.raw.endsWith(',\r\n  "y": 2\r\n}\r\n')).toBe(true);
    expect(JSON.parse(r.raw)).toEqual({ x: { k: 1 }, y: 2 });
  });
});

describe("insertJsoncOcPath — duplicated keys", () => {
  const num = (value: number) => ({ kind: "number" as const, value });

  it("refuses an insertion under an object key that the file repeats", () => {
    const raw = '{"x":{"a":1},"x":{"b":2}}';
    expect(() =>
      insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "c", num(3)),
    ).toThrow(expect.objectContaining({ reason: "not-writable" }));
  });

  it("refuses an array insertion under an array key that the file repeats", () => {
    const raw = '{"xs":[1],"xs":[2]}';
    expect(() =>
      insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/xs"), -1, num(3)),
    ).toThrow(expect.objectContaining({ reason: "not-writable" }));
  });
});

describe("setJsoncOcPath — $last positional", () => {
  it("edits the last effective array element via $last", () => {
    const ast = parseJsonc('{ "items": [0], "items": [10, 20, 30] }');
    const r = setJsoncOcPath(ast, parseOcPath("oc://config.jsonc/items/$last"), {
      kind: "number",
      value: 99,
    });
    expect(JSON.parse(r.raw)).toEqual({ items: [10, 20, 99] });
  });

  it("reports unresolved for $last against an empty array", () => {
    const ast = parseJsonc('{ "items": [] }');
    expect(() =>
      setJsoncOcPath(ast, parseOcPath("oc://config.jsonc/items/$last"), {
        kind: "number",
        value: 99,
      }),
    ).toThrow(expect.objectContaining({ reason: "unresolved" }));
  });
});

describe("setJsoncOcPath — quoted segments (regression: resolve↔edit symmetry)", () => {
  it("edits a key containing slashes via quoted segment", () => {
    const raw = `{
  "agents": {
    "defaults": {
      "models": {
        "anthropic/claude-opus-4-7": { "alias": "opus" }
      }
    }
  }
}
`;
    const ast = parseJsonc(raw);
    const before = JSON.stringify(ast);
    const r = setJsoncOcPath(
      ast,
      parseOcPath('oc://config.jsonc/agents.defaults.models/"anthropic/claude-opus-4-7"/alias'),
      { kind: "string", value: "big-opus" },
    );
    expect(JSON.stringify(ast)).toBe(before);
    expect(JSON.parse(r.raw)).toEqual({
      agents: {
        defaults: {
          models: {
            "anthropic/claude-opus-4-7": { alias: "big-opus" },
          },
        },
      },
    });
  });
});

describe("insertJsoncOcPath — bytes outside the inserted value are kept", () => {
  const num = (value: number) => ({ kind: "number" as const, value });

  it("inserts into a minified object without reformatting the line", () => {
    const ast = parseJsonc('{"x":{"a":1,"b":2}}');
    const r = insertJsoncOcPath(ast, parseOcPath("oc://config.jsonc/x"), "c", num(3));
    expect(r.raw.startsWith('{"x":{"a":1,"b":2,')).toBe(true);
    expect(r.raw.endsWith("}}")).toBe(true);
    expect(JSON.parse(r.raw)).toEqual({ x: { a: 1, b: 2, c: 3 } });
  });

  it("keeps tab indentation of the lines around the insertion", () => {
    const raw = '{\n\t"x": {\n\t\t"a": 1\n\t}\n}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "b", num(2));
    expect(r.raw).toContain('\t\t"a": 1,');
    expect(r.raw).toContain("\n\t}\n}");
    expect(JSON.parse(r.raw)).toEqual({ x: { a: 1, b: 2 } });
  });

  it("keeps the entries of a line that holds several members", () => {
    const raw = '{\n  "x": {"a": 1, "b": 2},\n  "y": 0\n}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "c", num(3));
    expect(r.raw).toContain('"a": 1, "b": 2,');
    expect(r.raw).toContain('  "y": 0\n}');
    expect(JSON.parse(r.raw)).toEqual({ x: { a: 1, b: 2, c: 3 }, y: 0 });
  });

  it("keeps CRLF line endings on every line", () => {
    const raw = '{\r\n  "x": {\r\n    "a": 1\r\n  }\r\n}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "b", num(2));
    expect(r.raw.replace(/\r\n/g, "")).not.toContain("\n");
    expect(r.raw).toContain("\r\n  }\r\n}");
    expect(JSON.parse(r.raw)).toEqual({ x: { a: 1, b: 2 } });
  });

  it("keeps the byte order mark", () => {
    const raw = '\uFEFF{"x":{"a":1}}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "b", num(2));
    expect(r.raw.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(r.raw.slice(1))).toEqual({ x: { a: 1, b: 2 } });
  });

  it("keeps a trailing comma after the inserted member", () => {
    const raw = '{\n  "x": {\n    "a": 1,\n  },\n}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "b", num(2));
    expect(r.raw).toContain('    "b": 2,\n  },\n}');
    expect(parse(r.raw, [], { allowTrailingComma: true })).toEqual({ x: { a: 1, b: 2 } });
  });

  it("keeps a line comment on the member it follows when a member is appended", () => {
    const raw = '{\n  "x": {\n    "a": 1, // about a\n    "b": 2  // about b\n  }\n}\n';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/x"), "c", num(3));
    expect(r.raw).toMatch(/"a": 1, \/\/ about a\s*\n/);
    expect(r.raw).toMatch(/"b": 2,\s*\/\/ about b\s*\n\s*"c": 3\s*\n\s*\}/);
    expect(parse(r.raw, [], { allowTrailingComma: true })).toEqual({ x: { a: 1, b: 2, c: 3 } });
  });

  it("keeps a line comment on the member before an insertion in the middle of an array", () => {
    const raw = '{\n  "xs": [\n    1, // one\n    2 // two\n  ]\n}\n';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/xs"), 1, num(3));
    expect(r.raw).toMatch(/1, \/\/ one\s*\n\s*3,\s*\n\s*2 \/\/ two/);
    expect(parse(r.raw, [], { allowTrailingComma: true })).toEqual({ xs: [1, 3, 2] });
  });

  it("puts an element inserted at index 0 on its own line when the first element has one", () => {
    const raw = '{\n  "xs": [\n    1,\n    2\n  ]\n}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/xs"), 0, num(3));
    expect(r.raw).toBe('{\n  "xs": [\n    3,\n    1,\n    2\n  ]\n}');
  });

  it.each([
    [-1, [1, 2, 3]],
    [0, [3, 1, 2]],
    [1, [1, 3, 2]],
    [99, [1, 2, 3]],
  ])("appends or inserts at array index %j", (index, expected) => {
    const raw = '{"xs": [1, 2]}';
    const r = insertJsoncOcPath(parseJsonc(raw), parseOcPath("oc://config.jsonc/xs"), index, {
      kind: "number",
      value: 3,
    });
    expect(JSON.parse(r.raw)).toEqual({ xs: expected });
  });
});
