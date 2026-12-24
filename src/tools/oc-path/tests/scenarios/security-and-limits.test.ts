import { expect, it } from "vitest";
import { findOcPaths } from "../../find.js";
import { parseJsonc } from "../../jsonc/parse.js";
import { parseJsonl } from "../../jsonl/parse.js";
import { parseMd, parseMdItemKeyValue } from "../../parse.js";
import { MAX_TRAVERSAL_DEPTH, OcPathError, formatOcPath, parseOcPath } from "../../oc-path.js";
import { resolveOcPath, setOcPath } from "../../universal.js";
import { parseYaml } from "../../yaml/parse.js";

const PATH_LENGTH_LIMIT = 4096;
const COERCION_ERROR = expect.objectContaining({ reason: "parse-error" });

it.each<[string[], RegExp?]>([
  [["oc://X/foo /bar", "oc://X/foo\tbar"]],
  [['oc://"\\\\srv\\\\share\\\\foo"/section']],
  [["oc://X/[unclosed", "oc://X/closed]", "oc://X/{a,b"]],
  [["oc://X.md/a&b", "oc://X.md/a%b"]],
  [
    ["oc://X/\x00", "oc://X/foo\x01bar", "oc://X/foo\x7Fbar", "oc://X.md/items/[k=a\x00b]"],
    /Control character/,
  ],
  [["oc:///etc/passwd"], /Empty segment/],
  [['oc://"/etc/passwd"/section'], /Absolute file slot/],
  [['oc://"C:/Windows/System32/foo"/section'], /Absolute file slot/],
  [['oc://"C:\\\\Windows\\\\System32"/section'], /Absolute file slot/],
  [['oc://"../foo"/section', 'oc://"foo/../bar"/section'], /Parent-directory/],
  [["oc://X.jsonc/items/[]"]],
  [["oc://X.json/nested..name", "oc://./section"], /Empty dotted/],
  [["oc://X/[=foo]", "oc://X/[id=]"], /Malformed predicate/],
  [["oc://X/{}"], /Empty union/],
  [["oc://X/{a,,b}"], /Empty alternative/],
])("rejects invalid paths: %j", (inputs, error) => {
  for (const input of inputs) {
    expect(() => parseOcPath(input)).toThrow(error ?? OcPathError);
  }
});

it("strips leading UTF-8 BOM from path string", () => {
  expect(parseOcPath("﻿oc://X/Y").file).toBe("X");
});

it("negative numeric key on object resolves as literal key (openclaw#59934)", () => {
  const ast = parseJsonc('{"groups":{"-5028303500":{"requireMention":false}}}');
  const m = resolveOcPath(ast, parseOcPath("oc://config/groups.-5028303500.requireMention"));
  expect(m?.kind).toBe("leaf");
});

it.each([
  [{ file: "/etc/passwd" }, /Absolute file slot/],
  [{ file: "C:/Windows" }, /Absolute file slot/],
  [{ file: ".." }, /Parent-directory/],
  [{ file: "foo/../bar" }, /Parent-directory/],
  [{ file: "a.md", section: "foo..bar" }, /Empty dotted/],
] as const)("formatOcPath rejects invalid slots: %j", (path, error) => {
  expect(() => formatOcPath(path)).toThrow(error);
});
it("reads a Markdown frontmatter of 100,000 keys within 5 seconds when its YAML is invalid", () => {
  // A double-quoted scalar that is never closed makes the YAML parse fail before it builds a map of the keys.
  const keys = Array.from({ length: 100_000 }, (_, i) => `k${i}:`);
  const raw = ["---", '"unclosed', ...keys, "---", "", "## S", "- a: 1", ""].join("\n");
  const start = performance.now();
  const ast = parseMd(raw);
  expect(performance.now() - start).toBeLessThan(5000);
  expect(ast.frontmatter).toHaveLength(100_000);
});

it("finds every key of a wide Markdown frontmatter within 5 seconds", () => {
  const entries = Array.from({ length: 20_000 }, (_, i) => `k${i}: ${i}`);
  const ast = parseMd(["---", ...entries, "---", "", "## Notes", "- a: 1", ""].join("\n"));
  const start = performance.now();
  const matches = findOcPaths(ast, parseOcPath("oc://note.md/[frontmatter]/*"));
  expect(performance.now() - start).toBeLessThan(5000);
  expect(matches).toHaveLength(20_000);
}, 30_000);

it("finds a field on every line of a 100,000-line JSONL file within 5 seconds", () => {
  const raw = Array.from({ length: 100_000 }, (_, i) => `{"name":"n${i}"}`).join("\n") + "\n";
  const ast = parseJsonl(raw);
  const start = performance.now();
  const matches = findOcPaths(ast, parseOcPath("oc://session.jsonl/*/name"));
  expect(performance.now() - start).toBeLessThan(5000);
  expect(matches).toHaveLength(100_000);
});

it("finds every key of a wide YAML map within 5 seconds", () => {
  const raw = Array.from({ length: 50_000 }, (_, i) => `k${i}: ${i}`).join("\n") + "\n";
  const ast = parseYaml(raw);
  const start = performance.now();
  const matches = findOcPaths(ast, parseOcPath("oc://config.yaml/*"));
  expect(performance.now() - start).toBeLessThan(5000);
  expect(matches).toHaveLength(50_000);
});

