import { describe, it, expect } from "vitest";
import {
  stripLeadingUtf8Bom,
  stripOptionalQuotes,
  parseFrontmatter,
  parseFrontmatterAliases,
  parseFrontmatterList,
  splitFlowSequenceItems,
} from "../frontmatter.js";

describe("stripOptionalQuotes", () => {
  it("strips double quotes", () => {
    expect(stripOptionalQuotes('"hello"')).toBe("hello");
  });

  it("strips single quotes", () => {
    expect(stripOptionalQuotes("'hello'")).toBe("hello");
  });

  it("trims whitespace before stripping", () => {
    expect(stripOptionalQuotes('  "hello"  ')).toBe("hello");
  });

  it("does not strip mismatched quotes", () => {
    expect(stripOptionalQuotes("\"hello'")).toBe("\"hello'");
  });

  it("returns unquoted strings as-is", () => {
    expect(stripOptionalQuotes("hello")).toBe("hello");
  });

  it("handles empty string", () => {
    expect(stripOptionalQuotes("")).toBe("");
  });

  it("handles string with only quotes", () => {
    expect(stripOptionalQuotes('""')).toBe("");
  });

  it("trims inner whitespace after stripping quotes", () => {
    expect(stripOptionalQuotes('" hello "')).toBe("hello");
  });
});

