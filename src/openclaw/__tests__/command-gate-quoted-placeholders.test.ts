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

// Single-quote a value the way the shell reads it back: 'x' with ' -> '\''
function quote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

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
];

interface Template {
  name: string;
  build: (outFile: string) => string;
  expected: (value: string) => string;
  requiresHereString?: boolean;
}

const TEMPLATES: Template[] = [
  {
    name: "bare",
    build: (o) => `printf %s {{t}} > ${o}`,
    expected: (v) => v,
  },
  {
    name: "double-quoted with text",
    build: (o) => `printf %s "a {{t}}" > ${o}`,
    expected: (v) => `a ${quote(v)}`,
  },
  {
    name: "single-quoted with text",
    build: (o) => `printf %s 'a {{t}}' > ${o}`,
    expected: (v) => `a ${quote(v)}`,
  },
  {
    name: "whole word single-quoted",
    build: (o) => `printf %s '{{t}}' > ${o}`,
    expected: (v) => v,
  },
  {
    name: "double-quoted command substitution",
    build: (o) => `printf %s "$(printf %s {{t}})" > ${o}`,
    expected: (v) => v,
  },
  {
    name: "backticks",
    build: (o) => `printf %s "\`printf %s {{t}}\`" > ${o}`,
    expected: (v) => v,
  },
  {
    name: "sh -c double-quoted",
    build: (o) => `sh -c "printf %s {{t}} > ${o}"`,
    expected: (v) => v,
  },
  {
    name: "sh -c single-quoted",
    build: (o) => `sh -c 'printf %s {{t}} > ${o}'`,
    expected: (v) => v,
  },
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
    for (const value of VALUES) {
      const testIt = template.requiresHereString && !shHasHereString ? it.skip : it;
      testIt(`${template.name}: ${JSON.stringify(value)}`, async () => {
        rmSync(marker, { force: true });
        rmSync(out, { force: true });

        const result = await wakeCommandGateway(
          "gw",
          { type: "command", command: template.build(out) },
          { t: value, payloadJson: JSON.stringify({ text: value }) },
        );

        expect(result).toEqual({ gateway: "gw", success: true });
        expect(existsSync(marker)).toBe(false);
        expect(readFileSync(out, "utf8")).toBe(template.expected(value));
      });
    }
  }
});
