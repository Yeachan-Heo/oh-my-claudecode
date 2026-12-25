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
/**
 * A command, anywhere in a simple command, whose arguments are read a second time as shell code.
 * `tmux` counts only for the subcommands that run a command; `send-keys` types its arguments.
 */
const SECOND_SHELL_COMMAND = /(?:^|[\s;&|(`{!])(?:eval|ssh|su|runuser|trap|watch|parallel|tmux\b.*?\s(?:new-session|new-window|split-window|run-shell|respawn-pane))\s/;
/** Text that ends in the script argument of `sh -c`, or in the here-string of a shell. */
const SCRIPT_ARGUMENT = /(?:^|[\s;&|(`{!])(?:(?:ba|z|da|k)?sh|\$\{?SHELL\}?)\s+(?:\S+\s+)*?(?:-\w*c|<<<)\s*$/;
/** Commands whose arguments are plain data: a placeholder there may be a raw variable when the output goes nowhere. */
const PLAIN_COMMANDS = new Set(["echo", "printf", "curl", "notify-send", "jq", "logger", "tmux", "cat", "tee"]);
/** A pipe into a shell or xargs, or a here-string, reads the output as code. */
const READ_AS_CODE = /\|\s*(?:\S*\/)?(?:(?:ba|z|da|k)?sh|xargs)\b|<<</;

/** The name of the simple command that starts `text`, without its path, assignments or keywords. */
function commandName(text: string): string {
  const match = /^\s*(?:(?:then|do|else|elif|if|while|until|!|\{|[A-Za-z_]\w*=\S*)\s+)*(\S+)/.exec(text);
  return match ? match[1].replace(/^.*\//, "") : "";
}

/** Quoting around the current position of the template: '...', "...", `...`, $( ... ) and $(( ... )). */
type TemplateLayer = { kind: "sq" | "dq"; script: string | null } | { kind: "bt" } | { kind: "cmd" | "arith"; depth: number; start: number; saved: number };

/** A here-document whose body starts after the next newline outside quotes. */
interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

/** `<<` or `<<-` with its delimiter word. `<<<` is a here-string and does not match. */
const HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s;&|<>()'"`\\]+))/y;

/** Escape a value for the place it takes in a script that a second shell reads. `before` is the script up to that place. */
function escapeForScript(value: string, before: string): { suffix: string; text: string } {
  let open = "";
  for (let i = 0; i < before.length; i++) {
    const c = before[i];
    if (c === "\\" && open !== "'") i++;
    else if (open) open = c === open ? "" : open;
    else if (c === "'" || c === '"') open = c;
  }
  if (open === '"') return { suffix: "_DQ", text: value.replace(/[\\$`"]/g, "\\$&") };
  if (open === "'") return { suffix: "_SQ", text: value.replace(/'/g, "'\\''") };
  return { suffix: "_QUOTED", text: shellEscapeArg(value) };
}

/**
 * Turn the {{name}} placeholders of a command template into references to
 * environment variables and return the command with those variables.
 *
 * The default is the quoted form: the value is shell-escaped, so any shell that
 * reads it sees one word and nothing runs. A raw reference to the environment
 * variable (OPENCLAW_VALUE_<name>) is used only for a plain command whose output
 * does not reach a shell. Text that a second shell reads again (the script of
 * `sh -c`, the arguments of `ssh`, `su`, `eval` or `trap`, a here-string) gets
 * the value escaped for the quotes of that text. A here-document body gets it
 * shell-escaped, because the body can be a script. Placeholders without a
 * value, and placeholders inside $(( ... )), are left as they are.
 */
function expandCommandTemplate(
  template: string,
  variables: Record<string, string | undefined>,
): { command: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const layers: TemplateLayer[] = [];
  const pending: PendingHeredoc[] = [];
  let out = "";
  let i = 0;
  let segment = 0; // start of the current simple command in the template
  let escapedEnd = -1; // position after the last escaped character

  const valueAt = (index: number): { length: number; text: string; name: string } | null => {
    PLACEHOLDER.lastIndex = index;
    const match = PLACEHOLDER.exec(template);
    const value = match ? variables[match[1]] : undefined;
    if (!match || value === undefined) return null;
    return { length: match[0].length, text: value.replace(/\u0000/g, ""), name: `${VALUE_ENV_PREFIX}${match[1]}` };
  };
  const reference = (name: string, text: string): string => {
    env[name] = text;
    return `\${${name}}`;
  };
  const quoted = (value: { text: string; name: string }): string =>
    reference(`${value.name}_QUOTED`, shellEscapeArg(value.text));
  const inScript = (value: { text: string; name: string }, before: string): string => {
    const { suffix, text } = escapeForScript(value.text, before);
    return reference(value.name + suffix, text);
  };

  // Copies a here-document body. Line breaks in a value become spaces, so a value cannot end the body.
  const copyHeredocBody = (doc: PendingHeredoc): void => {
    let depth = 0; // open $( in the body of an unquoted delimiter
    let backtick = false;
    let open = ""; // the open quote inside $( ) or backticks of the body
    while (i < template.length) {
      const newline = template.indexOf("\n", i);
      const end = newline === -1 ? template.length : newline;
      const line = template.slice(i, end);
      const last = (doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter;
      while (i < end) {
        const value = last ? null : valueAt(i);
        const c = template[i];
        if (value) {
          const text = value.text.replace(/[\r\n]+/g, " ");
          if (doc.quoted) out += shellEscapeArg(text);
          else if (depth > 0 || backtick) {
            const ref = reference(value.name, value.text);
            out += open === '"' ? ref : open === "'" ? `'"${ref}"'` : `"${ref}"`;
          } else out += reference(`${value.name}_LINE`, shellEscapeArg(text));
          i += value.length;
          continue;
        }
        if (!doc.quoted && c === "\\" && i + 1 < end) {
          // A backslash in front of a placeholder is doubled: it would escape the reference.
          out += valueAt(i + 1) ? "\\\\" : template.slice(i, i + 2);
          i += valueAt(i + 1) ? 1 : 2;
          continue;
        }
        if ((depth > 0 || backtick) && (c === '"' || c === "'")) open = open === "" ? c : open === c ? "" : open;
        else if (open !== "") {
          // Quoted text inside the substitution.
        } else if (c === "`") backtick = !backtick;
        else if (c === "(" && (depth > 0 || template[i - 1] === "$")) depth++;
        else if (c === ")" && depth > 0) depth--;
        out += c;
        i++;
      }
      if (newline !== -1) out += "\n";
      i = end + 1;
      if (last) return;
    }
  };
  const hasEnd = (doc: PendingHeredoc, from: number): boolean =>
    template.slice(from).split("\n").slice(1).some((line) => (doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter);
  // The `)` of a case pattern does not close $( ... ).
  const inCase = (start: number): boolean => {
    const text = template.slice(start, i);
    return (text.match(/(?:^|[\s;&|(])case\s/g) ?? []).length > (text.match(/(?:^|[\s;&|])esac\b/g) ?? []).length;
  };

  while (i < template.length) {
    const c = template[i];
    const top = layers[layers.length - 1];
    const inCode = top === undefined || top.kind === "cmd" || top.kind === "bt";

    const value = top?.kind === "arith" ? null : valueAt(i);
    if (value) {
      const before = template.slice(segment, i);
      const plain = PLAIN_COMMANDS.has(commandName(before)) && !READ_AS_CODE.test(template.slice(i));
      if (top?.kind === "sq" || top?.kind === "dq") {
        // In a script the value is escaped for the quotes of that script. Elsewhere it is raw only for a plain command.
        const ref = top.script !== null ? inScript(value, top.script) : plain ? reference(value.name, value.text) : quoted(value);
        if (top.script !== null) top.script += "x";
        out += top.kind === "sq" ? `'"${ref}"'` : ref;
      } else if (SECOND_SHELL_COMMAND.test(before) || SCRIPT_ARGUMENT.test(before)) {
        out += `"${inScript(value, "")}"`;
      } else if (plain) {
        out += `"${reference(value.name, value.text)}"`;
      } else if (READ_AS_CODE.test(template.slice(i))) {
        out += `"${quoted(value)}"`;
      } else {
        out += shellEscapeArg(value.text);
      }
      i += value.length;
      continue;
    }
    if (top?.kind === "sq") {
      if (c === "'") layers.pop();
      else if (top.script !== null) top.script += c;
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
        if (top?.kind === "dq" && top.script !== null) top.script += /[\\$`"]/.test(template[i + 1] ?? "") ? template[i + 1] : template.slice(i, i + 2);
        i += 2;
        escapedEnd = i;
      }
      continue;
    }
    if (inCode && top?.kind !== "bt" && c === "#" && (i === 0 || (/[\s;&|()]/.test(template[i - 1]) && escapedEnd !== i))) {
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
      segment = i;
      continue;
    }
    if (c === "$" && template[i + 1] === "(") {
      const arith = template[i + 2] === "(";
      out += arith ? "$((" : "$(";
      i += arith ? 3 : 2;
      layers.push(arith ? { kind: "arith", depth: 2, start: i, saved: segment } : { kind: "cmd", depth: 1, start: i, saved: segment });
      if (!arith) segment = i;
      continue;
    }

    if ((c === '"' || c === "'") && inCode) {
      const before = template.slice(segment, i);
      layers.push({ kind: c === '"' ? "dq" : "sq", script: SECOND_SHELL_COMMAND.test(before) || SCRIPT_ARGUMENT.test(before) ? "" : null });
    } else if (c === '"' && top?.kind === "dq") {
      layers.pop();
    } else if (c === "`") {
      if (top?.kind === "bt") layers.pop();
      else {
        layers.push({ kind: "bt" });
        segment = i + 1;
      }
    } else if (top?.kind === "dq") {
      if (top.script !== null) top.script += c;
    } else if (top?.kind === "cmd" || top?.kind === "arith") {
      if (c === "(") top.depth++;
      else if (c === ")" && !(top.kind === "cmd" && top.depth === 1 && inCase(top.start)) && --top.depth === 0) {
        // The command that contains the substitution continues after its `)`.
        segment = top.saved;
        layers.pop();
      }
    }
    if (inCode && /[;|&\n(]/.test(c)) segment = i + 1;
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
 * The command template supports {{variable}} placeholders. Each value is written
 * for the place it takes in the template; see expandCommandTemplate.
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
