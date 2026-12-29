/**
 * Turns an assistant reply into words for speech.
 *
 * The deterministic rules follow the speech rewrite prompt of oh-my-pi
 * (MIT, packages/coding-agent/src/prompts/system/speech-rewrite.md): no URLs or
 * Markdown syntax, a file path is spoken as its file name, a code block and a
 * table are each described in one sentence, and a reply with no prose at all
 * is spoken as an empty string. The model variant (OMC_VOICE_REWRITE=model)
 * sends the same prompt to a small model and falls back to the deterministic
 * text when that fails.
 */
import { spawn } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { quoteForCmd } from "../cli/tmux-utils.js";
import { killProcessTreeSync } from "../platform/process-utils.js";
import { childEnv } from "../utils/windows-search.js";
/** Prompt for the model variant. Text from oh-my-pi speech-rewrite.md (MIT). */
export const SPEECH_REWRITE_PROMPT = `Rewrite coding-assistant replies as words a person would say aloud. Audience: developer listening while working; written reply remains onscreen. Narrate; NEVER dictate syntax.

Output ONLY spoken words—no Markdown, quotes, preamble, or stage directions.

- Natural colleague-over-the-shoulder summary. Preserve original meaning, order, tone; add no opinions, greetings, or content absent from text.
- NEVER read URLs, Markdown/table syntax, or separators. Link: label or site name ("the Bun issue on GitHub"). File path: file name only (say "vocalizer.ts," not "vocalizer dot t s").
- Code blocks: NEVER read; replace each with one short clause describing it or its function ("a small helper that retries the request"). Skip it if surrounding prose already explains it.
- Short inline identifiers, flags, commands: speak as-is ("run bun check"); paraphrase if awkward.
- Speak numbers, versions, symbols naturally: "v1.2" → "version one point two"; "→" → "to"; "&" → "and"; "~5s" → "about five seconds".
- Lists: flowing sentences ("first, then, and finally"); NEVER recite bullets or numbers.
- Concise: same length or shorter; compress boilerplate, NEVER pad.
- Partial mid-thought fragments: render only what exists; NEVER invent an ending.
- Pure code, tables, or markup: empty reply.`;
const MODEL_TIMEOUT_MS = 8000;
/** A reply longer than this is not spoken from the model: the deterministic text is used. */
const MODEL_OUTPUT_LIMIT = 16_000;
function plural(n, one, few, many) {
    if (n === 1)
        return one;
    const mod10 = n % 10;
    const mod100 = n % 100;
    return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
}
const EN = {
    link: "link",
    code: (lang, lines) => `Code block, ${lang ? `${lang}, ` : ""}${lines} ${lines === 1 ? "line" : "lines"}.`,
    table: (rows) => `Table, ${rows} ${rows === 1 ? "row" : "rows"}.`,
};
const PL = {
    link: "odnośnik",
    code: (lang, lines) => `Blok kodu, ${lang ? `${lang}, ` : ""}${lines} ${plural(lines, "linia", "linie", "linii")}.`,
    table: (rows) => `Tabela, ${rows} ${plural(rows, "wiersz", "wiersze", "wierszy")}.`,
};
function phrasesFor(lang) {
    return lang.toLowerCase().startsWith("pl") ? PL : EN;
}
function parseFenceOpen(line) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match)
        return null;
    const marker = match[1];
    const rest = match[2];
    if (marker[0] === "`" && rest.includes("`"))
        return null;
    const info = rest.trim();
    const lang = (info.split(/\s+/, 1)[0] ?? "").replace(/`/g, "");
    return { marker, lang };
}
const HORIZONTAL_RULE = /^\s*([-*_]\s*){3,}$/;
const URL = /https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]]/g;
function isFenceClose(line, marker) {
    const trimmed = line.trim();
    return trimmed.length >= marker.length && trimmed === marker[0].repeat(trimmed.length);
}
function tableCells(line) {
    const trimmed = line.trim();
    if (!trimmed.includes("|"))
        return null;
    const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
    return inner.split("|").map((cell) => cell.trim());
}
function isTableRow(line) {
    const trimmed = line.trim();
    return trimmed.length > 1 && trimmed.includes("|");
}
function isBoundedTableRow(line) {
    const trimmed = line.trim();
    return trimmed.length > 1 && trimmed.startsWith("|") && trimmed.endsWith("|");
}
function isTableSeparator(line) {
    const cells = tableCells(line);
    return cells !== null && cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}
function isTableBlockRow(content) {
    return isTableRow(content)
        && listMarker(content) === null
        && parseFenceOpen(content) === null
        && !HORIZONTAL_RULE.test(content.trim())
        && !/^#{1,6}\s+/.test(content.trim());
}
const QUOTE_MARK = /^([ \t]{0,3})>\s?/;
/**
 * Whitespace before a `>` is optional Markdown padding, not content. Only the
 * columns an active list container claims are kept, so quoted prose stays at
 * its own indentation while a quote inside a list keeps the list column.
 */
function keptQuotePad(pad, budget) {
    let kept = "";
    let width = 0;
    for (const char of pad) {
        const next = char === "\t" ? width + 4 - (width % 4) : width + 1;
        if (next > budget)
            break;
        kept += char;
        width = next;
    }
    return kept;
}
function quotePrefix(line, listIndent = 0) {
    let remaining = line;
    let preserve = "";
    let depth = 0;
    for (;;) {
        const match = QUOTE_MARK.exec(remaining);
        if (!match)
            return { content: preserve + remaining, depth };
        const pad = keptQuotePad(match[1], listIndent - prefixColumnWidth(preserve));
        preserve += pad;
        remaining = remaining.slice(match[0].length);
        depth++;
    }
}
function stripQuoteDepth(line, maxDepth, listIndent = 0) {
    let remaining = line;
    let preserve = "";
    for (let depth = 0; depth < maxDepth; depth++) {
        const match = QUOTE_MARK.exec(remaining);
        if (!match)
            break;
        const pad = keptQuotePad(match[1], listIndent - prefixColumnWidth(preserve));
        preserve += pad;
        remaining = remaining.slice(match[0].length);
    }
    return preserve + remaining;
}
function leadingIndentWidth(line) {
    let width = 0;
    for (const char of line) {
        if (char === " ")
            width++;
        else if (char === "\t")
            width += 4 - (width % 4);
        else
            break;
    }
    return width;
}
function prefixColumnWidth(prefix) {
    let width = 0;
    for (const char of prefix) {
        if (char === "\t")
            width += 4 - (width % 4);
        else
            width++;
    }
    return width;
}
function listMarker(line) {
    const rest = line.trimStart();
    if (HORIZONTAL_RULE.test(rest))
        return null;
    const marker = /^(?:[-*+]|\d{1,9}[.)])([ \t]+)/.exec(rest);
    if (!marker)
        return null;
    const leading = line.slice(0, line.length - rest.length);
    const run = marker[1];
    // Markdown keeps at most four columns of padding; more means the item begins with an indented code block.
    const padding = prefixColumnWidth(run) > 4 ? run.slice(0, 1) : run;
    const markerColumns = prefixColumnWidth(leading)
        + prefixColumnWidth(marker[0].slice(0, marker[0].length - run.length));
    return {
        contentIndent: markerColumns + prefixColumnWidth(padding),
        content: rest.slice(marker[0].length - run.length + padding.length),
    };
}
function isBlockBoundaryLine(content) {
    const trimmed = content.trim();
    return HORIZONTAL_RULE.test(trimmed) || /^#{1,6}\s+/.test(trimmed);
}
function replaceMarkdownLinks(text) {
    let out = "";
    let i = 0;
    let nextClose = -1;
    let checkedClose = -1;
    let checkedEnd = -1;
    let scannedFrom = -1;
    let scannedStop = -1;
    while (i < text.length) {
        const start = text.indexOf("[", i);
        if (start === -1) {
            out += text.slice(i);
            break;
        }
        out += text.slice(i, start);
        if (nextClose <= start) {
            nextClose = text.indexOf("]", start + 1);
            if (nextClose === -1) {
                out += text.slice(start);
                break;
            }
            checkedClose = -1;
        }
        if (nextClose > start + 1 && text[nextClose + 1] === "(") {
            let end = -1;
            const targetStart = nextClose + 2;
            if (checkedClose === nextClose) {
                end = checkedEnd;
            }
            else {
                if (scannedFrom !== -1 && targetStart >= scannedFrom && targetStart <= scannedStop) {
                    end = -1;
                }
                else {
                    let endIndex = targetStart;
                    while (endIndex < text.length && text[endIndex] !== ")" && !/\s/.test(text[endIndex])) {
                        endIndex++;
                    }
                    if (text[endIndex] === ")") {
                        end = endIndex;
                    }
                    else {
                        end = -1;
                        scannedFrom = targetStart;
                        scannedStop = endIndex;
                    }
                }
                checkedClose = nextClose;
                checkedEnd = end;
            }
            if (end !== -1) {
                out += text.slice(start + 1, nextClose);
                i = end + 1;
                continue;
            }
        }
        out += "[";
        i = start + 1;
    }
    return out;
}
/** Adds the sentence end a line needs before it is joined with the next one. */
function sentence(text) {
    const trimmed = text.trim();
    if (/[.!?]$/.test(trimmed))
        return trimmed;
    return `${trimmed.replace(/[:;,]+$/, "")}.`;
}
/** Inline code: a path is spoken as its file name, other code as written. */
function isPathLike(candidate, name) {
    if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\"))
        return true;
    const hasExtension = name.includes(".") && name !== "." && name !== "..";
    if (candidate.includes("\\")) {
        const backslashes = candidate.match(/\\/g)?.length ?? 0;
        return hasExtension || (backslashes >= 2 && !candidate.startsWith("\\"));
    }
    if (!candidate.includes("/"))
        return false;
    if (/^\.{1,2}\//.test(candidate) || candidate.startsWith("~/"))
        return true;
    if (hasExtension)
        return true;
    const slashes = candidate.match(/\//g)?.length ?? 0;
    if (slashes < 2)
        return false;
    if (candidate.startsWith("/"))
        return slashes >= 3;
    return !/^\d+$/.test(candidate.slice(0, candidate.indexOf("/")));
}
function spokenCode(code) {
    const candidate = code.replace(/[\\/]+$/, "");
    if (!candidate || /\s/.test(candidate))
        return code;
    const lastSeparator = Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\"));
    if (lastSeparator < 0)
        return code;
    // A lone leading backslash is an escape (such as \d+), not a Windows path.
    if (lastSeparator === 0 && candidate[0] === "\\" && !candidate.startsWith("\\\\"))
        return code;
    const name = candidate.slice(lastSeparator + 1);
    if (!name || !isPathLike(candidate, name))
        return code;
    return name;
}
/**
 * Control characters cannot be spoken, and removing them before inline code is
 * extracted keeps the placeholder character below unique, so its restoration
 * pattern stays a fixed size whatever the reply contains.
 */
const UNSPEAKABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
function speakLine(line, phrases) {
    let text = line.replace(UNSPEAKABLE, "").trim();
    if (HORIZONTAL_RULE.test(text))
        return "";
    const codeSpans = [];
    const token = "\u0000";
    const placeholder = (index) => `${token}${index}${token}`;
    text = replaceMarkdownLinks(text
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s?/, "")
        .replace(/^([-*+]|\d+[.)])\s+/, "")
        .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_match, _ticks, code) => placeholder(codeSpans.push(spokenCode(code)) - 1)))
        .replace(URL, phrases.link)
        .replace(/\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~/g, (_match, a, b, c) => a ?? b ?? c ?? "")
        .replace(/\*([^*\s][^*]*)\*/g, "$1")
        .replace(new RegExp(`${token}(\\d+)${token}`, "g"), (_match, index) => codeSpans[Number(index)])
        .replace(/\s+/g, " ")
        .trim();
    if (!/[\p{L}\p{N}]/u.test(text))
        return "";
    return sentence(text);
}
/**
 * Deterministic speech text for a reply. Returns "" when the reply has no prose
 * (only code blocks, tables or markup).
 */
export function toSpeech(text, lang) {
    const phrases = phrasesFor(lang);
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    const listIndents = [];
    let prose = false;
    let lastBlockBoundary = true;
    for (let i = 0; i < lines.length;) {
        const activeListIndent = listIndents[listIndents.length - 1] ?? 0;
        const quoted = quotePrefix(lines[i], activeListIndent);
        const content = quoted.content;
        if (content.trim() === "") {
            lastBlockBoundary = true;
            i++;
            continue;
        }
        const indent = leadingIndentWidth(content);
        while (listIndents.length > 0 && indent < listIndents[listIndents.length - 1]) {
            listIndents.pop();
        }
        const listIndent = listIndents[listIndents.length - 1] ?? 0;
        const codeIndent = listIndent + 4;
        if (indent >= codeIndent && lastBlockBoundary) {
            const body = [];
            const blockQuoteDepth = quoted.depth;
            let end = i;
            while (end < lines.length) {
                const bodyContent = stripQuoteDepth(lines[end], blockQuoteDepth, listIndent);
                if (bodyContent.trim() !== "" && leadingIndentWidth(bodyContent) < codeIndent)
                    break;
                body.push(bodyContent);
                end++;
            }
            while (body.length > 0 && body[body.length - 1].trim() === "")
                body.pop();
            out.push(phrases.code("", body.length));
            lastBlockBoundary = true;
            i = end;
            continue;
        }
        const list = listMarker(content);
        if (list !== null)
            listIndents.push(list.contentIndent);
        // Markdown: more than four columns after the marker start the item with an indented code block.
        if (list !== null && leadingIndentWidth(list.content) >= 4) {
            const itemCodeIndent = list.contentIndent + 4;
            const body = [list.content];
            let end = i + 1;
            while (end < lines.length) {
                const bodyContent = stripQuoteDepth(lines[end], quoted.depth, list.contentIndent);
                if (bodyContent.trim() !== "" && leadingIndentWidth(bodyContent) < itemCodeIndent)
                    break;
                body.push(bodyContent);
                end++;
            }
            while (body.length > 0 && body[body.length - 1].trim() === "")
                body.pop();
            out.push(phrases.code("", body.length));
            lastBlockBoundary = true;
            i = end;
            continue;
        }
        const fenceSource = list?.content ?? content;
        const fenceContainerIndent = list !== null ? 0 : listIndent;
        const fenceRelativeIndent = leadingIndentWidth(fenceSource) - fenceContainerIndent;
        const fence = fenceRelativeIndent >= 0 && fenceRelativeIndent <= 3 ? parseFenceOpen(fenceSource) : null;
        if (fence) {
            const fenceMarker = fence.marker;
            const fenceQuoteDepth = quoted.depth;
            const fenceListIndent = listIndents[listIndents.length - 1] ?? 0;
            const body = [];
            let closed = false;
            i++;
            while (i < lines.length) {
                if (fenceQuoteDepth > 0 && quotePrefix(lines[i], fenceListIndent).depth < fenceQuoteDepth)
                    break;
                const lineContent = stripQuoteDepth(lines[i], fenceQuoteDepth, fenceListIndent);
                const lineIndent = leadingIndentWidth(lineContent);
                if (fenceListIndent > 0 && lineContent.trim() !== "" && lineIndent < fenceListIndent)
                    break;
                const relativeIndent = lineIndent - fenceListIndent;
                if (relativeIndent >= 0 && relativeIndent <= 3 && isFenceClose(lineContent, fenceMarker)) {
                    i++; // closing fence
                    closed = true;
                    break;
                }
                body.push(lines[i]);
                i++;
            }
            if (!closed) {
                while (body.length > 0 && body[body.length - 1].trim() === "")
                    body.pop();
            }
            out.push(phrases.code(fence.lang, body.length));
            lastBlockBoundary = true;
            continue;
        }
        const nextQuote = i + 1 < lines.length ? quotePrefix(lines[i + 1], activeListIndent) : null;
        const nextContent = nextQuote && nextQuote.depth === quoted.depth ? nextQuote.content : "";
        if (isTableBlockRow(content) && (isBoundedTableRow(content) || isTableSeparator(nextContent))) {
            const tableListIndent = listIndents[listIndents.length - 1] ?? 0;
            let end = i;
            while (end < lines.length) {
                const rowQuote = quotePrefix(lines[end], tableListIndent);
                if (rowQuote.depth !== quoted.depth || !isTableBlockRow(rowQuote.content))
                    break;
                if (tableListIndent > 0 && rowQuote.content.trim() !== "" && leadingIndentWidth(rowQuote.content) < tableListIndent) {
                    break;
                }
                end++;
            }
            const rows = lines.slice(i, end).map((line) => quotePrefix(line, tableListIndent).content);
            const hasHeader = rows.length >= 2 && isTableSeparator(rows[1]);
            out.push(phrases.table(hasHeader ? rows.length - 2 : rows.length));
            lastBlockBoundary = true;
            i = end;
            continue;
        }
        const spoken = speakLine(content, phrases);
        if (spoken) {
            out.push(spoken);
            prose = true;
        }
        lastBlockBoundary = isBlockBoundaryLine(content);
        i++;
    }
    return prose ? out.join(" ") : "";
}
/**
 * Routes `claude` through cmd.exe on Windows: npm installs it as a .cmd shim,
 * which CreateProcess cannot start directly. Same launch route as
 * defaultSpawnFn for factory links.
 */
export function buildClaudeSpawn(args, platform = process.platform) {
    if (platform !== "win32")
        return { command: "claude", args };
    return {
        command: "cmd.exe",
        args: ["/d", "/s", "/c", `"claude ${args.map(quoteForCmd).join(" ")}"`],
        windowsVerbatimArguments: true,
    };
}
function spawnClaude(launch, cwd, env) {
    return spawn(launch.command, launch.args, {
        cwd,
        env: childEnv({ ...env, DISABLE_OMC: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }),
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
}
/**
 * Speech text for the configured variant. The model variant runs only with
 * OMC_VOICE_REWRITE=model; any failure there yields the deterministic text.
 */
export async function speechText(text, lang, options = {}) {
    const deterministic = toSpeech(text, lang);
    if (!usesModelRewrite(options.env ?? process.env) || deterministic === "")
        return deterministic;
    const modelText = await rewriteWithModel(text, options.env ?? process.env, options.timeoutMs ?? MODEL_TIMEOUT_MS);
    return modelText ?? deterministic;
}
function usesModelRewrite(env) {
    return env.OMC_VOICE_REWRITE === "model";
}
/**
 * Runs `claude -p` with the rewrite prompt. Resolves null on error, non-zero exit, empty output, timeout or an over-long reply.
 *
 * The reply text is untrusted input (it can quote web pages or files), so the call gets the provider advisor's restriction
 * set: no tools, no project or user settings, no slash commands, no MCP servers, plan permission mode. It runs in an empty
 * directory, so project settings of the speaking session are not read, and CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 keeps CLAUDE.md
 * files out of the call: the task is only to speak the text, so no project rules apply. On POSIX the call is its own process
 * group, and a timeout or an over-long reply kills the whole group: `claude` may be a shim whose child keeps the output pipe open.
 */
function rewriteWithModel(text, env, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        let output = "";
        let dir;
        try {
            dir = mkdtempSync(join(tmpdir(), "omc-speech-"));
        }
        catch {
            resolve(null);
            return;
        }
        const cleanupDir = () => {
            // Best effort: a directory still in use (Windows) must not throw out of an event or timer callback.
            try {
                rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            }
            catch {
                // The temporary directory is left behind.
            }
        };
        let launch;
        try {
            // The prompt is a file, not argv: it is multiline, which cmd.exe cannot carry.
            const promptPath = join(dir, "system-prompt.txt");
            writeFileSync(promptPath, SPEECH_REWRITE_PROMPT, { encoding: "utf8", mode: 0o600 });
            launch = buildClaudeSpawn([
                "-p",
                "--model",
                "haiku",
                "--tools",
                "",
                "--setting-sources",
                "",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--permission-mode",
                "plan",
                "--strict-mcp-config",
                "--mcp-config",
                '{"mcpServers":{}}',
                "--system-prompt-file",
                promptPath,
            ]);
        }
        catch {
            cleanupDir();
            resolve(null);
            return;
        }
        let child;
        try {
            child = spawnClaude(launch, dir, env);
        }
        catch {
            cleanupDir();
            resolve(null);
            return;
        }
        let stopped = false;
        const stop = () => {
            if (stopped)
                return;
            stopped = true;
            if (child.pid !== undefined) {
                killProcessTreeSync(child.pid, "SIGKILL");
            }
            else {
                child.kill("SIGKILL");
            }
            child.stdout.destroy();
            child.unref();
        };
        const abort = () => {
            if (settled)
                return;
            stop();
            finish(null);
        };
        const timer = setTimeout(abort, timeoutMs);
        function finish(value) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
            cleanupDir();
        }
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            output += chunk;
            if (output.length > MODEL_OUTPUT_LIMIT) {
                abort();
            }
        });
        child.on("error", () => finish(null));
        child.on("close", (code) => finish(code === 0 ? output.trim() || null : null));
        child.stdin.on("error", abort);
        child.stdin.end(text);
    });
}
