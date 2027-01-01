/**
 * Writes the phrasings file used by the memory comparison. A model sees only the text of each question and writes
 * PHRASINGS_PER_QUESTION other ways to ask it. Run by hand from the repository root:
 *   npx tsx tests/memory-compare/phrasings.ts --model <name> --command "<shell command>" [--batch <size>]
 * The command gets the prompt on standard input and writes a JSON list on standard output. It must answer without tools:
 * it runs in an empty temporary folder that is removed after the run, so it sees only the prompt. Relative paths in
 * --command are resolved against the folder the script starts from; see absoluteCommand. Progress is kept next to the
 * output, so a run that stops can resume without sending the finished questions again. The output holds the model name,
 * the count of questions and a checksum of their texts; a changed text makes the output stale.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PHRASINGS_PER_QUESTION = 4;
export const DEFAULT_BATCH_SIZE = 20;

const USAGE = 'usage: phrasings.ts --model <name> --command <shell command> [--batch <size>]';
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const OUT_FILE = join(FIXTURES, 'memory-compare', 'phrasings.json');
const PROGRESS_FILE = join(FIXTURES, 'memory-compare', 'phrasings.progress.json');
export const QUESTION_FILES = [
  ...['pl', 'en', 'de', 'es', 'tr', 'ar', 'ja', 'zh', 'ko'].map(lang => join(FIXTURES, 'memory-compare', `${lang}.json`)),
  ...['pl', 'en', 'de', 'es', 'ja', 'tr', 'zh', 'ar'].map(lang => join(FIXTURES, 'memory-eval', `${lang}.json`)),
];
/** Field names the phrasings file uses for itself; no question may take one of them as its id. */
const RESERVED = ['model', 'questions', 'questionsSha256'];

/** A question as the model sees it: the id stays with the script, only the text is sent. */
export interface Question {
  id: string;
  text: string;
}

interface Answer {
  questionSha256: string;
  phrasings: string[];
}

interface Progress {
  model: string;
  answers: Record<string, Answer>;
}

export interface GenerateOptions {
  questions: readonly Question[];
  model: string;
  batchSize: number;
  outFile: string;
  progressFile: string;
  /** Sends one prompt and returns the reply. */
  send: (prompt: string) => Promise<string>;
  /** Receives progress lines: counts and batch numbers only, never question text. */
  log: (line: string) => void;
}

export interface GenerateResult {
  status: 'up-to-date' | 'written';
  batches: number;
}

export interface CliOptions {
  model: string;
  command: string;
  batchSize: number;
}

function fail(label: string, message: string): never {
  throw new Error(`${label}: ${message}`);
}

function objectOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(label, 'expected an object');
  return value as Record<string, unknown>;
}

/** Reads a file; the error names the label only, never the path. */
function readText(file: string, label: string): string {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return fail(label, 'cannot be read');
  }
}

/** Parses JSON; the error names the label only, never the text. */
function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail(label, 'is not valid JSON');
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function hashOf(question: Question): string {
  return sha256(JSON.stringify([question.id, question.text]));
}

/** Checksum of all question ids and texts, independent of the order of the questions. */
export function questionsSha256(questions: readonly Question[]): string {
  const pairs = questions.map((question): [string, string] => [question.id, question.text]);
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(pairs));
}

/** Reads the queries of each file. Only the id and text of a query are kept: entries and answers are not read. */
export function loadQuestions(files: readonly string[]): Question[] {
  const questions: Question[] = [];
  const ids = new Set<string>();
  for (const file of files) {
    const label = basename(file);
    const parsed = objectOf(parseJson(readText(file, label), label), label);
    if (!Array.isArray(parsed.queries)) fail(label, 'queries must be a list');
    for (const raw of parsed.queries as unknown[]) {
      const query = objectOf(raw, label);
      const id = query.id;
      const text = query.text;
      if (typeof id !== 'string' || typeof text !== 'string') fail(label, 'every query needs a string id and text');
      if (text.trim() === '') fail(label, `question ${id} has an empty text`);
      if (RESERVED.includes(id) || ids.has(id)) fail(label, `question id ${id} is not unique`);
      ids.add(id);
      questions.push({ id, text });
    }
  }
  return questions;
}

