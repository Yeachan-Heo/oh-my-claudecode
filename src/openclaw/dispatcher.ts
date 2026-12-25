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

/** Command words that start a further shell, a remote command or an eval. */
const NESTED_SHELL_WORDS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ssh", "eval", "su", "cmd", "powershell", "pwsh"]);

/** Code interpreters: refused only when a code option comes before the placeholder. */
const CODE_INTERPRETERS = new Set(["python", "python3", "node", "perl", "ruby", "php"]);

/** Code options of those interpreters: -c, -e, -r, clusters such as -pe, and --eval. */
const CODE_OPTION = /^(?:-[a-z]*[cer][a-z]*|--eval)$/;

/** Quoting at a point of a command template. */
type ShellQuote = "plain" | "double" | "single";

/** A `$( )`, `( )` or backtick construct that is still open at the scanned point. */
interface ShellFrame {
  quote: ShellQuote;
  segmentStart: number;
  closer: ")" | "`";
}

/**
 * Scan a command template up to `offset`. Returns the quoting at that point and the text of the command segment it
 * sits in. Segments end at `;`, `&`, `|`, a newline and parentheses outside quotes. `$( )` and backticks open a
 * construct with its own quoting and segment, so a value inside them is not judged by the quotes around them.
 */
function scanTemplate(template: string, offset: number): { quote: ShellQuote; segment: string } {
  const stack: ShellFrame[] = [];
  let quote: ShellQuote = "plain";
  let segmentStart = 0;
  const enter = (closer: ")" | "`", nextStart: number): void => {
    stack.push({ quote, segmentStart, closer });
    quote = "plain";
    segmentStart = nextStart;
  };
  for (let i = 0; i < offset; i++) {
    const c = template[i];
    if (quote === "single") {
      if (c === "'") quote = "plain";
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === '"') {
      quote = quote === "double" ? "plain" : "double";
      continue;
    }
    if (quote === "plain" && c === "'") {
      quote = "single";
      continue;
    }
    const top = stack[stack.length - 1];
    if (c === "$" && template[i + 1] === "(") {
      enter(")", i + 2);
      i++;
      continue;
    }
    if (c === "`") {
      if (top?.closer === "`") {
        stack.pop();
        quote = top.quote;
        segmentStart = top.segmentStart;
      } else {
        enter("`", i + 1);
      }
      continue;
    }
    if (quote !== "plain") continue;
    if (c === "(") {
      enter(")", i + 1);
      continue;
    }
    if (c === ")" && top?.closer === ")") {
      stack.pop();
      quote = top.quote;
      segmentStart = top.segmentStart;
      continue;
    }
    if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")") segmentStart = i + 1;
  }
  return { quote, segment: template.slice(segmentStart, offset) };
}

/** Name of a command word: its last path component, without quotes, backslashes and a `.exe` suffix. */
function commandName(word: string): string {
  const last = word.split(/[\\/]/).pop() ?? "";
  return last.replace(/["'\\]/g, "").replace(/\.exe$/i, "").toLowerCase();
}

/**
 * The command word that refuses a placeholder after it in the same segment: a nested shell, or an interpreter with a
 * code option before the placeholder. Returns undefined when the placeholder may be passed as data.
 */
/** Command words of a segment: whitespace separates them outside quotes, and the quotes themselves are removed. */
function commandWords(segment: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: string | null = null;
  for (const c of segment) {
    if (quote !== null) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (/\s/.test(c)) {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word !== "") words.push(word);
  return words.map(commandName);
}

function refusingCommand(segment: string): string | undefined {
  const words = commandWords(segment);
  for (let i = 0; i < words.length; i++) {
    if (NESTED_SHELL_WORDS.has(words[i])) return words[i];
    if (CODE_INTERPRETERS.has(words[i]) && words.slice(i + 1).some((w) => CODE_OPTION.test(w))) return words[i];
  }
  return undefined;
}

/** Whether `offset` lies in the body of a here-document (`<<`, not `<<<`) that starts before it. */
function inHereDocBody(template: string, offset: number): boolean {
  const operator = /(?<!<)<<(?!<)(-?)[ \t]*(["']?)([A-Za-z_]\w*)\2/g;
  let m: RegExpExecArray | null;
  while ((m = operator.exec(template)) !== null) {
    const bodyStart = template.indexOf("\n", (m.index ?? 0) + m[0].length) + 1;
    if (bodyStart === 0 || bodyStart > offset) continue;
    const name = m[3];
    const stripTabs = m[1] === "-";
    let bodyEnd = template.length;
    for (let pos = bodyStart; pos <= template.length; ) {
      const eol = template.indexOf("\n", pos);
      const line = template.slice(pos, eol === -1 ? template.length : eol);
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === name) {
        bodyEnd = pos;
        break;
      }
      if (eol === -1) break;
      pos = eol + 1;
    }
    if (offset < bodyEnd) return true;
  }
  return false;
}

function refusalMessage(key: string, where: string): string {
  return `Refused {{${key}}} ${where}: the value would be parsed again by a shell. Read it from the environment instead, as $OPENCLAW_VAR_${key} inside the command (for example sh -c 'printf "%s" "$OPENCLAW_VAR_${key}"').`;
}

/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * The command template supports {{variable}} placeholders. Each value travels in an OPENCLAW_VAR_<name>
 * environment variable and the command references it in quotes. A placeholder after a nested shell, remote or code
 * interpreter word in its segment is refused, see refusingCommand.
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
        const { quote, segment } = scanTemplate(gatewayConfig.command, offset);
        const refusing = refusingCommand(segment);
        if (refusing !== undefined) throw new Error(refusalMessage(key, `after "${refusing}" in the same command`));
        const ref = `\${${OPENCLAW_VAR_PREFIX}${key}}`;
        if (inHereDocBody(gatewayConfig.command, offset)) throw new Error(refusalMessage(key, "inside a here-document body"));
        switch (quote) {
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
