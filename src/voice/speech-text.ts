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
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { childEnv } from "../utils/windows-search.js";
import { readVoiceConfig } from "./config.js";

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

interface Phrases {
  link: string;
  code(lang: string, lines: number): string;
  table(rows: number): string;
}

function plural(n: number, one: string, few: string, many: string): string {
  if (n === 1) return one;
  const mod10 = n % 10;
  const mod100 = n % 100;
  return mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? few : many;
}

const EN: Phrases = {
  link: "link",
  code: (lang, lines) =>
    `Code block, ${lang ? `${lang}, ` : ""}${lines} ${lines === 1 ? "line" : "lines"}.`,
  table: (rows) => `Table, ${rows} ${rows === 1 ? "row" : "rows"}.`,
};

const PL: Phrases = {
  link: "odnośnik",
  code: (lang, lines) =>
    `Blok kodu, ${lang ? `${lang}, ` : ""}${lines} ${plural(lines, "linia", "linie", "linii")}.`,
  table: (rows) => `Tabela, ${rows} ${plural(rows, "wiersz", "wiersze", "wierszy")}.`,
};

function phrasesFor(lang: string): Phrases {
  return lang.toLowerCase().startsWith("pl") ? PL : EN;
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const HORIZONTAL_RULE = /^\s*([-*_]\s*){3,}$/;
const URL = /https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]]/g;

function isFenceClose(line: string, marker: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && trimmed === marker[0].repeat(trimmed.length);
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 1 && trimmed.startsWith("|") && trimmed.endsWith("|");
}

function isTableSeparator(line: string): boolean {
  return /^\|[\s:|-]*-[\s:|-]*\|$/.test(line.trim());
}

/** Adds the sentence end a line needs before it is joined with the next one. */
function sentence(text: string): string {
  const trimmed = text.trim();
  if (/[.!?]$/.test(trimmed)) return trimmed;
  return `${trimmed.replace(/[:;,]+$/, "")}.`;
}

/** Inline code: a path is spoken as its file name, other code as written. */
function spokenCode(code: string): string {
  const withoutTrailingSlash = code.replace(/\/+$/, "");
  if (withoutTrailingSlash.includes("/") && !/\s/.test(withoutTrailingSlash)) {
    const name = withoutTrailingSlash.slice(withoutTrailingSlash.lastIndexOf("/") + 1);
    if (name) return name;
  }
  return code;
}