/** The prompt: the numbered question texts and the instructions. It names no id and holds no answer. */
export function buildPrompt(texts: readonly string[]): string {
  return [
    `Below are ${texts.length} numbered questions. For each question, write ${PHRASINGS_PER_QUESTION} other ways to ask the same thing.`,
    'Write every phrasing in the language of its question. Do not translate, answer, or explain.',
    `Reply with only a JSON array with one element per question, in the same order. Each element is an array of exactly ${PHRASINGS_PER_QUESTION} strings.`,
    '',
    ...texts.map((text, index) => `${index + 1}. ${text}`),
  ].join('\n');
}

/** The texts of one question's phrasings, trimmed, or null when the list does not have the right shape. */
function textsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length !== PHRASINGS_PER_QUESTION) return null;
  const texts: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    texts.push(item.trim());
  }
  return texts;
}

/** Reads a reply: a JSON list with one item per question, each item a list of phrasings. A code fence is allowed. */
export function parseAnswer(reply: string, expected: number): string[][] {
  const trimmed = reply.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    throw new Error('model answer is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== expected) {
    throw new Error(`model answer must be a list of ${expected} items`);
  }
  return (parsed as unknown[]).map((item, index) => {
    const texts = textsOf(item);
    if (texts === null) {
      throw new Error(`model answer item ${index + 1} must hold ${PHRASINGS_PER_QUESTION} non-empty texts`);
    }
    return texts;
  });
}

/**
 * Makes the relative paths of a command absolute, because the command does not start in the folder it was typed in.
 * A word that names an existing file or folder under `baseDir` is replaced by its absolute path in double quotes.
 * Quoted words are left as they are, so a relative path that needs quotes must be given as an absolute path.
 */
export function absoluteCommand(command: string, baseDir: string): string {
  return command.replace(/\S+/g, word => {
    if (!/[\\/]/.test(word) || !existsSync(resolve(baseDir, word))) return word;
    return `"${resolve(baseDir, word)}"`;
  });
}

/**
 * Sends a prompt to a shell command on standard input and returns what the command writes to standard output.
 * The command starts in `cwd`.
 */
export function commandModel(command: string, cwd: string): (prompt: string) => Promise<string> {
  return prompt =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(command, { shell: true, cwd, stdio: ['pipe', 'pipe', 'inherit'] });
      let output = '';
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (part: string) => {
        output += part;
      });
      // A command that exits before reading its input is reported through its exit code.
      child.stdin.on('error', () => {});
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code === 0) resolvePromise(output);
        else reject(new Error(`model command stopped with ${code === null ? `signal ${signal}` : `code ${code}`}`));
      });
      child.stdin.end(prompt);
    });
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += size) batches.push(items.slice(start, start + size));
  return batches;
}

/** Reads saved progress. Progress of another model is not reused; a damaged file stops the run. */
function readProgress(file: string, model: string): Map<string, Answer> {
  const done = new Map<string, Answer>();
  if (!existsSync(file)) return done;
  const saved = objectOf(parseJson(readText(file, 'progress'), 'progress'), 'progress');
  if (saved.model !== model) return done;
  const answers = objectOf(saved.answers, 'progress');
  for (const [id, value] of Object.entries(answers)) {
    const entry = objectOf(value, 'progress');
    const questionSha256 = entry.questionSha256;
    const phrasings = textsOf(entry.phrasings);
    if (typeof questionSha256 !== 'string' || phrasings === null) {
      fail('progress', 'a saved answer is not valid; delete the progress file to start over');
    }
    done.set(id, { questionSha256, phrasings });
  }
  return done;
}

/** The answers that belong to the current text of their question. */
function currentAnswers(questions: readonly Question[], done: ReadonlyMap<string, Answer>): Map<string, Answer> {
  const current = new Map<string, Answer>();
  for (const question of questions) {
    const answer = done.get(question.id);
    if (answer !== undefined && answer.questionSha256 === hashOf(question)) current.set(question.id, answer);
  }
  return current;
}

