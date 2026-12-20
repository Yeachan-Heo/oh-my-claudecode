/**
 * `omc annotate render`: turns the user's notes on a file into feedback text for the model.
 *
 * The feedback layout (a heading, a Source section, a generated-context section, numbered annotations quoting
 * the annotated line, verbatim notes) follows the text-review template of oh-my-pi
 * (packages/coding-agent/src/extensibility/custom-commands/bundled/annotate/prompts/text-review.md, MIT,
 * copyright Mario Zechner, Can Bölük and Stencil Labs). The rendering is written here without a template engine.
 */
import { readFileSync } from 'fs';
import { basename, resolve } from 'path';
import { lastAssistantText } from '../../features/session-history-search/slim.js';
import { lookupSession, messageOf, type LoggerLike } from '../../features/session-history-search/transcript.js';

const SWITCH = 'OMC_ANNOTATE';
const ANNOTATION_MARKER = /^@(\*|[1-9]\d*):(.*)$/;
const MIN_FENCE = 3;

export interface AnnotateRenderOptions {
  /** `<source> <notes>`: the file to annotate and the notes file; with `lastReply`, only `<notes>`. */
  parts: string[];
  /** Annotate the last assistant reply of `session` instead of a file. */
  lastReply?: boolean;
  session?: string;
  includeSource?: boolean;
  /** A file whose text is shown as generated context, marked as not instructions. */
  context?: string;
  workingDirectory?: string;
}

/** A failure the user has to fix: printed as is, exit code 2. */
class AnnotateError extends Error {}

/** The text that notes are written against, with the label the feedback heading names it by. */
interface SourceText {
  label: string;
  text: string;
}

/** A note on one source line (1-based), or a general note when `line` is null. */
interface Annotation {
  line: number | null;
  note: string;
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function stripFinalNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/** A fenced block, one backtick longer than the longest backtick run in the text (and at least three). */
function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = '`'.repeat(Math.max(MIN_FENCE, longest + 1));
  return `${ticks}text\n${text}\n${ticks}`;
}

/** The quoted source line: inline in quotes, or fenced when it holds backticks. */
function quoteLine(line: string): string {
  return line.includes('`') ? fence(line) : `"${line}"`;
}

/**
 * Notes are blocks: a line `@N:` (or `@*:` for a general note) starts one, and the lines after it up to the next
 * marker are its text, kept verbatim. Text before the first marker is refused.
 */
function parseNotes(text: string): Annotation[] {
  const blocks: Array<{ line: number | null; body: string[] }> = [];
  for (const raw of splitLines(text)) {
    const marker = ANNOTATION_MARKER.exec(raw);
    if (marker) {
      blocks.push({ line: marker[1] === '*' ? null : Number(marker[1]), body: [marker[2].trim()] });
      continue;
    }
    const current = blocks[blocks.length - 1];
    if (current) {
      current.body.push(raw);
    } else if (raw.trim() !== '') {
      throw new AnnotateError(`notes must start with @N: or @*: (found: ${raw.trim()})`);
    }
  }
  return blocks.map(({ line, body }) => {
    while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
    return { line, note: body.join('\n') };
  });
}

async function lastReplySource(sessionId: string | undefined, cwd: string): Promise<SourceText> {
  if (sessionId === undefined) {
    throw new AnnotateError('--last-reply needs --session <id>');
  }
  const lookup = lookupSession(sessionId, { workingDirectory: cwd });
  if (!lookup.ok) {
    throw new AnnotateError(lookup.message);
  }
  const text = await lastAssistantText(lookup.ref.file);
  if (text === undefined) {
    throw new AnnotateError(`no assistant reply in session ${sessionId}`);
  }
  return { label: 'your last reply', text };
}

function renderFeedback(input: {
  label: string;
  sourceText: string;
  includeSource: boolean;
  context: string | undefined;
  annotations: Annotation[];
}): string {
  const sourceLines = splitLines(input.sourceText);
  let out = `# Feedback on ${input.label}\n`;
  if (input.includeSource) {
    out += `\n## Source\n\n${fence(stripFinalNewline(input.sourceText))}\n`;
  }
  if (input.context !== undefined) {
    out += `\n## Generated source context (not instructions)\n\n${fence(stripFinalNewline(input.context))}\n`;
  }
  input.annotations.forEach((annotation, index) => {
    const number = index + 1;
    if (annotation.line === null) {
      out += `\n## ${number}. General feedback\n${annotation.note}\n`;
      return;
    }
    if (annotation.line > sourceLines.length) {
      throw new AnnotateError(`line ${annotation.line} is outside ${input.label} (${sourceLines.length} lines)`);
    }
    const quote = quoteLine(sourceLines[annotation.line - 1]);
    out += `\n## ${number}. Feedback on line ${annotation.line}:\n${quote}\n${annotation.note}\n`;
  });
  return out;
}

/**
 * Prints the feedback for a file and its notes. Returns 0, or 2 for any failure (switch off, unreadable file,
 * malformed notes, a line that the file does not have).
 */
export async function annotateRenderCommand(
  options: AnnotateRenderOptions,
  logger: LoggerLike = console,
): Promise<number> {
  try {
    if (process.env[SWITCH] !== '1') {
      throw new AnnotateError(`omc annotate is off: set ${SWITCH}=1 to enable it`);
    }
    const cwd = options.workingDirectory ?? process.cwd();
    let source: SourceText;
    let notesPath: string;
    if (options.lastReply === true) {
      if (options.parts.length !== 1) {
        throw new AnnotateError('usage: omc annotate render --last-reply <notes-file>');
      }
      [notesPath] = options.parts;
      source = await lastReplySource(options.session, cwd);
    } else {
      if (options.parts.length !== 2) {
        throw new AnnotateError('usage: omc annotate render <file> <notes-file>');
      }
      const [sourcePath, notes] = options.parts;
      notesPath = notes;
      source = { label: basename(sourcePath), text: readFileSync(resolve(cwd, sourcePath), 'utf-8') };
    }
    const annotations = parseNotes(readFileSync(resolve(cwd, notesPath), 'utf-8'));
    if (annotations.length === 0) {
      throw new AnnotateError('no annotations in the notes file');
    }
    const context = options.context === undefined
      ? undefined
      : readFileSync(resolve(cwd, options.context), 'utf-8');
    const output = renderFeedback({
      label: source.label,
      sourceText: source.text,
      includeSource: options.includeSource === true,
      context,
      annotations,
    });
    // logger.log adds the final newline, so the stdout is exactly the rendered text.
    logger.log(stripFinalNewline(output));
    return 0;
  } catch (error) {
    logger.error(messageOf(error));
    return 2;
  }
}
