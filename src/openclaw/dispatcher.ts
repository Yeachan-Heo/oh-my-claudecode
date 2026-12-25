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

const PLACEHOLDER = /\{\{(\w+)\}\}/y;
const VALUE_ENV_PREFIX = "OPENCLAW_VALUE_";
/** Commands that read their arguments a second time as shell code. */
const SECOND_SHELL = /(?:^|[\s;|&(`/])(?:eval|ssh|(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-\w*c)(?=\s)/;

/** The text before the script argument of `sh -c` and `eval`. That script runs with the same environment. */
const SCRIPT_ARGUMENT = /(?:^|[\s;|&(`/])(?:eval|(?:ba|z|da|k)?sh\s+(?:-\S+\s+)*-\w*c)\s+$/;

/** Quoting around the current position of the template: '...', "...", `...`, $( ... ) and $(( ... )). */
type TemplateLayer = { kind: "sq" | "dq" | "bt" } | { kind: "cmd" | "arith"; depth: number };

/** A here-document whose body starts after the next newline outside quotes. */
interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

/** `<<` or `<<-` with its delimiter word. `<<<` is a here-string and does not match. */
const HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s;&|<>()'"`\\]+))/y;

/**
 * Turn the {{name}} placeholders of a command template into references to
 * environment variables and return the command with those variables.
 *
 * The shell does not read the result of a variable expansion as code, so a
 * value cannot run as a command wherever its placeholder stands. The scan of
 * the quotes only decides how to write the reference so that the value arrives
 * as one argument, without a change. Placeholders without a value, and
 * placeholders inside $(( ... )), are left as they are.
 */
function expandCommandTemplate(
  template: string,
  variables: Record<string, string | undefined>,
): { command: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  // Text that a second shell reads again (sh -c "... {{name}}", ssh host ...) gets the value quoted once more.
  const secondShell = SECOND_SHELL.test(template);
  const layers: TemplateLayer[] = [];
  const pending: PendingHeredoc[] = [];
  let out = "";
  let i = 0;

  const valueAt = (index: number): { length: number; text: string; name: string } | null => {
    PLACEHOLDER.lastIndex = index;
    const match = PLACEHOLDER.exec(template);
    const value = match ? variables[match[1]] : undefined;
    if (!match || value === undefined) return null;
    return { length: match[0].length, text: value.replace(/\u0000/g, ""), name: `${VALUE_ENV_PREFIX}${match[1]}` };
  };
  const reference = (value: { text: string; name: string }): string => {
    const name = secondShell ? `${value.name}_QUOTED` : value.name;
    env[name] = secondShell ? shellEscapeArg(value.text) : value.text;
    return `\${${name}}`;
  };

  // Copies a here-document body. The shell expands nothing in the body of a quoted delimiter, so there the value itself is written:
  // without line breaks, and never as a line equal to the delimiter, it cannot end the body.
  const copyHeredocBody = (doc: PendingHeredoc): void => {
    while (i < template.length) {
      const newline = template.indexOf("\n", i);
      const end = newline === -1 ? template.length : newline;
      const strip = (line: string): string => (doc.stripTabs ? line.replace(/^\t+/, "") : line);
      const last = strip(template.slice(i, end)) === doc.delimiter;
      let line = "";
      while (i < end) {
        const value = last ? null : valueAt(i);
        if (value) {
          line += doc.quoted ? value.text.replace(/[\r\n]+/g, " ") : reference(value);
          i += value.length;
        } else {
          line += template[i++];
        }
      }
      if (!last && strip(line) === doc.delimiter) line += " ";
      out += line + (newline === -1 ? "" : "\n");
      i = end + 1;
      if (last) return;
    }
  };
  const hasEnd = (doc: PendingHeredoc, from: number): boolean =>
    template.slice(from).split("\n").slice(1).some((line) => (doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter);

  while (i < template.length) {
    const c = template[i];
    const top = layers[layers.length - 1];
    const inCode = top === undefined || top.kind === "cmd" || top.kind === "bt";

    const value = top?.kind === "arith" ? null : valueAt(i);
    if (value) {
      const ref = reference(value);
      out += top?.kind === "sq" ? `'"${ref}"'` : top?.kind === "dq" ? ref : `"${ref}"`;
      i += value.length;
      continue;
    }
    if (top?.kind === "sq") {
      if (c === "'") layers.pop();
      out += c;
      i++;
      continue;
    }
    if (c === "\\") {
      // A backslash in front of a placeholder is dropped: it would escape the quote of the reference.
      if (valueAt(i + 1)) {
        i++;
      } else {
        out += template.slice(i, i + 2);
        i += 2;
      }
      continue;
    }
    if (inCode && top?.kind !== "bt" && c === "#" && (i === 0 || /[\s;&|()]/.test(template[i - 1]))) {
      const newline = template.indexOf("\n", i);
      const end = newline === -1 ? template.length : newline;
      out += template.slice(i, end);
      i = end;
      continue;
    }
    if (inCode && c === "<" && template[i - 1] !== "<") {
      HEREDOC.lastIndex = i;
      const match = HEREDOC.exec(template);
      const doc = match && {
        delimiter: match[2] ?? match[3] ?? match[5],
        stripTabs: match[1] === "-",
        quoted: match[5] === undefined || match[4] !== "",
      };
      if (match && doc && hasEnd(doc, i)) {
        pending.push(doc);
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    if (inCode && c === "\n" && pending.length > 0) {
      out += c;
      i++;
      for (const doc of pending.splice(0)) copyHeredocBody(doc);
      continue;
    }
    if (c === "$" && template[i + 1] === "(") {
      const arith = template[i + 2] === "(";
      layers.push(arith ? { kind: "arith", depth: 2 } : { kind: "cmd", depth: 1 });
      out += arith ? "$((" : "$(";
      i += arith ? 3 : 2;
      continue;
    }

    if (c === '"' && top?.kind !== "arith") {
      if (top?.kind === "dq") layers.pop();
      else layers.push({ kind: "dq" });
    } else if (c === "`") {
      if (top?.kind === "bt") layers.pop();
      else layers.push({ kind: "bt" });
    } else if (c === "'" && inCode) {
      const close = template.indexOf("'", i + 1);
      if (close !== -1 && SCRIPT_ARGUMENT.test(out.slice(-200))) {
        // The single-quoted script of sh -c or eval expands the references itself.
        const script = expandCommandTemplate(template.slice(i + 1, close), variables);
        Object.assign(env, script.env);
        out += `'${script.command}'`;
        i = close + 1;
        continue;
      }
      layers.push({ kind: "sq" });
    } else if (top?.kind === "cmd" || top?.kind === "arith") {
      if (c === "(") top.depth++;
      else if (c === ")" && --top.depth === 0) layers.pop();
    }
    out += c;
    i++;
  }
  return { command: out, env };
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
 * The command template supports {{variable}} placeholders. Each value reaches
 * the shell in an environment variable, so it cannot run as a command.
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

    const { command, env: valueEnv } = expandCommandTemplate(gatewayConfig.command, variables);

    const timeout = gatewayConfig.timeout ?? DEFAULT_TIMEOUT_MS;

    const payloadJson = payload ? JSON.stringify(payload) : variables.payloadJson;

    await execFileAsync("sh", ["-c", command], {
      timeout,
      env: {
        ...process.env,
        ...valueEnv,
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