function writeJson(file: string, value: unknown): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

/** True when the output was made by this model from these exact question texts. */
function isUpToDate(outFile: string, model: string, checksum: string): boolean {
  if (!existsSync(outFile)) return false;
  try {
    const saved = objectOf(JSON.parse(readFileSync(outFile, 'utf-8')), 'phrasings');
    return saved.model === model && saved.questionsSha256 === checksum;
  } catch {
    return false;
  }
}

/**
 * Writes the phrasings file. Questions already answered for their current text are not sent again; the rest go in
 * batches of `batchSize`, and progress is saved after each batch. A stale output file is removed before anything is sent.
 */
export async function generatePhrasings(options: GenerateOptions): Promise<GenerateResult> {
  const { questions, model, batchSize, outFile, progressFile, send, log } = options;
  const checksum = questionsSha256(questions);
  if (isUpToDate(outFile, model, checksum)) return { status: 'up-to-date', batches: 0 };
  rmSync(outFile, { force: true });

  const done = readProgress(progressFile, model);
  const current = currentAnswers(questions, done);
  const pending = questions.filter(question => !current.has(question.id));
  const batches = chunk(pending, batchSize);
  const characters = pending.reduce((sum, question) => sum + [...question.text].length, 0);
  log(
    `questions: ${questions.length}, done: ${current.size}, to send: ${pending.length}, batches: ${batches.length}, characters: ${characters}`,
  );

  for (const [index, batch] of batches.entries()) {
    const answers = parseAnswer(await send(buildPrompt(batch.map(question => question.text))), batch.length);
    batch.forEach((question, position) => {
      const phrasings = answers[position];
      if (phrasings === undefined) fail('phrasings', 'a batch got fewer answers than questions');
      done.set(question.id, { questionSha256: hashOf(question), phrasings });
    });
    const saved: Progress = { model, answers: Object.fromEntries(currentAnswers(questions, done)) };
    writeJson(progressFile, saved);
    log(`batch ${index + 1} of ${batches.length} done`);
  }

  const answered = currentAnswers(questions, done);
  const lists: Record<string, string[]> = {};
  for (const question of questions) {
    const answer = answered.get(question.id);
    if (answer === undefined) fail('phrasings', 'a question has no phrasings');
    lists[question.id] = answer.phrasings;
  }
  writeJson(outFile, { model, questions: questions.length, questionsSha256: checksum, ...lists });
  rmSync(progressFile, { force: true });
  return { status: 'written', batches: batches.length };
}

/** Reads the command line: --model and --command are required, --batch is a positive whole number. */
export function parseArgs(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !flag.startsWith('--') || value === undefined) throw new Error(USAGE);
    if (!['model', 'command', 'batch'].includes(flag.slice(2))) throw new Error(USAGE);
    values.set(flag.slice(2), value);
  }
  const model = values.get('model');
  const command = values.get('command');
  if (model === undefined || model.trim() === '' || command === undefined || command.trim() === '') {
    throw new Error(USAGE);
  }
  const batchSize = Number(values.get('batch') ?? DEFAULT_BATCH_SIZE);
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('batch must be a whole number of at least 1');
  return { model, command, batchSize };
}

async function main(): Promise<void> {
  const { model, command, batchSize } = parseArgs(process.argv.slice(2));
  const workdir = realpathSync.native(mkdtempSync(join(tmpdir(), 'phrasings-model-')));
  try {
    const result = await generatePhrasings({
      questions: loadQuestions(QUESTION_FILES),
      model,
      batchSize,
      outFile: OUT_FILE,
      progressFile: PROGRESS_FILE,
      send: commandModel(absoluteCommand(command, process.cwd()), workdir),
      log: line => {
        process.stderr.write(`${line}\n`);
      },
    });
    process.stderr.write(
      result.status === 'up-to-date'
        ? 'phrasings file is up to date; nothing was sent\n'
        : 'wrote tests/fixtures/memory-compare/phrasings.json\n',
    );
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