describe("parseFrontmatter", () => {
  it("parses valid frontmatter", () => {
    const content = `---
name: my-skill
description: A test skill
---
Body content here`;
    const result = parseFrontmatter(content);
    expect(result.metadata).toEqual({
      name: "my-skill",
      description: "A test skill",
    });
    expect(result.body).toBe("Body content here");
  });

  it("returns empty metadata when no frontmatter", () => {
    const content = "Just some plain text";
    const result = parseFrontmatter(content);
    expect(result.metadata).toEqual({});
    expect(result.body).toBe("Just some plain text");
  });

  it("handles quoted values", () => {
    const content = `---
name: "quoted-name"
aliases: 'single-quoted'
---
Body`;
    const result = parseFrontmatter(content);
    expect(result.metadata.name).toBe("quoted-name");
    expect(result.metadata.aliases).toBe("single-quoted");
  });

  it("keeps a non-breaking space after a colon as plain alias content", () => {
    const first = 'a:\xA0"';
    const aliases = `[${first}, "b # c", working]`;
    const { metadata } = parseFrontmatter(`---\naliases: ${aliases} # note\n---`);
    expect(metadata.aliases).toBe(aliases);
    expect(parseFrontmatterAliases(metadata.aliases)).toEqual([
      first,
      "b # c",
      "working",
    ]);
  });

  it("handles values with colons", () => {
    const content = `---
url: https://example.com:8080/path
---
Body`;
    const result = parseFrontmatter(content);
    expect(result.metadata.url).toBe("https://example.com:8080/path");
  });

  it("skips lines without colons", () => {
    const content = `---
name: valid
this-has-no-value
another: valid-too
---
Body`;
    const result = parseFrontmatter(content);
    expect(result.metadata).toEqual({
      name: "valid",
      another: "valid-too",
    });
  });

  it("handles empty frontmatter", () => {
    const content = `---

---
Body`;
    const result = parseFrontmatter(content);
    expect(result.metadata).toEqual({});
    expect(result.body).toBe("Body");
  });

  it("handles Windows-style line endings", () => {
    const content = "---\r\nname: test\r\n---\r\nBody";
    const result = parseFrontmatter(content);
    expect(result.metadata.name).toBe("test");
    expect(result.body).toBe("Body");
  });

  it("handles mixed LF and CRLF while preserving the body", () => {
    const body = "Body\r\nwith mixed\nline endings\r\n";
    const content = `---\r\nname: mixed\ndescription: Mixed separators\r\n---\n${body}`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "mixed",
      description: "Mixed separators",
    });
    expect(result.body).toBe(body);
  });

  it("does not treat a bare carriage return as a frontmatter separator", () => {
    const partialOpen = "---\rname: test\n---\nBody";
    const partialClose = "---\nname: test\n---\rBody";

    expect(parseFrontmatter(partialOpen)).toEqual({
      metadata: {},
      body: partialOpen,
    });
    expect(parseFrontmatter(partialClose)).toEqual({
      metadata: {},
      body: partialClose,
    });
  });

  it("handles empty body", () => {
    const content = `---
name: test
---
`;
    const result = parseFrontmatter(content);
    expect(result.metadata.name).toBe("test");
    expect(result.body).toBe("");
  });

  it("handles multiline body", () => {
    const content = `---
name: test
---
Line 1
Line 2
Line 3`;
    const result = parseFrontmatter(content);
    expect(result.body).toBe("Line 1\nLine 2\nLine 3");
  });

  it("does not promote nested mapping fields to top-level metadata", () => {
    const content = `---
name: compatibility-skill
description: Top-level description
metadata:
  integration:
    description: Nested integration description
    model: nested-model
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "compatibility-skill",
      description: "Top-level description",
      metadata: "",
    });
  });

  it("preserves uniformly indented root mappings without promoting nested fields", () => {
    const content = `---
# comment: does not define mapping indentation
  name: indented-skill
  description: Indented root description
  model: opus
  metadata:
    description: Nested description
    model: nested-model
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "indented-skill",
      description: "Indented root description",
      model: "opus",
      metadata: "",
    });
  });

  it("ignores de-indented members of multiline flow mappings", () => {
    const content = `---
  name: indented-skill
  metadata: {
integration: remote,
model: nested-model
  }
  description: Root description
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "indented-skill",
      metadata: "{",
      description: "Root description",
    });
  });

  it("ignores nested members of same-indent multiline flow mappings", () => {
    const content = `---
name: example-skill
description: Top-level description
metadata: {
description: Nested,
model: nested
}
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "example-skill",
      description: "Top-level description",
      metadata: "{",
    });
  });

  it("ignores nested members of same-indent multiline flow sequences", () => {
    const content = `---
name: example-skill
description: Top-level description
metadata: [
description: Nested,
model: nested
]
agent: coder
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "example-skill",
      description: "Top-level description",
      metadata: "[",
      agent: "coder",
    });
  });

  it("does not open flow tracking for braces embedded in plain scalar values", () => {
    const content = `---
name: example-skill
description: prose with { stray brace
model: opus
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "example-skill",
      description: "prose with { stray brace",
      model: "opus",
    });
  });
  it("ignores comments at the detected root indentation", () => {
    const content = `---
  name: indented-skill
  # fake: comment
  description: Root description
---
Body`;
    const result = parseFrontmatter(content);

    expect(result.metadata).toEqual({
      name: "indented-skill",
      description: "Root description",
    });
  });
});

describe("parseFrontmatterAliases", () => {
  it("parses inline YAML list", () => {
    expect(parseFrontmatterAliases("[foo, bar, baz]")).toEqual([
      "foo",
      "bar",
      "baz",
    ]);
  });

  it("parses single value", () => {
    expect(parseFrontmatterAliases("my-alias")).toEqual(["my-alias"]);
  });

  it("returns empty array for undefined", () => {
    expect(parseFrontmatterAliases(undefined)).toEqual([]);
  });

  it("returns empty array for empty string", () => {
    expect(parseFrontmatterAliases("")).toEqual([]);
  });

  it("returns empty array for whitespace-only string", () => {
    expect(parseFrontmatterAliases("   ")).toEqual([]);
  });

  it("handles quoted items in list", () => {
    expect(parseFrontmatterAliases("[\"foo\", 'bar']")).toEqual(["foo", "bar"]);
  });

  it("handles empty list", () => {
    expect(parseFrontmatterAliases("[]")).toEqual([]);
  });

  it("handles list with whitespace-only items", () => {
    expect(parseFrontmatterAliases("[foo, , bar]")).toEqual(["foo", "bar"]);
  });

  it("strips quotes from single value", () => {
    expect(parseFrontmatterAliases('"my-alias"')).toEqual(["my-alias"]);
  });

  it("handles list with spaces around items", () => {
    expect(parseFrontmatterAliases("[ foo , bar , baz ]")).toEqual([
      "foo",
      "bar",
      "baz",
    ]);
  });
});

