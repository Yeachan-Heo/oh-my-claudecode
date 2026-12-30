/**
 * OpenClaw Gateway Dispatcher
 *
 * Sends instruction payloads to OpenClaw gateways via HTTP or CLI command.
 * All calls are non-blocking with timeouts. Failures are swallowed
 * to avoid blocking hooks.
 */
/** Default per-request timeout */
const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * Validate gateway URL. Must be HTTPS, except localhost/127.0.0.1
 * which allows HTTP for local development.
 */
function validateGatewayUrl(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:")
            return true;
        if (parsed.protocol === "http:" &&
            (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1")) {
            return true;
        }
        return false;
    }
    catch {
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
export function interpolateInstruction(template, variables) {
    return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
        return variables[key] ?? match;
    });
}
/**
 * Type guard: is this gateway config a command gateway?
 */
export function isCommandGateway(config) {
    return config.type === "command";
}
/**
 * Shell-escape a string for safe embedding in a shell command.
 * Uses single-quote wrapping with internal quote escaping.
 * Follows the sanitizeForTmux pattern from tmux-detector.ts.
 */
export function shellEscapeArg(value) {
    return "'" + value.replace(/'/g, "'\\''") + "'";
}
/**
 * Wake an HTTP-type OpenClaw gateway with the given payload.
 */
export async function wakeGateway(gatewayName, gatewayConfig, payload) {
    if (!validateGatewayUrl(gatewayConfig.url)) {
        return {
            gateway: gatewayName,
            success: false,
            error: "Invalid URL (HTTPS required)",
        };
    }
    try {
        const headers = {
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
    }
    catch (error) {
        return {
            gateway: gatewayName,
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
/**
 * A value made only of these characters is inserted as it is. Every other value is
 * shell-escaped and inserted as one word. Escaping does not stop a program from reading
 * the word as an option, and it does not stop curl from reading `@file` as a file: a
 * template that sends a value as a request body must use `--data-raw`.
 */
const PLAIN_VALUE = /^[A-Za-z0-9_./:][A-Za-z0-9_./:-]*$/;
/** Matches one {{key}} placeholder at the scanner position; group 1 is the key. */
const PLACEHOLDER_AT = /\{\{(\w+)\}\}/y;
/** A ${NAME} parameter with a plain name, a digit or one special character: no operator and no nesting. */
const SIMPLE_PARAMETER_AT = /\$\{(?:[A-Za-z_]\w*|\d+|[?#@*!$-])\}/y;
const REFUSED_QUOTED = "sits inside quotes or in a comment in the command template; it must be unquoted, because OMC quotes the value itself.";
const REFUSED_ADJACENT = "directly follows a quote, backslash, $ or { in the command template, which the gateway cannot check; restructure the word so the placeholder does not follow it.";
const REFUSED_UNMODELED = "comes after a $(, ${, $', backtick, <<, ((, [ or [[ construct in the command template, which the gateway cannot check; move the placeholder before that construct.";
/**
 * Check a command template before any value is inserted. Return the refusal for the first
 * placeholder that is not a plain unquoted word, or null when every placeholder is one.
 * OMC quotes the value itself, so a placeholder inside quotes, in a comment, after a
 * backslash or a quote, or after a construct this scanner does not model lets the shell
 * parse the inserted text differently. Once such a construct appears, every later
 * placeholder is refused. Only keys OMC supplies are checked; any other {{key}} stays
 * literal text for the shell.
 */
function placeholderRefusal(template, variables) {
    // The character at `from`, skipping line continuations, which the shell removes before parsing.
    const logicalAt = (from) => {
        let j = from;
        while (template[j] === "\\" && template[j + 1] === "\n")
            j += 2;
        return template[j];
    };
    let quote = null;
    let escaped = false;
    let comment = false;
    let unmodeled = false;
    let prev = "";
    for (let i = 0; i < template.length; i++) {
        PLACEHOLDER_AT.lastIndex = i;
        const placeholder = PLACEHOLDER_AT.exec(template);
        if (placeholder) {
            const key = placeholder[1];
            if (variables[key] !== undefined) {
                const label = "Placeholder {{" + key + "}} ";
                if (unmodeled)
                    return label + REFUSED_UNMODELED;
                if (quote !== null || comment)
                    return label + REFUSED_QUOTED;
                if (escaped || /[\\'"`${]/.test(prev))
                    return label + REFUSED_ADJACENT;
            }
            i += placeholder[0].length - 1;
            prev = "}";
            continue;
        }
        const c = template[i];
        const next = logicalAt(i + 1);
        if (escaped) {
            escaped = false;
        }
        else if (comment) {
            if (c === "\n")
                comment = false;
        }
        else if (c === "\\" && template[i + 1] === "\n" && quote !== "'") {
            // A line continuation is removed before the shell parses the line: skip it, keep `prev`.
            i++;
            continue;
        }
        else if (c === "\\" && quote !== "'") {
            escaped = true;
        }
        else if (quote === "'") {
            if (c === "'")
                quote = null;
        }
        else if (c === "$" && template[i + 1] === "{") {
            SIMPLE_PARAMETER_AT.lastIndex = i;
            const parameter = SIMPLE_PARAMETER_AT.exec(template);
            if (parameter) {
                // ${NAME} expands to one plain word, so it changes no quoting and no parsing: skip it.
                i += parameter[0].length - 1;
                prev = "}";
                continue;
            }
            unmodeled = true;
        }
        else {
            if ((c === "$" && (next === "(" || next === "'")) ||
                c === "`" ||
                (c === "<" && prev === "<") ||
                (c === "(" && next === "(") ||
                (c === "[" && (next === "[" || next === " " || next === "\t" || next === "\n"))) {
                unmodeled = true;
            }
            if (quote === '"') {
                if (c === '"')
                    quote = null;
            }
            else if (c === "'" || c === '"') {
                quote = c;
            }
            else if (c === "#" && (prev === "" || /[ \t\n;&|()<>]/.test(prev))) {
                comment = true;
            }
        }
        prev = c;
    }
    return null;
}
/** Gateways whose refused command template was already reported in this process. */
const refusedGateways = new Set();
/** Report a refused command template once per gateway, on stderr so hook stdout stays clean. */
function reportRefusal(gatewayName, refusal) {
    if (refusedGateways.has(gatewayName))
        return;
    refusedGateways.add(gatewayName);
    console.error(`[openclaw] command gateway "${gatewayName}" did not run: ${refusal} Fix the command template of gateway "${gatewayName}" in the OpenClaw configuration (see OPENCLAW-ROUTING.md).`);
}
/**
 * Wake a command-type OpenClaw gateway by executing a shell command.
 *
 * A {{variable}} placeholder must be unquoted (see placeholderRefusal); a refused template
 * runs nothing and is reported once per gateway. A value made only of plain characters is
 * inserted as it is; any other value is shell-escaped (see PLAIN_VALUE).
 */
export async function wakeCommandGateway(gatewayName, gatewayConfig, variables, payload) {
    const refusal = placeholderRefusal(gatewayConfig.command, variables);
    if (refusal !== null) {
        reportRefusal(gatewayName, refusal);
        return { gateway: gatewayName, success: false, error: refusal };
    }
    try {
        const { execFile } = await import("child_process");
        const { promisify } = await import("util");
        const execFileAsync = promisify(execFile);
        // Interpolate variables with shell escaping
        const command = gatewayConfig.command.replace(/\{\{(\w+)\}\}/g, (match, key, offset, whole) => {
            const value = variables[key];
            if (value === undefined)
                return match;
            // A bare digit string before < or > would become a file descriptor (2>>log), so it is escaped there.
            const beforeRedirect = /[<>]/.test(whole.charAt(offset + match.length));
            const plain = PLAIN_VALUE.test(value) && !(beforeRedirect && /^\d+$/.test(value));
            return plain ? value : shellEscapeArg(value);
        });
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
    }
    catch (error) {
        return {
            gateway: gatewayName,
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
