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

/**
 * A value made only of these characters is inserted as it is. Every other value
 * is shell-escaped and inserted as one word. The first character cannot be `-`,
 * so a value is never read as an option. `@` is excluded because curl reads
 * `@file` as the content of a file.
 */
const PLAIN_VALUE = /^[A-Za-z0-9_./:][A-Za-z0-9_./:-]*$/;

/** Matches one {{key}} placeholder at the scanner position. */
const PLACEHOLDER_AT = /\{\{\w+\}\}/y;

/**
 * Refuse a command template that places a {{key}} placeholder anywhere but as a plain
 * unquoted word. OMC quotes the value itself, so a placeholder inside quotes, after a
 * backslash, inside a comment, or after a substitution, backtick or here-doc marker lets
 * the shell parse the inserted text differently. Once a construct this scanner does not
 * model appears, every later placeholder is refused.
 */
function assertUnquotedPlaceholders(template: string): void {
  let quote: string | null = null;
  let escaped = false;
  let comment = false;
  let unmodeled = false;
  let prev = "";
  for (let i = 0; i < template.length; i++) {
    PLACEHOLDER_AT.lastIndex = i;
    const placeholder = PLACEHOLDER_AT.exec(template);
    if (placeholder) {
      if (unmodeled || quote !== null || escaped || comment || /[\\'"`${]/.test(prev)) {
        const key = placeholder[0].slice(2, -2);
        throw new Error(
          `Placeholder {{${key}}} sits inside quotes or another shell construct in the command template; it must be unquoted, because OMC quotes the value itself.`,
        );
      }
      i += placeholder[0].length - 1;
      prev = "}";
      continue;
    }
    const c = template[i];
    const next = template[i + 1];
    if (escaped) {
      escaped = false;
    } else if (comment) {
      if (c === "\n") comment = false;
    } else if (c === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote === "'") {
      if (c === "'") quote = null;
    } else {
      if ((c === "$" && (next === "(" || next === "{")) || c === "`" || (c === "<" && next === "<")) {
        unmodeled = true;
      }
      if (quote === '"') {
        if (c === '"') quote = null;
      } else if (c === "'" || c === '"') {
        quote = c;
      } else if (c === "#" && (prev === "" || /[\s;&|()]/.test(prev))) {
        comment = true;
      }
    }
    prev = c;
  }
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders, which must be unquoted
 * (see assertUnquotedPlaceholders). A value made only of plain characters is inserted
 * as it is; any other value is shell-escaped (see PLAIN_VALUE).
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

    assertUnquotedPlaceholders(gatewayConfig.command);

    // Interpolate variables with shell escaping
    const command = gatewayConfig.command.replace(
      /\{\{(\w+)\}\}/g,
      (match, key: string) => {
        const value = variables[key];
        if (value === undefined) return match;
        return PLAIN_VALUE.test(value) ? value : shellEscapeArg(value);
      },
    );

    const timeout = gatewayConfig.timeout ?? DEFAULT_TIMEOUT_MS;

    const payloadJson = payload ? JSON.stringify(payload) : variables.payloadJson;

    await execFileAsync("sh", ["-c", command], {
      timeout,
      env: {
        ...process.env,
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