describe("parseFrontmatterList quoted commas", () => {
  it("keeps commas inside quoted items", () => {
    expect(parseFrontmatterList("[\"a, b\", plain, 'x, y']")).toEqual([
      "a, b",
      "plain",
      "x, y",
    ]);
  });

  it("does not let an escaped quote end a double-quoted item", () => {
    expect(parseFrontmatterList('["say \\"hi\\", twice", next]')).toEqual([
      'say \\"hi\\", twice',
      "next",
    ]);
  });

  it("keeps commas inside single-quoted items with escaped apostrophes", () => {
    expect(splitFlowSequenceItems("'it''s, fine', next")).toEqual([
      "'it''s, fine'",
      " next",
    ]);
    expect(parseFrontmatterList("['it''s, fine', next]")).toEqual([
      "it's, fine",
      "next",
    ]);
  });

  it("treats a bare apostrophe as literal text", () => {
    expect(parseFrontmatterList("[don't, stop]")).toEqual(["don't", "stop"]);
  });

  it("still splits simple lists", () => {
    expect(parseFrontmatterList("[foo, bar,baz]")).toEqual([
      "foo",
      "bar",
      "baz",
    ]);
    expect(parseFrontmatterList("[]")).toEqual([]);
  });
});

describe("parseFrontmatter UTF-8 BOM", () => {
  it("parses frontmatter that follows a leading BOM", () => {
    expect(
      parseFrontmatter(
        "\uFEFF---\nname: x\ndescription: hello\n---\nbody\uFEFFtail",
      ),
    ).toEqual({
      metadata: { name: "x", description: "hello" },
      body: "body\uFEFFtail",
    });
  });

  it("parses block scalar values after a leading BOM", () => {
    expect(
      parseFrontmatter(
        "\uFEFF---\ndescription: >-\n  first\n  second\n---\nbody",
      ),
    ).toEqual({
      metadata: { description: "first second" },
      body: "body",
    });
  });

  it("strips exactly one BOM only at the beginning", () => {
    expect(stripLeadingUtf8Bom("\uFEFF\uFEFFbody\uFEFF")).toBe(
      "\uFEFFbody\uFEFF",
    );
    expect(stripLeadingUtf8Bom("body\uFEFF")).toBe("body\uFEFF");
  });
});