it("rejects multibyte paths above MAX_PATH_LENGTH bytes", () => {
  const multibyteFile = "界".repeat(1400);
  const oversizedPath = `oc://${multibyteFile}`;
  const pathBytes = Buffer.byteLength(oversizedPath, "utf8");
  expect(oversizedPath.length).toBeLessThan(PATH_LENGTH_LIMIT);
  expect(pathBytes).toBeGreaterThan(PATH_LENGTH_LIMIT);
  expect(() => parseOcPath(oversizedPath)).toThrow(`length: ${pathBytes}`);
  expect(() => formatOcPath({ file: multibyteFile })).toThrow(`length: ${pathBytes}`);
});

it("preserves raw Unicode at the byte limit and rejects the next byte", () => {
  const input = `oc://${"a".repeat(74)}😀${"\u0344".repeat(2006)}`;
  expect(Buffer.byteLength(input, "utf8")).toBe(PATH_LENGTH_LIMIT - 1);
  expect(formatOcPath(parseOcPath(input))).toBe(input);
  expect(formatOcPath(parseOcPath(input + "a"))).toBe(input + "a");
  expect(() => parseOcPath(input + "aa")).toThrow(/exceeds 4096 bytes/);
});

it("walker depth cap fires on synthetic deeply-nested AST", () => {
  type V = import("../../jsonc/ast.js").JsoncValue;
  let leaf: V = { kind: "string", value: "x", line: 1 };
  for (let i = 0; i < MAX_TRAVERSAL_DEPTH + 50; i++) {
    leaf = { kind: "object", entries: [{ key: "a", value: leaf, line: 1 }], line: 1 };
  }
  const ast = { kind: "jsonc" as const, raw: "", root: leaf };
  expect(() => findOcPaths(ast, parseOcPath("oc://X/**"))).toThrow(/MAX_TRAVERSAL_DEPTH/);
});

it.each(["{{a,,b},c}", "{a,{b,,c}}", "{{{a,,b},c},d}", "{a,{}}"])(
  "rejects malformed nested union %s before traversal",
  (pattern) => {
    expect(() => parseOcPath("oc://X/" + pattern)).toThrow(
      expect.objectContaining({ code: "OC_PATH_MALFORMED_UNION" }),
    );
  },
);

it("jsonl per-line parser flags malformed deeply-nested values", () => {
  const depth = MAX_TRAVERSAL_DEPTH + 50;
  const nested = '{"a":'.repeat(depth) + '"x"' + "}".repeat(depth);
  expect(parseJsonl(nested + "\n").lines).toEqual([{ kind: "malformed", line: 1, raw: nested }]);
});
it("parseJsonc and parseJsonl report a structure nested beyond the parser stack as not parseable", () => {
  const depth = 20000;
  const nested = "[".repeat(depth) + "]".repeat(depth);
  expect(parseJsonc(nested).root).toBeNull();
  expect(parseJsonl(`{"ok":1}\n${nested}\n{"ok":2}\n`).lines.map((line) => line.kind)).toEqual([
    "value",
    "malformed",
    "value",
  ]);
});

it("parses a Markdown list item with a long run of spaces before its colon in linear time", () => {
  const item = `a${" ".repeat(50_000)}b`;
  const started = performance.now();
  expect(parseMdItemKeyValue(item)).toBeUndefined();
  expect(parseMdItemKeyValue(`key${" ".repeat(50_000)}: value`)).toEqual({ key: "key", value: "value" });
  expect(performance.now() - started).toBeLessThan(1000);
});

it("formatOcPath rejects a struct carrying the redaction sentinel", () => {
  expect(() => formatOcPath({ file: "AGENTS.md", section: "***" })).toThrow(
    /sentinel literal/,
  );
});
it("`$last` literal key on an object is shadowed by the positional sentinel", () => {
  const ast = parseJsonc('{"$last":"literal-value","foo":"bar"}');
  const m = resolveOcPath(ast, parseOcPath("oc://X/$last"));
  expect(m?.kind === "leaf" && m.valueText).toBe("bar");
});
it.each([
  ['{"x":1.0}', "1.5", 1.5, ["1,5"]],
  ['{"x":true}', "false", false, ["False", "TRUE", "yes"]],
] as const)("coerces %j only from valid literals", (original, valid, expected, invalid) => {
  const ast = parseJsonc(original);
  const path = parseOcPath("oc://X/x");
  expect(JSON.parse(setOcPath(ast, path, valid).raw)).toEqual({ x: expected });
  for (const value of invalid) {
    expect(() => setOcPath(ast, path, value)).toThrow(COERCION_ERROR);
  }
});
it("regex metacharacters in predicate value match literally, not as regex", () => {
  const ast = parseJsonc('{"items":[{"name":"a.*"},{"name":"abc"}]}');
  const matches = findOcPaths(ast, parseOcPath("oc://X.jsonc/items/[name=a.*]"));
  expect(matches).toHaveLength(1);
});

it("predicate value containing `/` round-trips and matches literally", () => {
  const p = parseOcPath("oc://X/[id=foo/bar]/cmd");
  expect(p.section).toBe("[id=foo/bar]");
  const ast = parseJsonc('{"steps":[{"id":"foo/bar","cmd":"x"},{"id":"baz","cmd":"y"}]}');
  const matches = findOcPaths(ast, parseOcPath("oc://wf/steps/[id=foo/bar]/cmd"));
  expect(matches).toHaveLength(1);
});
