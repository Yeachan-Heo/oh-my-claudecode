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

/** Quoting context a placeholder can sit in, outermost layer first. */
type TemplateLayer =
  | { kind: "sq" }
  | { kind: "dq" }
  | { kind: "bt" }
  | { kind: "cmd"; depth: number };

const PLACEHOLDER = /\{\{(\w+)\}\}/y;
const WHOLE_WORD_PLACEHOLDER = /'\{\{(\w+)\}\}'(?=\s|$)/y;

/**
 * Escape an already shell-escaped value for the quoting layers around its
 * placeholder, innermost layer first. The body of $( ... ) is parsed as a
 * command, so double-quote escaping does not apply to text inside it.
 */
function escapeForLayers(text: string, layers: readonly TemplateLayer[]): string {
  let out = text;
  let insideCmd = false;
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer.kind === "cmd") {
      insideCmd = true;
    } else if (layer.kind === "sq") {
      out = out.replace(/'/g, "'\\''");
    } else if (layer.kind === "dq") {
      if (!insideCmd) out = out.replace(/[\\"$`]/g, "\\$&");
    } else {
      const pattern = i > 0 && layers[i - 1].kind === "dq" ? /[\\"$`]/g : /[\\$`]/g;
      out = out.replace(pattern, "\\$&");
    }
  }
  return out;
}

/**
 * Find the first here-document: where its body starts and whether its
 * delimiter is unquoted (expansions active in the body).
 */
function findHeredoc(template: string): { bodyStart: number; unquoted: boolean } | null {
  const op = template.indexOf("<<");
  if (op === -1) return null;
  const bodyStart = template.indexOf("\n", op + 2);
  if (bodyStart === -1) return null;
  const quoted = /^<<-?[ \t]*['"\\]/.test(template.slice(op));
  return { bodyStart, unquoted: !quoted };
}

/**
 * Interpolate {{name}} placeholders into a command template. Each value is
 * escaped for the quoting layers its placeholder sits in, so the template may
 * quote a placeholder in any way and the value stays a literal argument.
 * Placeholders without a value are left as-is.
 */
function expandCommandTemplate(template: string, variables: Record<string, string | undefined>): string {
  const heredoc = findHeredoc(template);
  const layers: TemplateLayer[] = [];
  let out = "";
  let i = 0;

  // Value as inserted at template index `index`, before shell escaping.
  const prepare = (value: string, index: number): string => {
    let v = value.replace(/\u0000/g, "");
    if (heredoc && index > heredoc.bodyStart) {
      v = v.replace(/\n/g, " ");
      if (heredoc.unquoted) v = v.replace(/[\\$`]/g, "\\$&");
    }
    return v;
  };

  while (i < template.length) {
    const c = template[i];
    const top = layers[layers.length - 1] as TemplateLayer | undefined;

    PLACEHOLDER.lastIndex = i;
    const placeholder = PLACEHOLDER.exec(template);
    if (placeholder) {
      const value = variables[placeholder[1]];
      out +=
        value === undefined
          ? placeholder[0]
          : escapeForLayers(shellEscapeArg(prepare(value, i)), layers);
      i += placeholder[0].length;
      continue;
    }

    if (top?.kind === "sq") {
      if (c === "'") layers.pop();
      out += c;
      i++;
      continue;
    }

    // A placeholder that is the whole word, in single quotes, becomes exactly the value.
    if (c === "'" && layers.every((layer) => layer.kind === "cmd") && (i === 0 || /\s/.test(template[i - 1]))) {
      WHOLE_WORD_PLACEHOLDER.lastIndex = i;
      const word = WHOLE_WORD_PLACEHOLDER.exec(template);
      const value = word ? variables[word[1]] : undefined;
      if (word && value !== undefined) {
        out += shellEscapeArg(prepare(value, i));
        i += word[0].length;
        continue;
      }
    }

    if (c === "\\") {
      // Outside single quotes a backslash escapes the next character.
      PLACEHOLDER.lastIndex = i + 1;
      if (PLACEHOLDER.exec(template)) {
        out += c;
        i++;
      } else {
        out += template.slice(i, i + 2);
        i += 2;
      }
      continue;
    }

    if (c === "$" && template[i + 1] === "(") {
      layers.push({ kind: "cmd", depth: 1 });
      out += "$(";
      i += 2;
      continue;
    }

    if (top?.kind === "dq") {
      if (c === '"') layers.pop();
      else if (c === "`") layers.push({ kind: "bt" });
    } else if (top?.kind === "bt") {
      if (c === "`") layers.pop();
      else if (c === "'") layers.push({ kind: "sq" });
      else if (c === '"') layers.push({ kind: "dq" });
    } else if (c === "'") {
      layers.push({ kind: "sq" });
    } else if (c === '"') {
      layers.push({ kind: "dq" });
    } else if (c === "`") {
      layers.push({ kind: "bt" });
    } else if (top?.kind === "cmd") {
      if (c === "(") top.depth++;
      else if (c === ")" && --top.depth === 0) layers.pop();
    }
    out += c;
    i++;
  }
  return out;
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
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders. Each variable
 * value is escaped for the quoting context its placeholder sits in before
 * interpolation to prevent injection.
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

    const command = expandCommandTemplate(gatewayConfig.command, variables);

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