describe("parseFrontmatter block scalars", () => {
  const parse = (yaml: string) =>
    parseFrontmatter(`---\n${yaml}\n---\nbody`).metadata;

  it("folds `>-` descriptions into one line", () => {
    expect(
      parse(
        "name: x\ndescription: >-\n  First part\n  second part\nmodel: opus",
      ),
    ).toEqual({
      name: "x",
      description: "First part second part",
      model: "opus",
    });
  });

  it("folds `>` descriptions and keeps blank-line paragraph breaks", () => {
    expect(parse("description: >\n  One\n  two\n\n  three\n")).toEqual({
      description: "One two\nthree\n",
    });
  });

  it("keeps line breaks for `|` literals", () => {
    expect(
      parse("description: |\n  line one\n    indented\n  line two"),
    ).toEqual({
      description: "line one\n  indented\nline two\n",
    });
  });

  it("preserves spaces beyond the content indent on whitespace-only literal rows", () => {
    expect(parse("description: |-\n  first\n   \n  second")).toEqual({
      description: "first\n \nsecond",
    });
    expect(parse("description: |-\n  first\n   \n")).toEqual({
      description: "first\n ",
    });
  });

  it("preserves breaks around more-indented folded lines", () => {
    expect(
      parse("description: >-\n  Run:\n    npm test\n  afterwards"),
    ).toEqual({
      description: "Run:\n  npm test\nafterwards",
    });
  });

  it("stops at a nonblank line indented less than the scalar content", () => {
    expect(
      parse("description: >-\n    Real text\n  # note\nmodel: opus"),
    ).toEqual({
      description: "Real text",
      model: "opus",
    });
  });

  it("applies explicit indentation relative to the key and retains extra indentation", () => {
    expect(
      parse("  name: x\n  description: |2-\n      kept\n  model: opus"),
    ).toEqual({
      name: "x",
      description: "  kept",
      model: "opus",
    });
  });

  it("counts only ASCII spaces when inferring scalar indentation", () => {
    expect(parse("description: |-\n   text")).toEqual({ description: " text" });
    expect(parse("description: >-\n  first\n   second")).toEqual({
      description: "first  second",
    });
  });

  it("preserves folded breaks around tab-indented content", () => {
    expect(parse("description: >-\n  before\n  \tcode\n  after")).toEqual({
      description: "before\n\tcode\nafter",
    });
  });

  it("applies strip, clip, and keep chomping to folded scalars", () => {
    expect(parse("description: >-\n  first\n  second")).toEqual({
      description: "first second",
    });
    expect(parse("description: >-\n  first\n  second\n\n")).toEqual({
      description: "first second",
    });
    expect(parse("description: >\n  first\n  second")).toEqual({
      description: "first second\n",
    });
    expect(parse("description: >+\n  first\n  second\n")).toEqual({
      description: "first second\n\n",
    });
  });

  it("applies strip, clip, and keep chomping to literal scalars", () => {
    expect(parse("description: |-\n  first\n  second")).toEqual({
      description: "first\nsecond",
    });
    expect(parse("description: |-\n  first\n  second\n\n")).toEqual({
      description: "first\nsecond",
    });
    expect(parse("description: |\n  first\n  second")).toEqual({
      description: "first\nsecond\n",
    });
    expect(parse("description: |+\n  first\n  second\n")).toEqual({
      description: "first\nsecond\n\n",
    });
  });

  it("does not add a clipped line break to an empty block scalar", () => {
    expect(parse("description: |\n\n")).toEqual({ description: "" });
  });

  it("normalizes all-blank implicit block scalars", () => {
    expect(parse("description: |-\n  \nmodel: opus")).toEqual({
      description: "",
      model: "opus",
    });
  });

  it("keeps a shallower comment outside a block after leading blank rows", () => {
    expect(parse("description: |-\n  \n # note\nmodel: opus")).toEqual({
      description: "",
      model: "opus",
    });
    expect(parse("description: |-\n  \n  # note\nmodel: opus")).toEqual({
      description: "\n# note",
      model: "opus",
    });
  });

  it("accepts chomping and indentation indicators and a trailing comment", () => {
    expect(parse("description: |+2 # note\n  kept")).toEqual({
      description: "kept\n",
    });
  });

  it("parses CRLF block scalars", () => {
    expect(
      parseFrontmatter(
        "---\r\ndescription: >-\r\n  a\r\n  b\r\nname: x\r\n---\r\nbody",
      ).metadata,
    ).toEqual({
      description: "a b",
      name: "x",
    });
  });

  it("does not treat a quoted or plain `>` text value as a block scalar", () => {
    expect(
      parse('description: ">"\nargument-hint: a > b\nplain-leading: > text'),
    ).toEqual({
      description: ">",
      "argument-hint": "a > b",
      "plain-leading": "> text",
    });
  });
});

