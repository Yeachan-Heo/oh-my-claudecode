/**
 * OpenClaw Gateway Dispatcher
 *
 * Sends instruction payloads to OpenClaw gateways via HTTP or CLI command.
 * All calls are non-blocking with timeouts. Failures are swallowed
 * to avoid blocking hooks.
 */

import type {
  OpenClawCommandGatewayConfig,
  OpenClawGatewayConfig,
  OpenClawHttpGatewayConfig,
  OpenClawPayload,
  OpenClawResult,
} from "./types.js";

/** Default per-request timeout */
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Validate gateway URL. Must be HTTPS, except localhost/127.0.0.1
 * which allows HTTP for local development.
 */
function validateGatewayUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Interpolate template variables in an instruction string.
 *
 * Supported variables (from hook context):
 * - {{projectName}} - basename of project directory
 * - {{projectPath}} - full project directory path
 * - {{sessionId}} - session identifier
 * - {{toolName}} - tool name (pre/post-tool-use events)
 * - {{prompt}} - prompt text (keyword-detector event)
 * - {{contextSummary}} - context summary (session-end event)
 * - {{question}} - question text (ask-user-question event)
 * - {{timestamp}} - ISO timestamp
 * - {{event}} - hook event name
 * - {{signalKind}} / {{signalName}} / {{signalPhase}} / {{signalRouteKey}}
 * - {{signalPriority}} / {{signalSummary}}
 * - {{testRunner}} / {{prUrl}} / {{command}}
 * - {{payloadJson}} - full normalized payload JSON for native command gateways
 *
 * Unresolved variables are left as-is (not replaced with empty string).
 */
export function interpolateInstruction(
  template: string,
  variables: Record<string, string | undefined>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    return variables[key] ?? match;
  });
}

/**
 * Type guard: is this gateway config a command gateway?
 */
export function isCommandGateway(
  config: OpenClawGatewayConfig,
): config is OpenClawCommandGatewayConfig {
  return (config as OpenClawCommandGatewayConfig).type === "command";
}

/**
 * Shell-escape a string for safe embedding in a shell command.
 * Uses single-quote wrapping with internal quote escaping.
 * Follows the sanitizeForTmux pattern from tmux-detector.ts.
 */
