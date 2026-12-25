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

/** Whether the text after `prefix` is outside quotes: `prefix` has an even number of `'` and of `"`. */
function isOutsideQuotes(prefix: string): boolean {
  return (prefix.split("'").length - 1) % 2 === 0 && (prefix.split('"').length - 1) % 2 === 0;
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
 * The command template supports {{variable}} placeholders:
 * - In a template with no `$`, backtick, backslash, `<<`, `#`, parentheses or braces outside placeholders, a
 *   placeholder that is a whole word outside quotes, or the whole content of "..." or '...', gets the exact value as
 *   one shell word (shellEscapeArg). The enclosing quotes are replaced by that word.
 * - Every other placeholder gets the cleaned value (see `cleanValue`) wrapped in apostrophes, unless the placeholder
 *   already has them on both sides, so it is one word outside quotes; inside "..." the apostrophes stay visible.
 *   A cleaned value cannot start a command, expansion, comment or quote.
 * - A placeholder right after a backslash refuses the template before the command runs; the error names
 *   "$OPENCLAW_VAR_<name>" as the way to pass the exact value.
 *   Use "$OPENCLAW_VAR_<name>" where the exact value is needed in another position.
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
    for (const [, key] of template.matchAll(/\\\{\{(\w+)\}\}/g)) {
      if (variables[key] !== undefined) {
        return {
          gateway: gatewayName,
          success: false,
          error: `Placeholder {{${key}}} follows a backslash; use "$OPENCLAW_VAR_${key}" instead`,
        };
      }
    }
    const simple = isSimpleTemplate(template);
    const command = template.replace(
      /(["']?)\{\{(\w+)\}\}(["']?)/g,
      (match, open: string, key: string, close: string, offset: number) => {
        const value = variables[key];
        if (value === undefined) return match;
        const end = offset + match.length;
        const wholeWord =
          (offset === 0 || /\s/.test(template[offset - 1])) && (end === template.length || /\s/.test(template[end]));
        if (simple && open === close && wholeWord && isOutsideQuotes(template.slice(0, offset))) {
          return shellEscapeArg(value);
        }
        const cleaned = cleanValue(value);
        // Every other placeholder gets the cleaned value in apostrophes, so it is one word outside quotes. Apostrophes
        // already on both sides of the placeholder are not doubled.
        if (open === "'" && close === "'") return open + cleaned + close;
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
