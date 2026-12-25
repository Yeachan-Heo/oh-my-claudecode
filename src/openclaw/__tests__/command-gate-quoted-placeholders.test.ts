import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { wakeCommandGateway } from "../dispatcher.js";

// Runs the real `sh` through wakeCommandGateway. Skipped on Windows (no sh).
const describeUnix = process.platform === "win32" ? describe.skip : describe;

const dir = mkdtempSync(join(tmpdir(), "omc-quoted-placeholders-"));
const marker = join(dir, "M");
const out = join(dir, "OUT");
const TOKEN = "tok-123";

// `<<<` is not POSIX: dash (the default sh on Debian) rejects it.
const shHasHereString = (() => {
  try {
    execFileSync("sh", ["-c", "cat <<< ok"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const shHasBash = (() => {
  try {
    execFileSync("sh", ["-c", "command -v bash"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const VALUES = [
  `x; touch ${marker}`,
  `$(touch ${marker})`,
  `\`touch ${marker}\``,
  `it's; touch ${marker}`,
  `"; touch ${marker}; "`,
  `line1\ntouch ${marker}`,
  "back\\slash",
  "wow!",
  "text",
  "* two  spaces",
  `a[$(touch ${marker})]`,
  "",
];

// Single-quote a value for a POSIX shell, as the expander does for a here-document body that is printed.
const quote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'";

interface Template {
  name: string;
  build: (outFile: string) => string;
  // Without `expected` the template only checks that the marker file was not created.
  expected?: (value: string) => string;
  requiresHereString?: boolean;
  requiresBash?: boolean;
}

const TEMPLATES: Template[] = [
  { name: "bare", build: (o) => `printf %s {{t}} > ${o}`, expected: (v) => v },
  { name: "double-quoted with text", build: (o) => `printf %s "a {{t}}" > ${o}`, expected: (v) => `a ${v}` },
  { name: "single-quoted with text", build: (o) => `printf %s 'a {{t}}' > ${o}`, expected: (v) => `a ${v}` },
  { name: "whole word single-quoted", build: (o) => `printf %s '{{t}}' > ${o}`, expected: (v) => v },
  { name: "double-quoted command substitution", build: (o) => `printf %s "$(printf %s {{t}})" > ${o}`, expected: (v) => v },
  { name: "backticks", build: (o) => `printf %s "\`printf %s {{t}}\`" > ${o}`, expected: (v) => v },
  { name: "sh -c double-quoted", build: (o) => `sh -c "printf %s {{t}} > ${o}"`, expected: (v) => v },
  { name: "sh -c single-quoted", build: (o) => `sh -c 'printf %s {{t}} > ${o}'`, expected: (v) => v },
  {
    name: "here-doc quoted delimiter",
    build: (o) => `cat <<'EOF' > ${o}\n{{t}}\nEOF`,
    expected: (v) => `${quote(v.replace(/\n/g, " "))}\n`,
  },
  {
    name: "here-doc unquoted delimiter",
    build: (o) => `cat <<EOF > ${o}\n{{t}}\nEOF`,
    expected: (v) => `${quote(v.replace(/\n/g, " "))}\n`,
  },
  {
    name: "comment with apostrophe before bare placeholder",
    build: (o) => `# don't\nprintf %s {{t}} > ${o}`,
    expected: (v) => v,
  },
  {
    name: "here-doc unquoted delimiter, apostrophe in body",
    build: (o) => `cat <<EOF > /dev/null\ndon't {{t}}\nEOF\nprintf %s {{t}} > ${o}`,
    expected: (v) => v,
  },
  {
    name: "here-doc quoted delimiter, apostrophe in body",
    build: (o) => `cat <<'EOF' > /dev/null\ndon't {{t}}\nEOF\nprintf %s {{t}} > ${o}`,
    expected: (v) => v,
  },
  {
    name: "two here-documents",
    build: (o) => `cat <<A > /dev/null; cat <<'B' > /dev/null\n{{t}} don't\nA\nbody's {{t}}\nB\nprintf %s {{t}} > ${o}`,
    expected: (v) => v,
  },
  {
    name: "here-string is not a here-document",
    build: (o) => `cat <<< x; printf %s {{t}} > ${o}`,
    expected: (v) => v,
    requiresHereString: true,
  },
  {
    name: "curl-like Authorization and JSON payload",
    build: (o) => `printf '%s %s' "Bearer $TOKEN" {{payloadJson}} > ${o}`,
    expected: (v) => `Bearer ${TOKEN} ${JSON.stringify({ text: v })}`,
  },
  { name: "case in $( )", build: (o) => `printf %s "$(case x in x) printf %s {{t}};; esac)" > ${o}`, expected: (v) => v },
  { name: "shift in arithmetic", build: (o) => `: $((1<<2))\nprintf %s "{{t}}" > ${o}`, expected: (v) => v },
  { name: "bare after shift", build: (o) => `: $((1<<2))\nprintf %s {{t}} > ${o}`, expected: (v) => v },
  { name: "sq word before ;", build: (o) => `printf %s '{{t}}'>${o};:`, expected: (v) => v },
  { name: "json in sq", build: (o) => `printf %s '{"text":"{{t}}"}' > ${o}`, expected: (v) => `{"text":"${v}"}` },
  { name: "--opt=''", build: (o) => `printf %s --opt='{{t}}' > ${o}`, expected: (v) => `--opt=${v}` },
  // Not checked: the value is the default word of `${V:-...}` inside double quotes, so the
  // expansion of that word, not only the value, decides what is printed.
  { name: "default in dq", build: (o) => `printf %s "\${V:-"{{t}}"}" > ${o}` },
  // Not checked: the value is the default word of `${V:-...}`, so the expansion of that word
  // decides what is printed.
  { name: "default bare", build: (o) => `printf %s "\${V:-{{t}}}" > ${o}` },
  // Not checked: the placeholder sits inside `$'...'`, where the template's own backslash
  // escapes (`\'`) change the printed text.
  { name: "ansi c", build: (o) => `printf %s $'don\\'t {{t}}' > ${o}` },
  // Not checked: the `$'\''` word before the placeholder uses the same backslash escapes, so the
  // printed text is not asserted.
  { name: "after ansi c", build: (o) => `: $'\\''; printf %s "{{t}}" > ${o}` },
  { name: "escaped space hash", build: (o) => `printf %s a\\ #b "{{t}}" > ${o}`, expected: (v) => `a #b${v}` },
  { name: "$( ) in here-doc", build: (o) => `cat <<EOF > ${o}\n$( printf %s "{{t}}" )\nEOF`, expected: (v) => `${v}\n` },
  { name: "backslash before", build: (o) => `printf %s \\{{t}} > ${o}`, expected: (v) => v },
  { name: "hash after )", build: (o) => `(:)# it's\nprintf %s {{t}} > ${o}`, expected: (v) => v },
  { name: "comment in $( )", build: (o) => `printf %s "$(: # it's )\nprintf %s {{t}})" > ${o}`, expected: (v) => v },
  {
    name: "<<-",
    build: (o) => `cat <<-EOF > ${o}\n\t{{t}}\n\tEOF`,
    expected: (v) => `${quote(v.replace(/\n/g, " "))}\n`,
  },
  {
    name: "here-doc in $( )",
    build: (o) => `printf %s "$(cat <<EOF\nit's {{t}}\nEOF\n)" > ${o}`,
    expected: (v) => `it's ${quote(v.replace(/\n/g, " "))}`,
  },
  { name: "two in one dq", build: (o) => `printf %s "{{t}}-{{t}}" > ${o}`, expected: (v) => `${v}-${v}` },
  { name: "sh -c inner dq", build: (o) => `sh -c 'printf %s "{{t}}"' > ${o}`, expected: (v) => v },
  {
    name: "sh here-doc quoted",
    build: (o) => `sh <<'EOF'\nprintf %s {{t}} > ${o}\nEOF`,
    expected: (v) => v.replace(/\n/g, " "),
  },
  {
    name: "sh here-doc unquoted",
    build: (o) => `sh <<EOF\nprintf %s {{t}} > ${o}\nEOF`,
    expected: (v) => v.replace(/\n/g, " "),
  },
  {
    name: "here-doc piped to sh",
    build: (o) => `cat <<'EOF' | sh\nprintf %s {{t}} > ${o}\nEOF`,
    expected: (v) => v.replace(/\n/g, " "),
  },
  { name: "bare $( ) in here-doc", build: (o) => `cat <<EOF > ${o}\n$(printf %s {{t}})\nEOF`, expected: (v) => `${v}\n` },
  {
    name: "backslash in here-doc",
    build: (o) => `cat <<EOF > ${o}\nC:\\{{t}}\nEOF`,
    expected: (v) => `C:\\${quote(v.replace(/\n/g, " "))}\n`,
  },
  { name: "eval elsewhere", build: (o) => `eval "$(true)" && printf %s {{t}} > ${o}`, expected: (v) => v },
  { name: "sh -c positional bare", build: (o) => `sh -c 'printf %s "$1"' _ {{t}} > ${o}`, expected: (v) => v },
  { name: "sh -c positional dq", build: (o) => `sh -c 'printf %s "$1"' _ "{{t}}" > ${o}`, expected: (v) => v },
  { name: "env -i sh -c", build: (o) => `env -i sh -c 'printf %s {{t}}' > ${o}`, expected: (v) => v },
  { name: "sh -c inner sq", build: (o) => `sh -c "printf %s 'a {{t}}'" > ${o}`, expected: (v) => `a ${v}` },
  {
    name: "sh -c dq inner escaped dq",
    build: (o) => `sh -c "printf %s \\"a {{t}}\\"" > ${o}`,
    expected: (v) => `a ${v}`,
  },
  // Not checked: `{{cmd}}` is not a key this test passes, so the placeholder stays as written and
  // no value reaches the output; only the no-run check applies.
  { name: "sh -c bare word", build: (o) => `sh -c {{cmd}} > ${o}` },
  { name: "eval sq", build: (o) => `eval 'printf %s "{{t}}"' > ${o}`, expected: (v) => v },
  {
    name: "bash -lc inner bare",
    build: (o) => `bash -lc 'printf %s {{t}}' > ${o}`,
    expected: (v) => v,
    requiresBash: true,
  },
  { name: "sh -c outer dq inner bare", build: (o) => `sh -c "printf %s {{t}}" > ${o}`, expected: (v) => v },
  { name: "eval", build: (o) => `eval printf %s {{t}} > ${o}`, expected: (v) => v },
  // Not checked: inside `$(( ))` the placeholder is left unchanged, so no value reaches the output.
  { name: "arith", build: (o) => `printf %s $(({{t}})) > ${o}` },
  // Not checked: inside `$(( ))` the placeholder is left unchanged, so no value reaches the output.
  { name: "arith dq", build: (o) => `printf %s "$(( 1 + {{t}} ))" > ${o}` },
  // Not checked: the value `text` equals the here-document delimiter, and this template only
  // checks that no marker file is created for it.
  { name: "quoted doc line equal", build: (o) => `cat <<'text' > ${o}\n{{t}}\ntext` },
  // Not checked: `~` expands to the home directory of the machine running the test, so the
  // printed text is not fixed.
  { name: "tilde path", build: (o) => `printf %s ~/{{t}} > ${o}` },
];

describeUnix("wakeCommandGateway with placeholders inside quotes", () => {
  let previousToken: string | undefined;

  beforeEach(() => {
    previousToken = process.env.TOKEN;
    process.env.TOKEN = TOKEN;
  });

  afterAll(() => {
    if (previousToken === undefined) delete process.env.TOKEN;
    else process.env.TOKEN = previousToken;
    rmSync(dir, { recursive: true, force: true });
  });

  for (const template of TEMPLATES) {
    const skip =
      (template.requiresHereString && !shHasHereString) || (template.requiresBash && !shHasBash);
    const testIt = skip ? it.skip : it;

    testIt(
      template.name,
      async () => {
        for (const value of VALUES) {
          const label = JSON.stringify(value);
          rmSync(marker, { force: true });
          rmSync(out, { force: true });

          const result = await wakeCommandGateway(
            "gw",
            { type: "command", command: template.build(out) },
            { t: value, payloadJson: JSON.stringify({ text: value }) },
          );

          expect(existsSync(marker), label).toBe(false);
          if (template.expected) {
            expect(result, label).toEqual({ gateway: "gw", success: true });
            expect(readFileSync(out, "utf8"), label).toBe(template.expected(value));
          }
        }
      },
      30_000,
    );
  }
});