describe("parseFrontmatter trailing comments", () => {
  const parse = (yaml: string) => parseFrontmatter(`---\n${yaml}\n---\nbody`).metadata;

  it("drops a trailing comment from plain, quoted and flow values", () => {
    expect(
      parse(
        [
          "model: opus # Requires deep reasoning",
          'name: "my-skill"  # quoted',
          "agent: 'planner' # single",
          'aliases: [a, "b #c"] # list',
          "empty: # nothing here",
        ].join("\n"),
      ),
    ).toEqual({
      model: "opus",
      name: "my-skill",
      agent: "planner",
      aliases: '[a, "b #c"]',
      empty: "",
    });
  });

  it("keeps a # that is not preceded by whitespace or is inside quotes", () => {
    expect(
      parse(
        [
          "path: docs/#x/**",
          "lang: C#",
          'quoted: "a #b"',
          "single: 'it''s #fine'",
          "apostrophe: don't #x",
        ].join("\n"),
      ),
    ).toEqual({
      path: "docs/#x/**",
      lang: "C#",
      quoted: "a #b",
      single: "it's #fine",
      apostrophe: "don't",
    });
  });

  it("skips an escaped double quote and treats a tab before # as whitespace", () => {
    expect(parse(['d: "a \\" #b" # c', "t: x\t# tab"].join("\n"))).toEqual({
      d: 'a \\" #b',
      t: "x",
    });
  });

  it("does not open a quote after a colon inside a plain flow item", () => {
    const { aliases } = parse('aliases: [a:", "b # c", working]');
    expect(aliases).toBe('[a:", "b # c", working]');
    expect(parseFrontmatterAliases(aliases)).toEqual(['a:"', "b # c", "working"]);
    expect(parse('map: {k: "v # x"} # c').map).toBe('{k: "v # x"}');
  });

  it.each(['?"', '*k:"v'])("keeps a quote inside sequence item %s literal", (item) => {
    const list = `[${item}, "b # c", working]`;
    const { aliases } = parse(`base: &k:"v name\naliases: ${list} # outside`);
    expect(aliases).toBe(list);
    expect(parseFrontmatterAliases(aliases)).toEqual([item, "b # c", "working"]);
  });

  it.each([
    '{?": value, second: "b # c", third: working}',
    "{first: true, ?'suffix: value, second: 'b # c'}",
    '{?"label # x" : "b # c"}',
    String.raw`{?"escaped \" # x": value}`,
    "{?'it''s # x': value}",
  ])("distinguishes literal quotes from compact quoted keys in %s", (value) => {
    expect(parse(`metadata: ${value} # outside`).metadata).toBe(value);
  });

  it("distinguishes compact map keys from sequence items after nested flows", () => {
    const value = '[{?"label # x": value, *k:"v # z"}, ?", "b # c"]';
    expect(parse(`base: &k name\nmetadata: ${value} # outside`).metadata).toBe(value);
  });

  it("opens a quote after an explicit key or a collection key", () => {
    expect(parse('metadata: {? "label # x": value}').metadata).toBe('{? "label # x": value}');
    expect(parse('metadata: {[label]:"a # b"}').metadata).toBe('{[label]:"a # b"}');
    expect(parse("metadata: {{k: v}:'a # b'} # c").metadata).toBe("{{k: v}:'a # b'}");
    expect(parse('note: a?"b # c"').note).toBe('a?"b');
  });

  it.each([
    '{*k:"v # z"}',
    '{*k :"v # z"}',
    `{*k :!<tag:x,'y> 'v # z'}`,
    '{?"label # x": value}',
    "{?'label # x':'v # z'}",
  ])("preserves quoted hashes in permissive flow syntax: %s", (value) => {
    expect(parse(`base: &k name\nmetadata: ${value} # outside`).metadata).toBe(value);
  });

  it("does not treat embedded alias or question marks as flow boundaries", () => {
    expect(parse('note: prefix*k:"v # outside').note).toBe('prefix*k:"v');
    expect(parse('note: ?"v # outside').note).toBe('?"v');
  });

  it("opens a quote after a YAML tag or anchor", () => {
    expect(parse('description: !!str "Use # carefully"').description).toBe('!!str "Use # carefully"');
    expect(parse("description: &d 'Use # carefully' # c").description).toBe("&d 'Use # carefully'");
    expect(parse('map: {k: !!str "v # x"}').map).toBe('{k: !!str "v # x"}');
    expect(parse('note: Hello !world "x # y"').note).toBe('Hello !world "x');
  });

  it("opens a quote after a verbatim YAML tag", () => {
    expect(parse('description: !<tag:yaml.org,2002:str> "Use # carefully"').description).toBe(
      '!<tag:yaml.org,2002:str> "Use # carefully"',
    );
    expect(parse("map: {k: !<tag:yaml.org,2002:str> 'v # x'} # c").map).toBe(
      "{k: !<tag:yaml.org,2002:str> 'v # x'}",
    );
    expect(parse('items: [!<tag:example.com,2026:x[1]> "a # b"]').items).toBe(
      '[!<tag:example.com,2026:x[1]> "a # b"]',
    );
    expect(parse('note: Hello !<a,b> "x # y"').note).toBe('Hello !<a,b> "x');
  });

  it("ignores quotes inside a verbatim YAML tag", () => {
    expect(parse("description: !<tag:example.com,2026:foo,'bar> 'Use # carefully'").description).toBe(
      "!<tag:example.com,2026:foo,'bar> 'Use # carefully'",
    );
    expect(parse('map: {k: !<tag:x,"y> "v # x"} # c').map).toBe('{k: !<tag:x,"y> "v # x"}');
    expect(parse(`note: Hello !<a,'b> "x # y"`).note).toBe(`Hello !<a,'b> "x`);
    expect(parse("note: !<a 'b # c'").note).toBe("!<a 'b # c'");
  });

  it("opens a quote right after the colon of a quoted key", () => {
    expect(parse('metadata: {"label":"a # b"}').metadata).toBe('{"label":"a # b"}');
    expect(parse("metadata: {'label':'a # b'} # c").metadata).toBe("{'label':'a # b'}");
    expect(parse('aliases: [a:", "b # c", working]').aliases).toBe('[a:", "b # c", working]');
  });

  it("skips a verbatim tag right after the colon of a quoted key", () => {
    expect(
      parse(`metadata: {"k":!<tag:example.com,2026:foo,'bar> 'v # z'} # c`).metadata,
    ).toBe(`{"k":!<tag:example.com,2026:foo,'bar> 'v # z'}`);
  });

  it("skips a verbatim tag right after the colon of a collection key", () => {
    for (const value of [
      `{[label]:!<tag:example.com,2026:foo,'bar> 'v # z'}`,
      `{{a: 1}:!<tag:x,'y> 'v # z'}`,
      `{[label] :!<tag:x,'y> 'v # z'}`,
    ]) {
      expect(parse(`metadata: ${value} # c`).metadata).toBe(value);
    }
  });

  it("reads a long value with many quotes and a run of `!` in linear time", () => {
    const value = `prose ${"!".repeat(20000)} x ${Array(5000).fill('"word"').join(" ")}`;
    const started = performance.now();
    expect(parse(`description: ${value} # c`).description).toBe(value);
    // The quadratic version took seconds here, the linear one a few milliseconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("bounds verbatim tag searches to each token ending in >", () => {
    const value = `prose ${"!a> ".repeat(40000)}"word"`;
    const started = performance.now();
    expect(parse(`description: ${value} # c`).description).toBe(value);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("reads a commented alias list as a list", () => {
    expect(parseFrontmatterAliases(parse("aliases: [foo, bar] # legacy").aliases)).toEqual([
      "foo",
      "bar",
    ]);
  });
});
