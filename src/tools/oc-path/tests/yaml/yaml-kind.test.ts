import { describe, expect, it } from "vitest";
import { LineCounter, parseDocument } from "yaml";
import { inferKind } from "../../dispatch.js";
import { findOcPaths } from "../../find.js";
import { parseOcPath } from "../../oc-path.js";
import { OcEmitSentinelError, REDACTED_SENTINEL } from "../../sentinel.js";
import { resolveOcPath, setOcPath } from "../../universal.js";
import { insertYamlOcPath, setYamlOcPath } from "../../yaml/edit.js";
import { parseYaml } from "../../yaml/parse.js";

const LOBSTER = "name: &name inbox-triage\nalias: *name\nsteps:\n  - id: fetch\n  - id: classify\n";
const MALFORMED = "key: value\n  bad indent: oops\n";
const path = (address: string) => parseOcPath(`oc://workflow.yaml/${address}`);
const set = (raw: string, address: string, value: string) =>
  setOcPath(parseYaml(raw), path(address), value);
const error = (reason: string) => expect.objectContaining({ reason });
const timestampSpelling = new Date("2001-12-15T00:00:00Z").toString();
const timestampRow = "2001-12-15: original";
const stringRow = `${JSON.stringify(timestampSpelling)}: untouched`;

describe("YAML", () => {
  it.each([
    { operation: "leaf replacement", address: "name", value: "updated" },
    { operation: "map insertion", address: "options/+enabled", value: "true" },
    { operation: "sequence append", address: "items/+", value: "2" },
    { operation: "indexed insertion", address: "items/+0", value: "2" },
  ])("preserves BOM, CRLF and numeric sources during $operation", ({ address, value }) => {
    const before =
      "\uFEFFid: 9007199254740993\r\nratio: 1.0000000000000001\r\nname: old\r\n" +
      "options: {}\r\nitems: [9007199254740995]\r\n";
    const ast = parseYaml(before);
    const result = setOcPath(ast, path(address), value);

    expect(result.raw.startsWith("\uFEFFid: 9007199254740993\r\n")).toBe(true);
    expect(result.raw).toContain("ratio: 1.0000000000000001\r\n");
    expect(result.raw).toContain("9007199254740995");
    expect(typeof parseYaml(result.raw).doc.get("id")).toBe("number");
    expect(ast.raw).toBe(before);
  });

  it("replaces the selected numeric source and keeps an unterminated source unterminated", () => {
    const raw = "untouched: 9007199254740993\nselected: 1.0000000000000001\n";
    expect(set(raw, "selected", "1").raw).toBe("untouched: 9007199254740993\nselected: 1\n");
    expect(set("name: old", "name", "new").raw).toBe("name: new");
    expect(parseYaml(set("name: old", "name", "new\n\n").raw).doc.get("name")).toBe("new\n\n");
    expect(set("count: 5\n", "count", "42").raw).toContain("count: 42");
  });
  it.each([
    [LOBSTER, "missing", "unresolved"],
    [MALFORMED, "key", "parse-error"],
    ["items: []\n", "items/$last", "unresolved"],
  ])("rejects direct edits of %s at %s: %s", (raw, address, reason) => {
    expect(() => setYamlOcPath(parseYaml(raw), path(address), "x")).toThrow(error(reason));
  });

  it("reports parse-error before inserting into a malformed document", () => {
    const ast = parseYaml(MALFORMED);
    const root = parseOcPath("oc://workflow.yaml");
    const insert = () => insertYamlOcPath(ast, root, { kind: "keyed", key: "next" }, "x");
    expect(insert).toThrow(error("parse-error"));
  });

  it.each([
    [LOBSTER, "steps/$first/id", "fetch-renamed", "id: fetch-renamed"],
    [LOBSTER, "steps/$last/id", "classify-renamed", "id: classify-renamed"],
    [LOBSTER, "alias", "renamed", "alias: renamed"],
    ["config:\n  a: 1\n  b: 2\n  c: 3\n", "config/$first", 99, "a: 99"],
    ["config:\n  a: 1\n  b: 2\n  c: 3\n", "config/$last", 99, "c: 99"],
  ])("edits %s at %s", (raw, address, value, expected) => {
    expect(setYamlOcPath(parseYaml(raw), path(address), value).raw).toContain(expected);
  });

  it("edits a scalar in place: indentation, sequence style and comments outside the value are kept", () => {
    const raw = "service:\n    name: old # keep\n    ports:\n    - 80\n    - 443\n";
    expect(set(raw, "service/name", "new").raw).toBe(
      "service:\n    name: new # keep\n    ports:\n    - 80\n    - 443\n",
    );
    expect(set(raw, "service/ports/$last", "8443").raw).toBe(
      "service:\n    name: old # keep\n    ports:\n    - 80\n    - 8443\n",
    );
  });

  it.each([
    ["tags: [a, b, c]\nname: keep\n", "tags/0", "x, y", { tags: ["x, y", "b", "c"], name: "keep" }],
    ["meta: {a: 1, b: 2}\nname: keep\n", "meta/a", "x: y", { meta: { a: "x: y", b: 2 }, name: "keep" }],
    ["script: |\n  echo one\n  echo two\nname: keep\n", "script", "run", { script: "run", name: "keep" }],
    ["note: first\n  second\nname: keep\n", "note", "single", { note: "single", name: "keep" }],
    ["note: old\nname: keep\n", "note", "one\ntwo", { note: "one\ntwo", name: "keep" }],
    ["key:\nname: keep\n", "key", "value", { key: "value", name: "keep" }],
    ["%YAML 1.1\n---\nflag: no\nname: keep\n", "flag", "yes", { flag: "yes", name: "keep" }],
  ])("sets %s at %s to a value the in-place text would not keep", (raw, address, value, expected) => {
    const result = setYamlOcPath(parseYaml(raw), path(address), value);
    expect(parseYaml(result.raw).doc.toJS()).toEqual(expected);
    expect(result.raw).toContain("name: keep");
  });

  it("refuses an integer the YAML number cannot hold exactly", () => {
    expect(() => set("snowflake: 9007199254740993\n", "snowflake", "9007199254740995")).toThrow(
      error("parse-error"),
    );
  });

  it.each(["9007199254740993.0", "9.007199254740993e15"])(
    "refuses a numeric spelling that rounds to an unsafe integer: %s",
    (value) => {
      expect(() => set("count: 1\n", "count", value)).toThrow(error("parse-error"));
    },
  );

  it("refuses a non-finite or unsafe-integer value on YAML insertion", () => {
    expect(() => set("items:\n  - 1\n", "items/+", "1e999")).toThrow(error("parse-error"));
    expect(() => set("items:\n  - 1\n", "items/+", "9007199254740995")).toThrow(error("parse-error"));
  });

  it.each([
    "[9007199254740993, 2]",
    "[1e999]",
    '{"n": 9007199254740993}',
  ])("refuses a number that YAML cannot hold exactly at any depth: %s", (value) => {
    expect(() => set("items:\n  - 1\n", "items/+", value)).toThrow(error("parse-error"));
  });

  it("rewrites the whole file with default formatting on a YAML insertion, and keeps the values", () => {
    // A plain scalar is inserted by re-serialising the document: the 4-space map and the unindented sequence change.
    expect(set("env:\n    DEBUG_OLD: x\nports:\n- 80\n", "env/+DEBUG", "1").raw).toBe(
      "env:\n  DEBUG_OLD: x\n  DEBUG: 1\nports:\n  - 80\n",
    );
  });

  it("fills an empty or null YAML value through the tool", () => {
    expect(parseYaml(set("api_key:\nname: keep\n", "api_key", "abc").raw).doc.toJS()).toEqual({
      api_key: "abc",
      name: "keep",
    });
    expect(parseYaml(set("proxy: ~\nname: keep\n", "proxy", "http://p").raw).doc.toJS()).toEqual({
      proxy: "http://p",
      name: "keep",
    });
  });

  it("does not throw on more than 100 aliases and re-serialises the file to set the value", () => {
    const aliases = Array.from({ length: 101 }, (_, i) => `    r${i}: *d`).join("\n");
    const result = set(`defaults: &d 1\nservice:\n    name: old\n${aliases}\n`, "service/name", "new");
    // The in-place path calls toJS, which refuses more than 100 aliases, so the file is written with default indentation.
    expect(result.raw).toContain("\n  name: new\n");
    expect(result.raw).not.toContain("    name: new");
  });

  it("keeps the BOM, CRLF and comments of the file when a key is inserted", () => {
    const before = "\uFEFFname: keep # note\r\nitems:\r\n  - one\r\n";
    const result = set(before, "+extra", "1");
    expect(result.raw.startsWith("\uFEFFname: keep # note\r\n")).toBe(true);
    expect(result.raw).toContain("extra: 1");
    expect(result.raw.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it.each(["x.yaml", "x.yml"])("infers YAML for %s", (file) => {
    expect(inferKind(file)).toBe("yaml");
  });
  it.each([
    { text: "1", key: 1 },
    { text: "true", key: true },
    { text: "null", key: null },
  ])("edits a YAML map's native $text key", ({ text, key }) => {
    const result = set(`${text}: old\nuntouched: keep\n`, text, "updated");
    const written = parseYaml(result.raw).doc;
    expect(written.get(key)).toBe("updated");
    expect(written.get("untouched")).toBe("keep");
    expect(() => set(`${text}: old\n`, `+${text}`, "new")).toThrow(error("unresolved"));
  });

  it.each([
    [LOBSTER, "name", { kind: "leaf", valueText: "inbox-triage", leafType: "string" }],
    [LOBSTER, "alias", { kind: "leaf", valueText: "inbox-triage", leafType: "string" }],
    [LOBSTER, "steps.0", { kind: "node", descriptor: "yaml-map" }],
    ["name: inbox\n", "+owner", { kind: "insertion-point", container: "yaml-map" }],
    ["- a\n", "+", { kind: "insertion-point", container: "yaml-seq" }],
  ])("resolves %s at %s", (raw, address, expected) => {
    expect(resolveOcPath(parseYaml(raw), path(address))).toMatchObject(expected);
  });

  it("resolveOcPath rejects insertion under scalar root", () => {
    expect(resolveOcPath(parseYaml("hello\n"), path("+"))).toBeNull();
  });

  it.each([
    ["count: 5\n", "count", "abc", "parse-error"],
    ["config:\n  a: 1\n", "config/+a", "99", "unresolved"],
    ["config:\n  false: old\n", "config/+false", "new", "unresolved"],
  ])("rejects universal edits of %s at %s", (raw, address, value, reason) => {
    expect(() => set(raw, address, value)).toThrow(error(reason));
  });

  it.each([
    [[timestampRow], "original"],
    [[timestampRow, stringRow], "original"],
    [[stringRow, timestampRow], "untouched"],
  ] as const)("does not redirect edits after cloning: %s", (rows, valueText) => {
    const raw = `%YAML 1.1\n---\n${rows.join("\n")}\n`;
    const ast = parseYaml(raw);
    const targetPath = parseOcPath(`oc://x.yaml/${JSON.stringify(timestampSpelling)}`);
    expect(resolveOcPath(ast, targetPath)).toMatchObject({ valueText, line: 3 });
    if (valueText === "untouched") {
      const result = setOcPath(ast, targetPath, "updated");
      expect(result.raw).toBe(raw.replace(": untouched", ": updated"));
    } else {
      expect(() => setOcPath(ast, targetPath, "updated")).toThrow(error("unresolved"));
    }
    expect(ast.raw).toBe(raw);
  });

  it.each([
    ["items: []\n", "items/+", '"a"', "items: [ a ]"],
    ["true: old\n", "+false", "new", '"false": new'],
  ])("inserts into %s at %s", (raw, address, value, expected) => {
    expect(set(raw, address, value).raw).toContain(expected);
  });

  it.each([
    ["token: safe\n", "token", REDACTED_SENTINEL],
    ["items: []\n", "items/+", `{"token":"${REDACTED_SENTINEL}"}`],
    ["config:\n  safe: 1\n", `config/+${REDACTED_SENTINEL}`, "2"],
    ["items: []\n", "items/+", `{"${REDACTED_SENTINEL}":"2"}`],
  ])("rejects sentinel-bearing YAML before raw emit: %s at %s", (raw, address, value) => {
    expect(() => set(raw, address, value)).toThrow(OcEmitSentinelError);
  });
  it.each([
    "a: 1\na: 2\n",
    "{a: 1, a: 2}\n",
    "outer:\n  - x: 1\n    x: 2\n",
    "n: 1\nn: 2\nm:\n  k: 1\n  k: 1\n",
    "1: x\n0x1: y\n",
    ": 1\n: 2\n",
    "!!set\n? a\n? a\n",
    "k: !!pairs {a: 1, a: 2}\n",
    "k: !!pairs [{a: 1, a: 2}]\n",
    "k: !!omap [{a: 1, a: 2}]\n",
  ])("reports repeated map keys exactly as the library parses them: %j", (raw) => {
    const errors = (doc: { errors: readonly { code: string; message: string; pos: readonly number[] }[] }) =>
      doc.errors.map(({ code, message, pos }) => ({ code, message, pos }));
    const library = parseDocument(raw, { prettyErrors: false });
    expect(errors(library)).toContainEqual(expect.objectContaining({ code: "DUPLICATE_KEY" }));
    expect(errors(parseYaml(raw).doc)).toEqual(errors(library));
  });

  it.each(["k: !!pairs [{a: 1, a: 2}]\n", "k: !!omap [{a: 1, a: 2}]\n"])(
    "reports a repeated key inside an ordered pair list as the library does: %j",
    (raw) => {
      const errors = parseYaml(raw).doc.errors.map(({ code, message }) => ({ code, message }));
      expect(errors).toEqual([
        { code: "DUPLICATE_KEY", message: "Map keys must be unique" },
        { code: "TAG_RESOLVE_FAILED", message: "Each pair must have its own sequence indicator" },
      ]);
    },
  );

  it("reports a repeated key on the same line as a single library read", () => {
    const raw = "ok: 1\nname: a\nname: b\n";
    const single = new LineCounter();
    const library = parseDocument(raw, { prettyErrors: false, lineCounter: single });
    const ours = parseYaml(raw);
    const offset = library.errors[0].pos[0];
    expect(single.linePos(offset)).toEqual({ line: 3, col: 1 });
    expect(ours.lineCounter.linePos(ours.doc.errors[0].pos[0])).toEqual(single.linePos(offset));
  });

  it("parses a map with distinct keys without errors", () => {
    expect(parseYaml("a: 1\nb: [1, 2]\n.nan: x\n").doc.errors).toEqual([]);
  });

  it("stops recursive alias cycles without dropping the first edge", () => {
    const ast = parseYaml("root: &root\n  label: ok\n  self: *root\n");
    const matches = findOcPaths(ast, path("**/label"));
    expect(matches.map(({ path: p }) => p.section)).toEqual(["root", "root.self"]);
  });

  it("resolves an alias once per document when finding its children", () => {
    const keys = Array.from({ length: 2000 }, (_, i) => `  k${i}: ${i}`).join("\n");
    const ast = parseYaml(`defaults: &d\n${keys}\ncopy: *d\n`);
    const alias = ast.doc.get("copy", true) as { resolve: (doc: unknown) => unknown };
    const original = alias.resolve.bind(alias);
    let scans = 0;
    alias.resolve = (doc: unknown) => {
      scans += 1;
      return original(doc);
    };
    const matches = findOcPaths(ast, path("copy/*"));
    expect(matches).toHaveLength(2000);
    expect(scans).toBe(1);
  });
});
