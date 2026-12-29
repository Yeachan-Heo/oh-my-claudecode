/**
 * Live Data Injection
 *
 * Resolves `!command` lines in skill/command templates by executing the command
 * and replacing the line with its output wrapped in <live-data> tags.
 *
 * Supports:
 * - Basic: `!git status`
 * - Caching: `!cache 300s git log -10`
 * - Conditional: `!if-modified src/** then git diff src/`
 * - Conditional: `!if-branch feat/* then echo "feature branch"`
 * - Once per session: `!only-once npm install`
 * - Output formats: `!json docker inspect ...`, `!table ...`, `!diff git diff`
 * - Multi-line: `!begin-script bash` ... `!end-script`
 * - Security allowlist via .omc/config/live-data-policy.json
 */
import { execFileSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import safe from "safe-regex";
import { getWorktreeRoot, getOmcRoot } from "../../lib/worktree-paths.js";
const TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_CACHE_SIZE = 200;
const MAX_ONCE_COMMANDS = 500;
// Pre-compiled regex patterns for performance
const LIVE_DATA_LINE_PATTERN = /^\s*!(.+)/;
const CODE_BLOCK_FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;
const CODE_BLOCK_CLOSING_FENCE_PATTERN = /^\s*(`{3,}|~{3,})\s*$/;
const CACHE_DIRECTIVE_PATTERN = /^cache\s+(\d+)s?\s+(.+)$/;
const IF_MODIFIED_DIRECTIVE_PATTERN = /^if-modified\s+(\S+)\s+then\s+(.+)$/;
const IF_BRANCH_DIRECTIVE_PATTERN = /^if-branch\s+(\S+)\s+then\s+(.+)$/;
const ONLY_ONCE_DIRECTIVE_PATTERN = /^only-once\s+(.+)$/;
const FORMAT_DIRECTIVE_PATTERN = /^(json|table|diff)\s+(.+)$/;
const REGEX_ESCAPE_PATTERN = /[.+^${}()|[\]\\]/g;
const DIFF_ADDED_LINES_PATTERN = /^\+[^+]/gm;
const DIFF_DELETED_LINES_PATTERN = /^-[^-]/gm;
const DIFF_FILE_HEADER_PATTERN = /^(?:diff --git|---|\+\+\+) [ab]\/(.+)/gm;
const DIFF_HEADER_PREFIX_PATTERN = /^(?:diff --git|---|\+\+\+) [ab]\//;
const SCRIPT_BEGIN_PATTERN = /^\s*!begin-script\s+(.+?)\s*$/;
const SCRIPT_END_PATTERN = /^\s*!end-script\s*$/;
function isWindowsPathToken(token) {
    return /^[A-Za-z]:/.test(token) || token.startsWith("\\");
}
// ─── Cache ───────────────────────────────────────────────────────────────────
const cache = new Map();
const onceCommands = new Set();
/** Default TTL heuristics for common commands */
const DEFAULT_TTL = {
    "git status": 1,
    "git branch": 5,
    "git log": 60,
    "docker ps": 5,
    "node --version": 3600,
    "npm --version": 3600,
};
function getDefaultTtl(command) {
    for (const [pattern, ttl] of Object.entries(DEFAULT_TTL)) {
        if (command.startsWith(pattern))
            return ttl;
    }
    return 0; // no caching by default
}
function getCached(command) {
    const entry = cache.get(command);
    if (!entry)
        return null;
    if (entry.ttl > 0 && Date.now() - entry.cachedAt > entry.ttl * 1000) {
        cache.delete(command);
        return null;
    }
    return entry;
}
function setCache(command, output, error, ttl) {
    if (ttl <= 0)
        return;
    if (cache.size >= MAX_CACHE_SIZE) {
        const firstKey = cache.keys().next().value;
        if (firstKey !== undefined)
            cache.delete(firstKey);
    }
    cache.set(command, { output, error, cachedAt: Date.now(), ttl });
}
function markCommandExecuted(command) {
    if (onceCommands.has(command)) {
        return;
    }
    if (onceCommands.size >= MAX_ONCE_COMMANDS) {
        const firstKey = onceCommands.values().next().value;
        if (firstKey !== undefined)
            onceCommands.delete(firstKey);
    }
    onceCommands.add(command);
}
/** Clear all caches (useful for testing) */
export function clearCache() {
    cache.clear();
    onceCommands.clear();
}
function parseCommandInvocation(command) {
    let quote = null;
    let escaped = false;
    let tokenStarted = false;
    let token = "";
    const tokens = [];
    for (let i = 0; i < command.length; i++) {
        const char = command[i];
        const isUnquotedTabDelimiter = char === "\t" && quote === null && !escaped;
        if ((char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) && !isUnquotedTabDelimiter) {
            return { ok: false, reason: "control character rejected" };
        }
        if (escaped) {
            token += char;
            tokenStarted = true;
            escaped = false;
            continue;
        }
        if (quote === "single") {
            if (char === "'") {
                quote = null;
            }
            else {
                token += char;
            }
            tokenStarted = true;
            continue;
        }
        if (quote === "double") {
            if (char === "\\") {
                const next = command[i + 1];
                if (isWindowsPathToken(token) || (token === "" && next === "\\")) {
                    token += char;
                }
                else if (next === undefined || '"\\`$'.includes(next)) {
                    escaped = true;
                }
                else {
                    token += char;
                }
            }
            else if (char === '"') {
                quote = null;
            }
            else if (char === "`") {
                return { ok: false, reason: "command substitution rejected" };
            }
            else if (char === "$" && command[i + 1] === "(") {
                return { ok: false, reason: "command substitution rejected" };
            }
            else {
                token += char;
            }
            tokenStarted = true;
            continue;
        }
        if (char === " " || char === "\t") {
            if (tokenStarted) {
                tokens.push(token);
                token = "";
                tokenStarted = false;
            }
            continue;
        }
        if (char === "'") {
            quote = "single";
            tokenStarted = true;
            continue;
        }
        if (char === '"') {
            quote = "double";
            tokenStarted = true;
            continue;
        }
        if (char === "\\") {
            const next = command[i + 1];
            if (isWindowsPathToken(token) || (token === "" && next === "\\")) {
                token += char;
            }
            else if (next === undefined ||
                next === " " ||
                next === "\t" ||
                "'\"\\;&|<>`$".includes(next)) {
                escaped = true;
            }
            else {
                token += char;
            }
            tokenStarted = true;
            continue;
        }
        if (char === "`" || (char === "$" && command[i + 1] === "(")) {
            return { ok: false, reason: "command substitution rejected" };
        }
        if (";&|<>".includes(char)) {
            return { ok: false, reason: `shell operator rejected: ${char}` };
        }
        token += char;
        tokenStarted = true;
    }
    if (escaped) {
        return { ok: false, reason: "trailing escape" };
    }
    if (quote === "single") {
        return { ok: false, reason: "unterminated single quote" };
    }
    if (quote === "double") {
        return { ok: false, reason: "unterminated double quote" };
    }
    if (tokenStarted) {
        tokens.push(token);
    }
    if (tokens.length === 0) {
        return { ok: false, reason: "empty command" };
    }
    return {
        ok: true,
        invocation: {
            executable: tokens[0],
            args: tokens.slice(1),
        },
    };
}
// ─── Security ────────────────────────────────────────────────────────────────
let cachedPolicy = null;
let policyLoadedFrom = null;
function loadSecurityPolicy() {
    const root = getWorktreeRoot() || process.cwd();
    const policyPaths = [
        join(getOmcRoot(root), "config", "live-data-policy.json"),
        join(root, ".claude", "live-data-policy.json"),
    ];
    for (const p of policyPaths) {
        if (p === policyLoadedFrom && cachedPolicy)
            return cachedPolicy;
        if (existsSync(p)) {
            try {
                cachedPolicy = JSON.parse(readFileSync(p, "utf-8"));
                policyLoadedFrom = p;
                return cachedPolicy;
            }
            catch {
                // ignore malformed policy
            }
        }
    }
    return {};
}
/** Reset cached policy (for testing) */
export function resetSecurityPolicy() {
    cachedPolicy = null;
    policyLoadedFrom = null;
}
/** Executable name as the deny list sees it: no directory, no Windows extension. */
function policyExecutableName(executable) {
    const base = executable.split(/[\\/]/).pop() ?? executable;
    return base.replace(/\.(exe|cmd|bat)$/i, "");
}
function checkSecurity(command, invocation) {
    const policy = loadSecurityPolicy();
    const executable = invocation.executable;
    // Quotes are already removed here, so a denied pattern cannot be split by ""
    const normalized = [executable, ...invocation.args].join(" ");
    // Check denied patterns first (always enforced)
    if (policy.denied_patterns) {
        for (const pat of policy.denied_patterns) {
            try {
                if (!safe(pat)) {
                    // Unsafe regex in deny list: block the command to fail closed.
                    // A ReDoS-capable pattern is treated as a blanket deny.
                    return { allowed: false, reason: `unsafe regex rejected: ${pat}` };
                }
                const re = new RegExp(pat);
                if (re.test(command) || re.test(normalized)) {
                    return { allowed: false, reason: `denied by pattern: ${pat}` };
                }
            }
            catch {
                // skip invalid regex
            }
        }
    }
    if (policy.denied_commands) {
        const denied = policy.denied_commands.map((name) => name.toLowerCase());
        const candidates = [executable, policyExecutableName(executable)];
        if (candidates.some((name) => denied.includes(name.toLowerCase()))) {
            return { allowed: false, reason: `command '${executable}' is denied` };
        }
    }
    // Default-deny: if an allowlist is configured, command MUST match it
    // If no allowlist is configured at all, deny by default for safety
    const hasAllowlist = (policy.allowed_commands && policy.allowed_commands.length > 0) ||
        (policy.allowed_patterns && policy.allowed_patterns.length > 0);
    if (!hasAllowlist) {
        return {
            allowed: false,
            reason: `no allowlist configured - command execution blocked by default`,
        };
    }
    // Check if command matches allowlist
    let baseAllowed = false;
    let patternAllowed = false;
    if (policy.allowed_commands) {
        baseAllowed = policy.allowed_commands.includes(executable);
    }
    if (policy.allowed_patterns) {
        for (const pat of policy.allowed_patterns) {
            try {
                if (!safe(pat)) {
                    // Unsafe regex in allow list: skip to fail closed.
                    // The pattern cannot grant access — remaining patterns
                    // or allowed_commands may still match.
                    continue;
                }
                if (new RegExp(pat).test(command)) {
                    patternAllowed = true;
                    break;
                }
            }
            catch {
                // skip invalid regex
            }
        }
    }
    if (!baseAllowed && !patternAllowed) {
        return {
            allowed: false,
            reason: `command '${executable}' not in allowlist`,
        };
    }
    return { allowed: true };
}
// ─── Line Classification ─────────────────────────────────────────────────────
export function isLiveDataLine(line) {
    return LIVE_DATA_LINE_PATTERN.test(line);
}
function getCodeBlockRanges(lines) {
    const ranges = [];
    let open = null;
    for (let i = 0; i < lines.length; i++) {
        if (open === null) {
            const opening = CODE_BLOCK_FENCE_PATTERN.exec(lines[i]);
            if (opening) {
                open = { index: i, fence: opening[1] };
            }
            continue;
        }
        // A block closes only on a fence of the same character, at least as long as the opener
        const closing = CODE_BLOCK_CLOSING_FENCE_PATTERN.exec(lines[i]);
        if (closing &&
            closing[1][0] === open.fence[0] &&
            closing[1].length >= open.fence.length) {
            ranges.push([open.index, i]);
            open = null;
        }
    }
    // Unclosed fence: treat every line after the opening fence as inside a code block
    if (open !== null) {
        ranges.push([open.index, lines.length]);
    }
    return ranges;
}
function isInsideCodeBlock(lineIndex, ranges) {
    return ranges.some(([start, end]) => lineIndex > start && lineIndex < end);
}
function parseDirective(raw) {
    const trimmed = raw.replace(/^\s*!/, "").trim();
    const cacheMatch = trimmed.match(CACHE_DIRECTIVE_PATTERN);
    if (cacheMatch) {
        return {
            type: "cache",
            ttl: parseInt(cacheMatch[1], 10),
            command: cacheMatch[2],
        };
    }
    const ifModifiedMatch = trimmed.match(IF_MODIFIED_DIRECTIVE_PATTERN);
    if (ifModifiedMatch) {
        return {
            type: "if-modified",
            pattern: ifModifiedMatch[1],
            command: ifModifiedMatch[2],
        };
    }
    const ifBranchMatch = trimmed.match(IF_BRANCH_DIRECTIVE_PATTERN);
    if (ifBranchMatch) {
        return {
            type: "if-branch",
            pattern: ifBranchMatch[1],
            command: ifBranchMatch[2],
        };
    }
    const onlyOnceMatch = trimmed.match(ONLY_ONCE_DIRECTIVE_PATTERN);
    if (onlyOnceMatch) {
        return { type: "only-once", command: onlyOnceMatch[1] };
    }
    const formatMatch = trimmed.match(FORMAT_DIRECTIVE_PATTERN);
    if (formatMatch) {
        return {
            type: "format",
            format: formatMatch[1],
            command: formatMatch[2],
        };
    }
    return { type: "basic", command: trimmed };
}
// ─── Conditional Helpers ─────────────────────────────────────────────────────
function globToRegex(glob) {
    const escaped = glob
        .replace(REGEX_ESCAPE_PATTERN, "\\$&")
        .replace(/\*\*/g, "⟨GLOBSTAR⟩")
        .replace(/\*/g, "[^/]*")
        .replace(/⟨GLOBSTAR⟩/g, ".*")
        .replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`);
}
function checkIfModified(pattern) {
    try {
        const output = execFileSync("git", ["diff", "--name-only"], {
            timeout: 5000,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        const regex = globToRegex(pattern);
        return output.split("\n").some((f) => regex.test(f.trim()));
    }
    catch {
        return false;
    }
}
function checkIfBranch(pattern) {
    try {
        const branch = execFileSync("git", ["branch", "--show-current"], {
            timeout: 5000,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        }).trim();
        return globToRegex(pattern).test(branch);
    }
    catch {
        return false;
    }
}
// ─── Execution ───────────────────────────────────────────────────────────────
function executeCommand(invocation) {
    try {
        const stdout = execFileSync(invocation.executable, invocation.args, {
            shell: false,
            timeout: TIMEOUT_MS,
            maxBuffer: MAX_OUTPUT_BYTES + 1024,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        let output = stdout ?? "";
        let truncated = false;
        if (Buffer.byteLength(output, "utf-8") > MAX_OUTPUT_BYTES) {
            const buf = Buffer.from(output, "utf-8").subarray(0, MAX_OUTPUT_BYTES);
            output = buf.toString("utf-8");
            truncated = true;
        }
        if (truncated) {
            output += "\n... [output truncated at 50KB]";
        }
        return { stdout: output, error: false };
    }
    catch (err) {
        const executionError = err;
        const message = process.platform === "win32" && executionError?.code === "EINVAL"
            ? "Windows .cmd/.bat launchers are unsupported for shell-free live-data execution"
            : err instanceof Error
                ? executionError.stderr || err.message
                : String(err);
        return { stdout: String(message), error: true };
    }
}
// ─── HTML Escaping ───────────────────────────────────────────────────────────
/** Escape characters that are special in XML/HTML attributes and content. */
function escapeHtml(s) {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}
// ─── Output Formatting ──────────────────────────────────────────────────────
function formatOutput(command, output, error, format) {
    const escapedCommand = escapeHtml(command);
    const escapedOutput = escapeHtml(output);
    const formatAttr = format ? ` format="${format}"` : "";
    const errorAttr = error ? ' error="true"' : "";
    if (format === "diff" && !error) {
        const addLines = (output.match(DIFF_ADDED_LINES_PATTERN) || []).length;
        const delLines = (output.match(DIFF_DELETED_LINES_PATTERN) || []).length;
        const files = new Set((output.match(DIFF_FILE_HEADER_PATTERN) || []).map((l) => l.replace(DIFF_HEADER_PREFIX_PATTERN, ""))).size;
        return `<live-data command="${escapedCommand}"${formatAttr} files="${files}" +="${addLines}" -="${delLines}"${errorAttr}>${escapedOutput}</live-data>`;
    }
    return `<live-data command="${escapedCommand}"${formatAttr}${errorAttr}>${escapedOutput}</live-data>`;
}
function extractScriptBlocks(lines, codeBlockRanges) {
    const blocks = [];
    let current = null;
    for (let i = 0; i < lines.length; i++) {
        if (isInsideCodeBlock(i, codeBlockRanges))
            continue;
        const beginMatch = lines[i].match(SCRIPT_BEGIN_PATTERN);
        if (beginMatch && !current) {
            current = { startLine: i, shell: beginMatch[1], bodyLines: [] };
            continue;
        }
        if (SCRIPT_END_PATTERN.test(lines[i]) && current) {
            blocks.push({
                startLine: current.startLine,
                endLine: i,
                shell: current.shell,
                body: current.bodyLines.join("\n"),
            });
            current = null;
            continue;
        }
        if (current) {
            current.bodyLines.push(lines[i]);
        }
    }
    return blocks;
}
export function hasLiveDataScriptArgumentPlaceholder(content) {
    const lines = content.split("\n");
    const codeBlockRanges = getCodeBlockRanges(lines);
    return extractScriptBlocks(lines, codeBlockRanges).some((block) => block.shell.includes("$ARGUMENTS") || block.body.includes("$ARGUMENTS"));
}
function getExecutableLiveDataLineIndexes(content) {
    const lines = content.split("\n");
    const codeBlockRanges = getCodeBlockRanges(lines);
    const scriptBlocks = extractScriptBlocks(lines, codeBlockRanges);
    const scriptLineIndexes = new Set();
    const executableLineIndexes = new Set();
    for (const block of scriptBlocks) {
        executableLineIndexes.add(block.startLine);
        for (let i = block.startLine; i <= block.endLine; i++) {
            scriptLineIndexes.add(i);
        }
    }
    for (let i = 0; i < lines.length; i++) {
        if (scriptLineIndexes.has(i) || isInsideCodeBlock(i, codeBlockRanges)) {
            continue;
        }
        if (isLiveDataLine(lines[i])) {
            executableLineIndexes.add(i);
        }
    }
    return executableLineIndexes;
}
function getExecutableScriptStartIndexes(content) {
    const lines = content.split("\n");
    const codeBlockRanges = getCodeBlockRanges(lines);
    return new Set(extractScriptBlocks(lines, codeBlockRanges).map((block) => block.startLine));
}
/**
 * Return whether placeholder replacement made a previously non-executable line
 * become an executable live-data directive.
 */
export function introducesLiveDataDirective(templateContent, resolvedContent) {
    const templateLines = templateContent.split("\n");
    const resolvedLines = resolvedContent.split("\n");
    // Argument validation should keep line counts stable. Fail closed if a caller
    // skips that validation or a future replacement mechanism changes this rule.
    if (templateLines.length !== resolvedLines.length) {
        return true;
    }
    const templateExecutableLines = getExecutableLiveDataLineIndexes(templateContent);
    const resolvedExecutableLines = getExecutableLiveDataLineIndexes(resolvedContent);
    const templateScriptStarts = getExecutableScriptStartIndexes(templateContent);
    const resolvedScriptStarts = getExecutableScriptStartIndexes(resolvedContent);
    for (const lineIndex of resolvedScriptStarts) {
        if (!templateScriptStarts.has(lineIndex)) {
            return true;
        }
    }
    for (const lineIndex of resolvedExecutableLines) {
        if (!templateExecutableLines.has(lineIndex)) {
            return true;
        }
    }
    return false;
}
// ─── Main Resolver ───────────────────────────────────────────────────────────
/**
 * Resolve all live-data directives in content.
 * Lines inside fenced code blocks are skipped.
 */
export function resolveLiveData(content) {
    const lines = content.split("\n");
    const codeBlockRanges = getCodeBlockRanges(lines);
    // First pass: extract and resolve multi-line script blocks
    const scriptBlocks = extractScriptBlocks(lines, codeBlockRanges);
    const scriptLineSet = new Set();
    const scriptReplacements = new Map();
    for (const block of scriptBlocks) {
        for (let i = block.startLine; i <= block.endLine; i++) {
            scriptLineSet.add(i);
        }
        const parsedShell = parseCommandInvocation(block.shell);
        if (!parsedShell.ok || parsedShell.invocation.args.length > 0) {
            const reason = parsedShell.ok
                ? "script interpreter arguments are not supported"
                : parsedShell.reason;
            scriptReplacements.set(block.startLine, `<live-data command="script:${escapeHtml(block.shell)}" error="true">blocked: ${escapeHtml(reason)}</live-data>`);
            continue;
        }
        const shellExecutable = parsedShell.invocation.executable;
        const security = checkSecurity(block.shell, parsedShell.invocation);
        if (!security.allowed) {
            scriptReplacements.set(block.startLine, `<live-data command="script:${escapeHtml(block.shell)}" error="true">blocked: ${escapeHtml(security.reason ?? "")}</live-data>`);
            continue;
        }
        // Write the authored script body to the explicitly allowlisted interpreter.
        try {
            const result = execFileSync(shellExecutable, [], {
                input: block.body,
                shell: false,
                timeout: TIMEOUT_MS,
                maxBuffer: MAX_OUTPUT_BYTES + 1024,
                encoding: "utf-8",
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            });
            scriptReplacements.set(block.startLine, `<live-data command="script:${escapeHtml(block.shell)}">${escapeHtml(result ?? "")}</live-data>`);
        }
        catch (err) {
            const message = err instanceof Error
                ? err.stderr || err.message
                : String(err);
            scriptReplacements.set(block.startLine, `<live-data command="script:${escapeHtml(block.shell)}" error="true">${escapeHtml(message)}</live-data>`);
        }
    }
    // Second pass: process line by line
    const result = [];
    for (let i = 0; i < lines.length; i++) {
        // Script block lines: emit replacement on start line, skip rest
        if (scriptLineSet.has(i)) {
            const replacement = scriptReplacements.get(i);
            if (replacement)
                result.push(replacement);
            continue;
        }
        const line = lines[i];
        if (!isLiveDataLine(line) || isInsideCodeBlock(i, codeBlockRanges)) {
            result.push(line);
            continue;
        }
        const directive = parseDirective(line);
        const parsed = parseCommandInvocation(directive.command);
        if (!parsed.ok) {
            result.push(`<live-data command="${escapeHtml(directive.command)}" error="true">blocked: ${escapeHtml(parsed.reason)}</live-data>`);
            continue;
        }
        const invocation = parsed.invocation;
        const security = checkSecurity(directive.command, invocation);
        if (!security.allowed) {
            result.push(`<live-data command="${escapeHtml(directive.command)}" error="true">blocked: ${escapeHtml(security.reason ?? "")}</live-data>`);
            continue;
        }
        switch (directive.type) {
            case "if-modified": {
                if (!checkIfModified(directive.pattern)) {
                    result.push(`<live-data command="${escapeHtml(directive.command)}" skipped="true">condition not met: no files matching '${escapeHtml(directive.pattern)}' modified</live-data>`);
                }
                else {
                    const { stdout, error } = executeCommand(invocation);
                    result.push(formatOutput(directive.command, stdout, error, null));
                }
                break;
            }
            case "if-branch": {
                if (!checkIfBranch(directive.pattern)) {
                    result.push(`<live-data command="${escapeHtml(directive.command)}" skipped="true">condition not met: branch does not match '${escapeHtml(directive.pattern)}'</live-data>`);
                }
                else {
                    const { stdout, error } = executeCommand(invocation);
                    result.push(formatOutput(directive.command, stdout, error, null));
                }
                break;
            }
            case "only-once": {
                if (onceCommands.has(directive.command)) {
                    result.push(`<live-data command="${escapeHtml(directive.command)}" skipped="true">already executed this session</live-data>`);
                }
                else {
                    markCommandExecuted(directive.command);
                    const { stdout, error } = executeCommand(invocation);
                    result.push(formatOutput(directive.command, stdout, error, null));
                }
                break;
            }
            case "cache": {
                const ttl = directive.ttl;
                const cached = getCached(directive.command);
                if (cached) {
                    result.push(formatOutput(directive.command, cached.output, cached.error, null).replace("<live-data", '<live-data cached="true"'));
                }
                else {
                    const { stdout, error } = executeCommand(invocation);
                    setCache(directive.command, stdout, error, ttl);
                    result.push(formatOutput(directive.command, stdout, error, null));
                }
                break;
            }
            case "format": {
                const ttl = getDefaultTtl(directive.command);
                const cached = ttl > 0 ? getCached(directive.command) : null;
                if (cached) {
                    result.push(formatOutput(directive.command, cached.output, cached.error, directive.format).replace("<live-data", '<live-data cached="true"'));
                }
                else {
                    const { stdout, error } = executeCommand(invocation);
                    if (ttl > 0)
                        setCache(directive.command, stdout, error, ttl);
                    result.push(formatOutput(directive.command, stdout, error, directive.format));
                }
                break;
            }
            case "basic":
            default: {
                const ttl = getDefaultTtl(directive.command);
                const cached = ttl > 0 ? getCached(directive.command) : null;
                if (cached) {
                    result.push(formatOutput(directive.command, cached.output, cached.error, null).replace("<live-data", '<live-data cached="true"'));
                }
                else {
                    const { stdout, error } = executeCommand(invocation);
                    if (ttl > 0)
                        setCache(directive.command, stdout, error, ttl);
                    result.push(formatOutput(directive.command, stdout, error, null));
                }
                break;
            }
        }
    }
    return result.join("\n");
}
