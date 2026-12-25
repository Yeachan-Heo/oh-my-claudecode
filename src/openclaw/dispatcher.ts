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
 * Matches a command template that the shell may read a second time as code. A command word counts at the start,
 * after whitespace, or after one of `/ \ " ' ` ( ; | &`; it may carry a `.exe` suffix; case is ignored.
 * - a shell (sh, bash, ..., fish) unless a script file follows it;
 * - ssh, eval, su, sudo, doas, runuser, xargs, watch, flock, parallel, tmux, screen, osascript, awk, gawk, mawk, cmd;
 * - powershell and pwsh unless `-File` follows them;
 * - python (any version), node, nodejs, deno, bun, perl, ruby, php with a code option (-c, -e, -r, -p, --eval, eval,
 *   also clustered);
 * - `$SHELL`, a here-document (`<<`, not `<<<`) and arithmetic `$((`.
 * One match anywhere in the template switches every placeholder of that template to the literal form.
 */
const SECOND_READ_TEMPLATE =
  /(?:^|[\s\\/"'`(;|&])(?:(?:ssh|eval|su|sudo|doas|runuser|xargs|watch|flock|parallel|tmux|screen|osascript|awk|gawk|mawk|cmd)(?:\.exe)?(?![\w.-])|(?:sh|bash|zsh|dash|ash|ksh|csh|tcsh|fish)(?:\.exe)?(?![\w.-])(?![ \t]+[^\s<;&|()-])|(?:powershell|pwsh)(?:\.exe)?(?![\w.-])(?![ \t]+-file(?![\w.-]))|(?:python[\d.]*|nodejs|node|deno|bun|perl|ruby|php)(?:\.exe)?(?![\w.-])(?=[^\n]*?(?:[ \t]-[a-z]*[cerp][a-z]*\b|[ \t]--eval\b|[ \t]eval\b)))|\$\{?SHELL\b|(?<!<)<<(?!<)|\$\(\(/i;

/** Characters that survive in a value written into a template that is read a second time. Every other one becomes a space. */
const UNSAFE_CODE_CHARS = /[^\p{L}\p{N} .,:_/@+=-]/gu;

/** Quoting at a point of a command template. */
type ShellQuote = "plain" | "double" | "single";

/**
 * Quoting in effect at `offset`. `$( )` and backticks start plain quoting and restore the outer quoting when they
 * close, so a placeholder inside them is judged by the quoting the shell gives it.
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
 * The command template supports {{variable}} placeholders. The raw value of each one is set in an OPENCLAW_VAR_<name>
 * environment variable. A template the shell may read a second time as code (see SECOND_READ_TEMPLATE) gets the value
 * cleaned of every unsafe character and written literally. Any other template gets a reference to the variable,
 * quoted to match the placeholder's position.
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
    const readTwice = SECOND_READ_TEMPLATE.test(template);
    const command = template.replace(/\{\{(\w+)\}\}/g, (match, key: string, offset: number) => {
      const value = variables[key];
      if (value === undefined) return match;
      const quote = quoteAt(template, offset);
      if (readTwice) {
        const literal = value.replace(UNSAFE_CODE_CHARS, " ");
        return quote === "plain" ? `'${literal}'` : literal;
      }
      const ref = `\${${OPENCLAW_VAR_PREFIX}${key}}`;
      switch (quote) {
        case "double":
          return ref;
        case "single":
          return `'"${ref}"'`;
        default:
          return `"${ref}"`;
      }
    });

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
