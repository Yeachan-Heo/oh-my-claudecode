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
 * placeholder, innermost layer first. The body of $( ... ) and of a backquote
 * pair is parsed as a command of its own, so the escaping of double quotes
 * around it does not apply to text inside it.
 */
function escapeForLayers(text: string, layers: readonly TemplateLayer[]): string {
  let out = text;
  let insideSubstitution = false;
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (layer.kind === "cmd") {
      insideSubstitution = true;
    } else if (layer.kind === "sq") {
      out = out.replace(/'/g, "'\\''");
    } else if (layer.kind === "dq") {
      if (!insideSubstitution) out = out.replace(/[\\"$`]/g, "\\$&");
    } else {
      const pattern = i > 0 && layers[i - 1].kind === "dq" ? /[\\"$`]/g : /[\\$`]/g;
      out = out.replace(pattern, "\\$&");
      insideSubstitution = true;
    }
  }
  return out;
}

/** Where an inserted value lands: plain code, a comment, or a here-document body. */
type ValueRegion = "code" | "comment" | "body-quoted" | "body-unquoted";

/** A here-document whose body starts after the next newline outside quotes. */
interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  unquoted: boolean;
}

/** Characters that end a here-document delimiter word. */
const HEREDOC_WORD_END = /[\s;&|<>()]/;

/**
 * Read the delimiter word of a here-document starting at `start`, just after
 * `<<` or `<<-`. Returns the name with quotes removed, whether any part was
 * quoted, and the index after the word; null when there is no word.
 */
function readHeredocWord(
  template: string,
  start: number,
): { name: string; quoted: boolean; end: number } | null {
  let name = "";
  let quoted = false;
  let k = start;
  while (k < template.length && !HEREDOC_WORD_END.test(template[k])) {
    const ch = template[k];
    if (ch === "'" || ch === '"') {
      const close = template.indexOf(ch, k + 1);
      if (close === -1) return null;
      name += template.slice(k + 1, close);
      quoted = true;
      k = close + 1;
    } else if (ch === "\\" && k + 1 < template.length) {
      name += template[k + 1];
      quoted = true;
      k += 2;
    } else {
      name += ch;
      k++;
    }
  }
  return name === "" ? null : { name, quoted, end: k };
}

/** Adjust a decoded value for the region it is inserted into. */
function prepareValue(value: string, region: ValueRegion): string {
  const v = value.replace(/\u0000/g, "");
  if (region === "code") return v;
  if (region === "comment") return v.replace(/[\r\n]/g, " ");
  const flat = v.replace(/\n/g, " ");
  return region === "body-quoted" ? flat : flat.replace(/[\\$`]/g, "\\$&");
}

/** Shell-escape a placeholder value for its region and the quoting layers around it. */
function insertValue(value: string, region: ValueRegion, layers: readonly TemplateLayer[]): string {
  return escapeForLayers(shellEscapeArg(prepareValue(value, region)), layers);
}

/** Copy template[from, to) with every set placeholder replaced by its value. */
function copyWithPlaceholders(
  template: string,
  from: number,
  to: number,
  variables: Record<string, string | undefined>,
  region: ValueRegion,
  layers: readonly TemplateLayer[],
): string {
  let out = "";
  let i = from;
  while (i < to) {
    PLACEHOLDER.lastIndex = i;
    const placeholder = PLACEHOLDER.exec(template);
    if (placeholder) {
      const value = variables[placeholder[1]];
      out += value === undefined ? placeholder[0] : insertValue(value, region, layers);
      i += placeholder[0].length;
    } else {
      out += template[i];
      i++;
    }
  }
  return out;
}

/**
 * Copy a here-document body that starts at `from`, through its delimiter line.
 * Returns the copied text and the index after the delimiter line.
 */
function copyHeredocBody(
  template: string,
  from: number,
  doc: PendingHeredoc,
  variables: Record<string, string | undefined>,
  layers: readonly TemplateLayer[],
): { text: string; next: number } {
  const region: ValueRegion = doc.unquoted ? "body-unquoted" : "body-quoted";
  let text = "";
  let i = from;
  while (i < template.length) {
    const nl = template.indexOf("\n", i);
    const end = nl === -1 ? template.length : nl;
    const next = nl === -1 ? template.length : nl + 1;
    const line = template.slice(i, end);
    const newline = nl === -1 ? "" : "\n";
    if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) {
      return { text: text + line + newline, next };
    }
    text += copyWithPlaceholders(template, i, end, variables, region, layers) + newline;
    i = next;
  }
  return { text, next: template.length };
}

/**
 * Interpolate {{name}} placeholders into a command template. Each value is
 * escaped for the quoting layers its placeholder sits in, so the template may
 * quote a placeholder in any way and the value stays a literal argument.
 * Placeholders without a value are left as-is.
 */
function expandCommandTemplate(template: string, variables: Record<string, string | undefined>): string {
  const layers: TemplateLayer[] = [];
  const pending: PendingHeredoc[] = [];
  let out = "";
  let i = 0;

  while (i < template.length) {
    const c = template[i];
    const top = layers[layers.length - 1] as TemplateLayer | undefined;

    PLACEHOLDER.lastIndex = i;
    const placeholder = PLACEHOLDER.exec(template);
    if (placeholder) {
      const value = variables[placeholder[1]];
      out += value === undefined ? placeholder[0] : insertValue(value, "code", layers);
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
        out += insertValue(value, "code", layers);
        i += word[0].length;
        continue;
      }
    }

    // A comment runs to the end of the line and changes no quoting layer. Backquotes
    // are excluded: the shell finds the closing backquote before it parses comments.
    if (c === "#" && (top === undefined || top.kind === "cmd") && (i === 0 || /[\s;&|(]/.test(template[i - 1]))) {
      const nl = template.indexOf("\n", i);
      const end = nl === -1 ? template.length : nl;
      out += copyWithPlaceholders(template, i, end, variables, "comment", layers);
      i = end;
      continue;
    }

    // `<<` and `<<-` outside double quotes and comments start a here-document whose
    // body begins after the next newline. `<<<` is a here-string, not a here-document.
    if (c === "<" && top?.kind !== "dq" && template.startsWith("<<", i)) {
      if (template.startsWith("<<<", i)) {
        out += "<<<";
        i += 3;
        continue;
      }
      const stripTabs = template[i + 2] === "-";
      let j = i + (stripTabs ? 3 : 2);
      while (template[j] === " " || template[j] === "\t") j++;
      const word = readHeredocWord(template, j);
      if (word) {
        pending.push({ delimiter: word.name, stripTabs, unquoted: !word.quoted });
        out += template.slice(i, word.end);
        i = word.end;
        continue;
      }
    }

    if (c === "\n" && top?.kind !== "dq") {
      out += c;
      i++;
      for (const doc of pending.splice(0)) {
        const body = copyHeredocBody(template, i, doc, variables, layers);
        out += body.text;
        i = body.next;
      }
      continue;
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
