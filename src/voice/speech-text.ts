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

/** Runs `claude -p` with the rewrite prompt. Resolves null on error, non-zero exit or timeout. */
function rewriteWithModel(text: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    const child = spawn(
      "claude",
      ["-p", "--model", "haiku", "--no-session-persistence", "--system-prompt", SPEECH_REWRITE_PROMPT],
      { env: { ...env, DISABLE_OMC: "1" }, stdio: ["pipe", "pipe", "ignore"] },
    );
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    function finish(value: string | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? output.trim() : null));
    child.stdin.on("error", () => finish(null));
    child.stdin.end(text);
  });
}
