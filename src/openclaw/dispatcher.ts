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

/**
 * Whether a command template has no `$`, backtick, backslash, `<<`, `#`, parentheses or braces outside `{{name}}`
 * placeholders. Only such a template gets exact placeholder values.
 */
function isSimpleTemplate(template: string): boolean {
  return !/[$`\\#(){}]|<</.test(template.replace(/\{\{\w+\}\}/g, ""));
}

/**
 * Quote state after `prefix`: "" outside quotes, "'" inside '...', '"' inside "...". Only used for a simple template,
 * which has no backslash, so no quote is escaped.
 */
function quoteStateAfter(prefix: string): string {
  let q = "";
  for (const c of prefix) {
    if (q) {
      if (c === q) q = "";
    } else if (c === "'" || c === '"') {
      q = c;
    }
  }
  return q;
}

/**
 * Keep only letters, digits, space and `_ . , : / @ % + = -`; every other character becomes a space. Leading hyphens
 * (after any spaces) are removed, so the value cannot be read as an option. The result contains no quote, `$`,
 * backtick, backslash, `#`, parenthesis, brace or `<`, so it is safe at any position of a command template.
 */
function cleanValue(value: string): string {
  return value.replace(/[^\p{L}\p{N} _.,:/@%+=-]/gu, " ").replace(/^(?: *-+)+/, "");
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders. A template is simple when it has no `$`, backtick,
 * backslash, `<<`, `#`, parentheses or braces outside placeholders.
 * - Simple template, placeholder outside quotes as a whole word, or as the whole content of "..." or '...': the exact
 *   value as one shell word (shellEscapeArg); the enclosing quotes are replaced by that word.
 * - Simple template, placeholder inside '...' or "..." with other text: the cleaned value (see `cleanValue`) with no
 *   added apostrophes; the enclosing quotes keep it one word.
 * - Simple template, placeholder outside quotes but not a whole word: the cleaned value in apostrophes.
 * - Complex template: the cleaned value with every space, `,` and `=` replaced by `_`, with no apostrophes, so it is one
 *   word at every position. A template containing `((` accepts only a value of digits.
 * - A placeholder right after a backslash, or a value refused by the `((` rule, refuses the gateway before the command
 *   runs; the error names "$OPENCLAW_VAR_<name>" as the way to pass the exact value.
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
    const refuse = (key: string): OpenClawResult => ({
      gateway: gatewayName,
      success: false,
      error: `Placeholder {{${key}}} cannot be placed here safely; use "$OPENCLAW_VAR_${key}" instead`,
    });
    for (const [, key] of template.matchAll(/\\\{\{(\w+)\}\}/g)) {
      if (variables[key] !== undefined) return refuse(key);
    }
    if (template.includes("((")) {
      for (const [, key] of template.matchAll(/\{\{(\w+)\}\}/g)) {
        const value = variables[key];
        if (value !== undefined && !/^[0-9]+$/.test(value)) return refuse(key);
      }
    }
    const simple = isSimpleTemplate(template);
    const command = template.replace(
      /(["']?)\{\{(\w+)\}\}(["']?)/g,
      (match, open: string, key: string, close: string, offset: number) => {
        const value = variables[key];
        if (value === undefined) return match;
        const cleaned = cleanValue(value);
        if (!simple) {
          // An empty cleaned value becomes `_`, so the argument does not vanish from the command.
          const word = cleaned.replace(/[ ,=]/g, "_");
          return open + (word === "" ? "_" : word) + close;
        }
        const end = offset + match.length;
        const wholeWord =
          (offset === 0 || /\s/.test(template[offset - 1])) && (end === template.length || /\s/.test(template[end]));
        if (open === close && wholeWord && quoteStateAfter(template.slice(0, offset)) === "") {
          return shellEscapeArg(value);
        }
        // Inside '...' or "..." the cleaned value stays one word without added apostrophes.
        if (quoteStateAfter(template.slice(0, offset + open.length)) !== "") return open + cleaned + close;
        return `${open}'${cleaned}'${close}`;
      },
    );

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