function speakLine(line: string, phrases: Phrases): string {
  let text = line.trim();
  if (HORIZONTAL_RULE.test(text)) return "";
  text = text
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^([-*+]|\d+[.)])\s+/, "")
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1")
    .replace(URL, phrases.link)
    .replace(/`([^`]+)`/g, (_match, code: string) => spokenCode(code))
    .replace(/\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~/g, (_match, a?: string, b?: string, c?: string) => a ?? b ?? c ?? "")
    .replace(/\*([^*\s][^*]*)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  return sentence(text);
}

/**
 * Deterministic speech text for a reply. Returns "" when the reply has no prose
 * (only code blocks, tables or markup).
 */
export function toSpeech(text: string, lang: string): string {
  const phrases = phrasesFor(lang);
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let prose = false;

  for (let i = 0; i < lines.length; ) {
    const fence = FENCE_OPEN.exec(lines[i]);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], marker)) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence, or the end of the text when it is missing
      out.push(phrases.code(fence[2], body.length));
      continue;
    }

    if (isTableRow(lines[i])) {
      let end = i;
      while (end < lines.length && isTableRow(lines[end])) end++;
      const rows = lines.slice(i, end);
      const hasHeader = rows.length >= 2 && isTableSeparator(rows[1]);
      out.push(phrases.table(hasHeader ? rows.length - 2 : rows.length));
      i = end;
      continue;
    }

    const spoken = speakLine(lines[i], phrases);
    if (spoken) {
      out.push(spoken);
      prose = true;
    }
    i++;
  }

  return prose ? out.join(" ") : "";
}

export interface SpeechTextOptions {
  env?: NodeJS.ProcessEnv;
  /** Limit for the model variant; the deterministic text is used past it. */
  timeoutMs?: number;
}

/**
 * Speech text for the configured variant. The model variant runs only with
 * OMC_VOICE_REWRITE=model; any failure there yields the deterministic text.
 */
export async function speechText(text: string, lang: string, options: SpeechTextOptions = {}): Promise<string> {
  const deterministic = toSpeech(text, lang);
  if (!usesModelRewrite(options.env ?? process.env) || deterministic === "") return deterministic;
  const modelText = await rewriteWithModel(text, options.env ?? process.env, options.timeoutMs ?? MODEL_TIMEOUT_MS);
  return modelText ?? deterministic;
}

function usesModelRewrite(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_VOICE_REWRITE === "model";
}

/**
 * Runs `claude -p` with the rewrite prompt. Resolves null on error, non-zero exit, empty output, timeout or an over-long reply.
 *
 * The reply text is untrusted input (it can quote web pages or files), so the call gets the provider advisor's restriction
 * set: no tools, no project or user settings, no slash commands, no MCP servers, plan permission mode. It runs in an empty
 * directory, so project settings of the speaking session are not read. On POSIX the call is its own process group, and a
 * timeout or an over-long reply kills the whole group: `claude` may be a shim whose child keeps the output pipe open.
 */
function rewriteWithModel(text: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let dir: string;
    try {
      dir = mkdtempSync(join(tmpdir(), "omc-speech-"));
    } catch {
      resolve(null);
      return;
    }
    const child = spawn(
      "claude",
      [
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
        "--system-prompt",
        SPEECH_REWRITE_PROMPT,
      ],
      {
        cwd: dir,
        env: childEnv({ ...env, DISABLE_OMC: "1" }),
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const stop = (): void => {
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group has already ended.
        }
      } else {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      stop();
      finish(null);
    }, timeoutMs);
    function finish(value: string | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      // Best effort: a directory still in use (Windows) must not throw out of an event or timer callback.
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // The temporary directory is left behind.
      }
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MODEL_OUTPUT_LIMIT) {
        stop();
        finish(null);
      }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? output.trim() || null : null));
    child.stdin.on("error", () => finish(null));
    child.stdin.end(text);
  });
}

/** Speech settings a reply can set with a directive. The engine uses `voice`; the others are parsed and kept. */
export interface TtsOverrides {
  voice?: string;
  model?: string;
  speed?: number;
  language?: string;
}

export interface TtsDirectives {
  /** The reply without the directives and the text blocks: what is shown. */
  visible: string;
  /** What is spoken: the text blocks when there are any, else the visible text. */
  speech: string;
  overrides: TtsOverrides;
}

const TEXT_BLOCK = /\[\[tts:text\]\]([\s\S]*?)\[\[\/tts:text\]\]/g;
const DIRECTIVE = /\[\[tts:([^\]]*)\]\]/g;
const DIRECTIVE_KEYS = ["voice", "model", "speed", "language"] as const;
/** Keys that are parsed and kept, but the voice engine does not use them yet. */
const UNUSED_DIRECTIVE_KEYS: readonly string[] = ["model", "speed", "language"];
/** A voice name from a reply: no path, no option, no space. */
const VOICE_NAME = /^\w[\w.-]*$/;
/** Stands in for a removed directive or block until its line is judged. */
const REMOVED = "\u0000";

function applyDirective(body: string, overrides: TtsOverrides): void {
  for (const token of body.trim().split(/\s+/)) {
    if (token === "") continue;
    const eq = token.indexOf("=");
    if (eq <= 0) {
      console.warn(`[tts] directive "${token}" has no key=value form; ignored`);
      continue;
    }
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (!(DIRECTIVE_KEYS as readonly string[]).includes(key)) {
      console.warn(`[tts] directive key "${key}" is not supported; ignored`);
      continue;
    }
    if (UNUSED_DIRECTIVE_KEYS.includes(key)) {
      console.warn(`[tts] directive ${key} is kept, but the voice engine does not use it yet`);
    }
    if (key === "speed") {
      const speed = Number(value);
      if (Number.isFinite(speed) && speed > 0) overrides.speed = speed;
      else console.warn(`[tts] directive speed "${value}" is not a positive number; ignored`);
      continue;
    }
    if (value === "") {
      console.warn(`[tts] directive ${key} has no value; ignored`);
      continue;
    }
    if (key === "voice" && !VOICE_NAME.test(value)) {
      console.warn(`[tts] directive voice "${value}" is not a plain voice name; ignored`);
      continue;
    }
    overrides[key as "voice" | "model" | "language"] = value;
  }
}

/**
 * The `[[tts:...]]` directives of a reply. `[[tts:key=value ...]]` sets speech overrides (voice, model, speed,
 * language; other keys are skipped with a warning). `[[tts:text]]...[[/tts:text]]` gives the text that is spoken.
 * A line that held only directives or blocks is dropped from the visible text. Code blocks are kept as they are.
 * The directive syntax follows the TTS commands page of openclaw (docs/tools/tts/commands.md, MIT licence).
 */
export function parseTtsDirectives(text: string): TtsDirectives {
  const overrides: TtsOverrides = {};
  const blocks: string[] = [];
  const out: string[] = [];
  let prose: string[] = [];
  let fence: string | undefined;

  const flushProse = (): void => {
    const marked = prose
      .join("\n")
      .replace(TEXT_BLOCK, (_match, content: string) => {
        blocks.push(content.trim());
        return REMOVED;
      })
      .replace(DIRECTIVE, (_match, body: string) => {
        applyDirective(body, overrides);
        return REMOVED;
      });
    for (const line of marked.split("\n")) {
      if (!line.includes(REMOVED)) {
        out.push(line);
        continue;
      }
      const rest = line.split(REMOVED).join("");
      if (rest.trim() !== "") out.push(rest);
    }
    prose = [];
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (fence !== undefined) {
      out.push(line);
      if (isFenceClose(line, fence)) fence = undefined;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      flushProse();
      fence = open[1];
      out.push(line);
      continue;
    }
    prose.push(line);
  }
  flushProse();

  const visible = out.join("\n");
  return {
    visible,
    speech: blocks.length > 0 ? blocks.join("\n") : visible,
    overrides,
  };
}

/**
 * Cuts speech text to `max` characters: after the last sentence end in the second half of the limit, else at a word
 * boundary. The sentence end is read from the whole text, so a dot at the edge of the limit inside a number is not one.
 */
export function cutSpeechText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = -1;
  for (const match of text.matchAll(/[.!?…](?=\s|$)/g)) {
    const after = match.index + 1;
    if (after > max) break;
    if (after > max / 2) end = after;
  }
  if (end > 0) return text.slice(0, end);
  const head = text.slice(0, max);
  const space = head.search(/\s\S*$/);
  return space > 0 ? head.slice(0, space) : head;
}

export const DEFAULT_MAX_SPEECH_LENGTH = 1500;

/** voice.maxLength from the configuration: a whole number from 100 to 4096, else the default with a warning. */
export function maxSpeechLength(): number {
  const value = readVoiceConfig().maxLength;
  if (value === undefined) return DEFAULT_MAX_SPEECH_LENGTH;
  if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 4096) return value;
  console.warn(`[tts] voice.maxLength must be a whole number from 100 to 4096; using ${DEFAULT_MAX_SPEECH_LENGTH}`);
  return DEFAULT_MAX_SPEECH_LENGTH;
}