export function shellEscapeArg(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Wake an HTTP-type OpenClaw gateway with the given payload.
 */
export async function wakeGateway(
  gatewayName: string,
  gatewayConfig: OpenClawHttpGatewayConfig,
  payload: OpenClawPayload,
): Promise<OpenClawResult> {
  if (!validateGatewayUrl(gatewayConfig.url)) {
    return {
      gateway: gatewayName,
      success: false,
      error: "Invalid URL (HTTPS required)",
    };
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...gatewayConfig.headers,
    };

    const timeout = gatewayConfig.timeout ?? DEFAULT_TIMEOUT_MS;

    const response = await fetch(gatewayConfig.url, {
      method: gatewayConfig.method || "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });

    if (!response.ok) {
      return {
        gateway: gatewayName,
        success: false,
        error: `HTTP ${response.status}`,
        statusCode: response.status,
      };
    }

    return { gateway: gatewayName, success: true, statusCode: response.status };
  } catch (error) {
    return {
      gateway: gatewayName,
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/** Name prefix of the environment variables that carry command-gateway placeholder values. */
const OPENCLAW_VAR_PREFIX = "OPENCLAW_VAR_";

/** Quoting in effect at a point of a command template, as far as the scan can tell. */
type Quote = "plain" | "double" | "single";

/**
 * How a placeholder's value is written at its position in a command template:
 * - `plain`: outside quotes; the value is one shell argument (`shellEscapeArg`).
 * - `double` / `single`: directly inside `"..."` or `'...'`; the value is cleaned (see `cleanValue`).
 * - `heredocQuoted`: in the body of a here-document with a quoted delimiter, which the shell does not expand; the value
 *   is shell-escaped, and cleaned first when it has a newline, so it cannot end the here-document.
 * - `exposed`: the shell reads the text again in a context that cannot be read exactly (backticks, arithmetic
 *   expansion, the body of a here-document with an unquoted delimiter, after an odd number of backslashes): only the
 *   cleaned value, in single quotes, is safe there.
 */
type ShellQuote = Quote | "heredocQuoted" | "exposed";

/** A here-document operator whose body has not started yet. */
type PendingHeredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };

/**
 * An open context of the template scan: a `$( )` or `$(( ))`, a backtick pair, or a `case` statement (which ends at
 * `esac`, so the `)` that closes its patterns does not close the enclosing substitution). `quote` is the quoting to
 * restore when the context closes.
 */
type OpenContext = { quote: Quote; closer: ")" | "`" | "esac"; arithmetic?: boolean };

/** Number of consecutive backslashes that end at `end` (inclusive). */
function backslashRun(template: string, end: number): number {
  let run = 0;
  for (let j = end; j >= 0 && template[j] === "\\"; j--) run++;
  return run;
}

/** Index after any line continuations (a backslash before a newline) that start at `i`. */
function skipLineContinuations(template: string, i: number): number {
  while (template[i] === "\\" && template[i + 1] === "\n") i += 2;
  return i;
}

/** Whether `keyword` stands alone as a word at `i`. */
function isKeywordAt(template: string, i: number, keyword: string): boolean {
  return (
    template.startsWith(keyword, i) &&
    !/\w/.test(template.charAt(i - 1)) &&
    !/\w/.test(template.charAt(i + keyword.length))
  );
}

/**
 * The here-document operator whose text starts at `j`, just after `<<`: an optional `-`, blanks, then the delimiter
 * word (quoted with `'` or `"`, or a bare word that may start with a backslash). `end` is the index after the word.
 */
function heredocOperator(template: string, j: number): { doc: PendingHeredoc; end: number } | null {
  let k = j;
  const stripTabs = template[k] === "-";
  if (stripTabs) k++;
  while (template[k] === " " || template[k] === "\t") k++;
  const word = /^(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&()<>'"\\]+))/.exec(template.slice(k));
  const delimiter = word?.[1] ?? word?.[2] ?? word?.[3];
  if (!word || !delimiter) return null;
  return { doc: { delimiter, stripTabs, quoted: /^['"\\]/.test(word[0]) }, end: k + word[0].length };
}

/**
 * Index of the newline that ends the terminator line of `doc`, searching from `from` (the start of the body). A body
 * without a terminator line, or a terminator line that ends the template, ends at the template end.
 */
function heredocBodyEnd(template: string, from: number, doc: PendingHeredoc): number {
  for (let pos = from; ; ) {
    let eol = template.indexOf("\n", pos);
    if (eol === -1) eol = template.length;
    const line = doc.stripTabs ? template.slice(pos, eol).replace(/^\t+/, "") : template.slice(pos, eol);
    if (line === doc.delimiter || eol === template.length) return eol;
    pos = eol + 1;
  }
}

/**
 * A `#` starts a comment at the start of the template or after a separator (space, tab, newline, `; | & ( ) < >`),
 * unless that separator is escaped by a backslash.
 */
function startsComment(template: string, i: number): boolean {
  if (i === 0) return true;
  return /[ \t\n;|&()<>]/.test(template[i - 1]) && backslashRun(template, i - 2) % 2 === 0;
}

/**
 * Shell quoting at `offset` of the template, as `ShellQuote`. The scan reads the literal template text only.
 * `$( )`, `$(( ))`, and backticks open a context; a `#` comment is plain text up to its newline, where pending
 * here-document bodies begin and are skipped.
 */
function quoteAt(template: string, offset: number): ShellQuote {
  const outer: OpenContext[] = [];
  let quote: Quote = "plain";
  let pending: PendingHeredoc[] = [];
  for (let i = 0; i < offset; i++) {
    const c = template[i];
    if (quote === "single") {
      if (c === "'") quote = "plain";
    } else if (c === "\\") {
      i++;
    } else if (c === "\n" && quote === "plain" && pending.length > 0) {
      let from = i + 1;
      let end = i;
      for (const doc of pending) {
        end = heredocBodyEnd(template, from, doc);
        if (offset <= end) return doc.quoted ? "heredocQuoted" : "exposed";
        from = end + 1;
      }
      pending = [];
      i = end;
    } else if (c === "'" && quote === "plain") {
      quote = "single";
    } else if (c === '"') {
      quote = quote === "double" ? "plain" : "double";
    } else if (c === "$" && template[i + 1] === "$") {
      i++;
    } else if (c === "$" && template[i + 1] === "(") {
      // `$((` opens arithmetic; its `(` is then read as an ordinary group, so `))` closes both.
      outer.push({ quote, closer: ")", arithmetic: template[i + 2] === "(" });
      quote = "plain";
    } else if (c === "`") {
      const top = outer[outer.length - 1];
      if (top?.closer === "`") {
        outer.pop();
        quote = top.quote;
      } else {
        outer.push({ quote, closer: "`" });
        quote = "plain";
      }
    } else if (c === "<" && quote === "plain") {
      const second = skipLineContinuations(template, i + 1);
      if (template[second] === "<") {
        const operator = skipLineContinuations(template, second + 1);
        if (template[operator] === "<") {
          i = operator; // here-string `<<<`, no body
        } else {
          const found = heredocOperator(template, operator);
          if (found) {
            pending.push(found.doc);
            i = found.end - 1;
          } else {
            i = second;
          }
        }
      }
    } else if (c === "#" && quote === "plain" && startsComment(template, i)) {
      while (i + 1 < offset && template[i + 1] !== "\n") i++;
    } else if (c === "(" && quote === "plain") {
      outer.push({ quote, closer: ")" });
    } else if (c === ")" && quote === "plain" && outer[outer.length - 1]?.closer === ")") {
      quote = outer.pop()?.quote ?? "plain";
    } else if (c === "c" && quote === "plain" && isKeywordAt(template, i, "case")) {
      outer.push({ quote, closer: "esac" });
      i += 3;
    } else if (c === "e" && quote === "plain" && outer[outer.length - 1]?.closer === "esac" && isKeywordAt(template, i, "esac")) {
      quote = outer.pop()?.quote ?? "plain";
      i += 3;
    }
  }
  if (quote !== "plain") return quote;
  const exposed = backslashRun(template, offset - 1) % 2 === 1 || outer.some((o) => o.arithmetic || o.closer === "`");
  return exposed ? "exposed" : "plain";
}

/**
 * Keep only letters, combining marks, digits, space and `. , : _ / @ + = - ? !`; an apostrophe becomes U+2019 and every
 * other character becomes a space. Text without control characters passes unchanged.
 */
function cleanValue(value: string): string {
  return value.replace(/[^\p{L}\p{M}\p{N} .,:_/@+=?!-]/gu, (ch) => (ch === "'" ? "\u2019" : " "));
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders. The shell position of each placeholder decides how its
 * value is written (see `ShellQuote`):
 * - Outside quotes, and in the body of a here-document with a quoted delimiter, the whole value is one shell
 *   argument (shellEscapeArg). A value with a newline is cleaned first in a here-document body.
 * - Directly inside double quotes "..." or single quotes '...' the value is cleaned (see `cleanValue`).
 * - In backticks, in arithmetic expansion, in the body of a here-document with an unquoted delimiter, and after an
 *   odd number of backslashes, the value is cleaned and written in single quotes.
 * - Where a command reads the value as code, or the shell position is not as described above, use
 *   "$OPENCLAW_VAR_<name>" instead.
 *
 * The raw value, without NUL bytes, is set in OPENCLAW_VAR_<name> for every placeholder. A command that reads its
 * argument again as shell or interpreter code (`sh -c` with the value as its script, `eval`, `ssh host`, a pipe into a
 * shell, a here-document read by a shell, an interpreter's code option) runs the value; such a command must not take
 * a placeholder.
 */
export async function wakeCommandGateway(
  gatewayName: string,
  gatewayConfig: OpenClawCommandGatewayConfig,
  variables: Record<string, string | undefined>,
  payload?: OpenClawPayload,
): Promise<OpenClawResult> {
  try {
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const execFileAsync = promisify(execFile);

    const template = gatewayConfig.command;
    const command = template.replace(/\{\{(\w+)\}\}/g, (match, key: string, offset: number) => {
      const value = variables[key];
      if (value === undefined) return match;
      const quote = quoteAt(template, offset);
      if (quote === "plain") return shellEscapeArg(value);
      if (quote === "heredocQuoted") return shellEscapeArg(value.includes("\n") ? cleanValue(value) : value);
      const literal = cleanValue(value);
      if (quote === "exposed") return `'${literal}'`;
      if (quote === "single") return `'"${literal}"'`;
      const apostrophes = template.slice(template.lastIndexOf('"', offset - 1) + 1, offset).split("'").length - 1;
      return apostrophes % 2 === 0 ? `'${literal}'` : literal;
    });

    const timeout = gatewayConfig.timeout ?? DEFAULT_TIMEOUT_MS;

    const payloadJson = payload ? JSON.stringify(payload) : variables.payloadJson;

    const variableEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(variables)) {
      if (value !== undefined) variableEnv[`${OPENCLAW_VAR_PREFIX}${key}`] = value.replace(/\0/g, "");
    }

    await execFileAsync("sh", ["-c", command], {
      timeout,
      env: {
        ...process.env,
        ...variableEnv,
        ...(payloadJson ? { OPENCLAW_PAYLOAD_JSON: payloadJson } : {}),
        ...(variables.signalRouteKey ? { OPENCLAW_SIGNAL_ROUTE_KEY: variables.signalRouteKey } : {}),
        ...(variables.signalPhase ? { OPENCLAW_SIGNAL_PHASE: variables.signalPhase } : {}),
        ...(variables.signalKind ? { OPENCLAW_SIGNAL_KIND: variables.signalKind } : {}),
      },
    });

    return { gateway: gatewayName, success: true };
  } catch (error) {
    return {
      gateway: gatewayName,
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
