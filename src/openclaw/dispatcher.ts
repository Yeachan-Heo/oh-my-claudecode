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

/** Quoting at a point of a command template. */
type ShellQuote = "plain" | "double" | "single";

/**
 * A `#` starts a comment at the start of the template or after a separator (space, tab, newline, `; | & ( ) < >`),
 * unless that separator is escaped by a backslash.
 */
function startsComment(template: string, i: number): boolean {
  return i === 0 || (/[ \t\n;|&()<>]/.test(template[i - 1]) && template[i - 2] !== "\\");
}

/**
 * Quoting in effect at `offset`. `$( )` and backticks start plain quoting and restore the outer quoting when they
 * close. A comment is plain: nothing in it runs.
 */
function quoteAt(template: string, offset: number): ShellQuote {
  const outer: { quote: ShellQuote; closer: ")" | "`" }[] = [];
  let quote: ShellQuote = "plain";
  for (let i = 0; i < offset; i++) {
    const c = template[i];
    if (quote === "single") {
      if (c === "'") quote = "plain";
    } else if (c === "\\") {
      i++;
    } else if (c === "'" && quote === "plain") {
      quote = "single";
    } else if (c === '"') {
      quote = quote === "double" ? "plain" : "double";
    } else if (c === "$" && template[i + 1] === "$") {
      i++;
    } else if (c === "$" && template[i + 1] === "(") {
      outer.push({ quote, closer: ")" });
      quote = "plain";
      i++;
    } else if (c === "`") {
      const top = outer[outer.length - 1];
      if (top?.closer === "`") {
        outer.pop();
        quote = top.quote;
      } else {
        outer.push({ quote, closer: "`" });
        quote = "plain";
      }
    } else if (c === "#" && quote === "plain" && startsComment(template, i)) {
      while (i + 1 < offset && template[i + 1] !== "\n") i++;
    } else if (c === "(" && quote === "plain") {
      outer.push({ quote, closer: ")" });
    } else if (c === ")" && quote === "plain" && outer[outer.length - 1]?.closer === ")") {
      quote = outer.pop()?.quote ?? "plain";
    }
  }
  return quote;
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders:
 * - Outside quotes, a placeholder becomes `"${OPENCLAW_VAR_<name>}"`. The shell expands the variable and does not read
 *   its text as code, so the program gets the whole value as one argument, unchanged. A backslash right before the
 *   placeholder is dropped, since it would escape the opening quote.
 * - Inside double or single quotes the value is cleaned: only letters, combining marks, digits, space and
 *   `. , : _ / @ + = - ? !` are kept, an apostrophe becomes U+2019 and every other character becomes a space. Inside
 *   double quotes the cleaned value is quoted after an even number of apostrophes; inside single quotes it is written
 *   bare.
 * - In a template with arithmetic (`((` or `$[`), where the shell reads a variable's value as an expression, a
 *   placeholder outside quotes is the cleaned value in single quotes.
 *
 * The raw value, without NUL bytes, is set in OPENCLAW_VAR_<name> for every placeholder. A command that reads its
 * argument again as shell or interpreter code (`sh -c` with the value as its script, `eval`, `ssh host`, a pipe into a
 * shell, a here-document read by a shell, an interpreter's code option) runs the value; such a command must not take
 * a placeholder. Commands that evaluate a value as arithmetic outside `((` and `$[` (`let`, `[[ ... -eq ... ]]`,
 * `declare -i`) are not covered by the arithmetic rule and must not take a placeholder either.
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
    const arithmetic = /\(\(|\$\[/.test(template);
    const command = template.replace(/(\\?)\{\{(\w+)\}\}/g, (match, backslash: string, key: string, offset: number) => {
      const value = variables[key];
      if (value === undefined) return match;
      const start = offset + backslash.length;
      const quote = quoteAt(template, start);
      const literal = value.replace(/[^\p{L}\p{M}\p{N} .,:_/@+=?!-]/gu, (ch) => (ch === "'" ? "\u2019" : " "));
      if (quote === "plain") {
        // An odd run of backslashes ending at the placeholder escapes its opening quote, so the backslash is dropped.
        let run = 0;
        for (let j = offset; j >= 0 && template[j] === "\\"; j--) run++;
        const prefix = run % 2 === 1 ? "" : backslash;
        return prefix + (arithmetic ? `'${literal}'` : `"\${${OPENCLAW_VAR_PREFIX}${key}}"`);
      }
      if (quote === "single") return backslash + literal;
      const apostrophes = template.slice(template.lastIndexOf('"', start - 1) + 1, start).split("'").length - 1;
      return backslash + (apostrophes % 2 === 0 ? `'${literal}'` : literal);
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
