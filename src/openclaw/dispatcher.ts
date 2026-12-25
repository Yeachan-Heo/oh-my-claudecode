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

/** Shell quoting at `offset` of a command template: plain, inside double quotes, or inside single quotes. */
function quoteContextAt(template: string, offset: number): "plain" | "double" | "single" {
  let context: "plain" | "double" | "single" = "plain";
  for (let i = 0; i < offset; i++) {
    const c = template[i];
    if (context === "single") {
      if (c === "'") context = "plain";
    } else if (c === "\\") {
      i++;
    } else if (context === "double") {
      if (c === '"') context = "plain";
    } else if (c === "'") {
      context = "single";
    } else if (c === '"') {
      context = "double";
    }
  }
  return context;
}

/**
 * Whether `offset` lies where a value would be parsed again by a second shell: inside command substitution or
 * backticks, or after `eval`, `ssh` or `sh -c`.
 */
function isNestedShellContext(template: string, offset: number): boolean {
  return /\$\(|`|(?:^|[\s;&|(])(?:eval|ssh)(?=\s|$)|(?:^|[\s;&|(])(?:sh|bash|zsh|dash|ksh)(?=\s)[^;&|]*\s-\w*c/.test(
    template.slice(0, offset),
  );
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders. Each value travels in an OPENCLAW_VAR_<name>
 * environment variable and the command references it in quotes. A placeholder inside a nested shell is refused.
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

    // The command only references each value; the values themselves go in the environment below.
    const command = gatewayConfig.command.replace(
      /\{\{(\w+)\}\}/g,
      (match, key: string, offset: number) => {
        if (variables[key] === undefined) return match;
        if (isNestedShellContext(gatewayConfig.command, offset)) {
          throw new Error(`{{${key}}} sits in a nested shell (command substitution, backticks, eval, ssh or sh -c); refused`);
        }
        const ref = `\${${OPENCLAW_VAR_PREFIX}${key}}`;
        switch (quoteContextAt(gatewayConfig.command, offset)) {
          case "double":
            return ref;
          case "single":
            return `'"${ref}"'`;
          default:
            return `"${ref}"`;
        }
      },
    );

    const timeout = gatewayConfig.timeout ?? DEFAULT_TIMEOUT_MS;

    const payloadJson = payload ? JSON.stringify(payload) : variables.payloadJson;

    const variableEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(variables)) {
      if (value !== undefined) variableEnv[`${OPENCLAW_VAR_PREFIX}${key}`] = value;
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
