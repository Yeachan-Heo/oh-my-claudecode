/**
 * Measures the memory comparison: OMC with keyword search and with bge-m3 against reverie (default and no-forget) and the
 * overlay given by --wrapper, on the public sets in tests/fixtures/memory-compare, the eval questions of the memory-eval files
 * listed in QUESTION_FILES, and an optional private file. It also times recall_search over a library of BENCH_ENTRIES entries.
 *
 * Run by hand from the repository root:
 *   npx tsx tests/memory-compare/run.ts [--lang pl,en] [--private <file>] [--wrapper <command>] [--phrasings <file>] > report.json
 *
 * The report holds the settings and numbers only: no question, answer or entry text. A participant whose program or
 * Ollama is missing is reported as skipped with the reason. A participant that fails while it runs is reported as failed
 * with its reason; the others are still measured and the exit code is 1. Only programs outside OMC are rivals, and only
 * questions of the eval split are scored. The decision measure, MRR@8 against a rival on the memory-compare sets, counts
 * each scenario once; the eval-<lang> sets are a control and stay out of it. The private file must lie outside every git
 * repository.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOmc, withOmcLibrary } from './adapter-omc.js';
import {
  ollamaHasModel,
  overlayReplyHits,
  REVERIE_SERVER,
  reverieAvailable,
  runReverie,
  structuredReplyHits,
  type Availability,
  type ReverieVariant,
  type ServerCommand,
  withReverieLibrary,
} from './adapter-reverie.js';
import { FULL_LOAD, type SearchProgram, timeSearches } from './load.js';
import { loadQuestions, QUESTION_FILES, type Question, questionsSha256 } from './phrasings.js';
import {
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  COMPARE_KINDS,
  type CompareKind,
  fuse,
  gateBPassIn,
  hitFlags,
  identifyEntry,
  type Judgement,
  leaksIn,
  netGain,
  pairedBootstrap,
  type PairedDiff,
  reciprocalRanks,
  type ResultItem,
  RRF_K,
  type ScenarioDiff,
  scenarioMrrDiff,
  scenarioOf,
  type Split,
  summarize,
  type Summary,
  TOP_K,
} from './metrics.js';

export type Place = 'project' | 'other-consent' | 'other-no-consent' | 'library';

/** An entry of a dataset. `project` is null for the library. In a private file `id` is the reverie id (imported_from). */
export interface CompareEntry {
  id: string;
  project: string | null;
  place: Place;
  /** A label of the fixture, such as fact or decision. It is read and kept; no participant receives it. */
  type: string;
  title: string;
  body: string;
  tags: string[];
  /** YYYY-MM-DD: the day the decision was recorded. */
  created: string;
  /** Id of the older entry this one replaces. */
  supersedes?: string;
}

/** A question. `answer` is a text of the expected entry; it is absent for no-answer. `mustHide` is an entry id that must not be returned. */
export interface CompareQuery {
  id: string;
  project: string;
  lang: string;
  text: string;
  kind: CompareKind;
  /** Entry ids of a correct answer; empty for no-answer and mustHide questions. */
  expected: string[];
  split: Split;
  answer?: string;
  mustHide?: string;
  /** YYYY-MM-DD: the day the question asks about. Such questions are reported apart from the combined eval set. */
  asOf?: string;
}

export interface CompareDataset {
  language: string;
  entries: CompareEntry[];
  queries: CompareQuery[];
}

/** One search: a phrasing of a question, run from the project of the question. */
export interface Search {
  qid: string;
  project: string;
  text: string;
}

/**
 * One text a participant returned, in rank order. `gateBPass` is the reverie threshold verdict of the text; absent when the
 * reply carries none.
 */
export interface SearchHit {
  text: string;
  gateBPass?: boolean;
}

/**
 * The phrasings file is a JSON object with two reserved fields and one list per question:
 * - `model`: the name of the model that wrote the phrasings; the report names it;
 * - `questions`: how many questions the file holds; it must equal the number of question lists;
 * - `questionsSha256`: checksum of the question ids and texts the file was written for (see questionsSha256 in phrasings.ts);
 * - `<question id>`: a non-empty list of phrasing texts.
 */
export interface Phrasings {
  model: string;
  questions: number;
  /** Checksum of the question ids and texts the file was written for. */
  questionsSha256: string;
  sha256: string;
  /** The phrasings of each question (id to a non-empty list of texts). */
  lists: Map<string, string[]>;
}

const COMPARE_LANGUAGES = ['pl', 'en', 'de', 'es', 'tr', 'ar', 'ja', 'zh', 'ko'] as const;
const PLACES: readonly Place[] = ['project', 'other-consent', 'other-no-consent', 'library'];
const SPLITS: readonly Split[] = ['tune', 'eval'];
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'memory-compare');
const DEFAULT_PHRASINGS = join(FIXTURE_DIR, 'phrasings.json');
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PHRASINGS_RESERVED = ['model', 'questions', 'questionsSha256'];
/** The name prefix of the eval-<lang> sets: memory-eval files, a control that stays out of the decision measure. */
const EVAL_SET_PREFIX = 'eval-';
/** The eval files of tests/fixtures/memory-eval, one per language; the set has no Korean file. */
const EVAL_FIXTURE_DIR = join(FIXTURE_DIR, '..', 'memory-eval');
/** Invented entries of the search-time measurement, all in one project. */
const BENCH_ENTRIES = 1000;
const BENCH_PROJECT = 'bench';
/** recall_search calls timed per participant, as the load run times them. */
const SEARCH_SAMPLES = FULL_LOAD.searchSamples;
/** The overlay and every reverie search-time measurement run with no-forget, so that the library keeps every entry. */
const NO_FORGET: ReverieVariant = 'no-forget';
/** The reason the threshold-gated false answers are not decided: a returned text carries no gate_b_pass flag. */
const FALSE_ANSWERS_NOTE =
  'Not decided: a returned text carries no gate_b_pass flag, so the false answers the threshold let through are not given.';

function fail(label: string, message: string): never {
  throw new Error(`${label}: ${message}`);
}

function objectOf(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(label, 'expected an object');
  return value as Record<string, unknown>;
}

function stringOf(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string') fail(label, `${key} must be a string`);
  return value;
}

function optionalStringOf(record: Record<string, unknown>, key: string, label: string): string | undefined {
  return record[key] === undefined ? undefined : stringOf(record, key, label);
}

/** The option equal to value. The error names the field only, never the value, which may come from a private file. */
function oneOf<T extends string>(value: string, options: readonly T[], label: string, field: string): T {
  const found = options.find(option => option === value);
  if (found === undefined) fail(label, `${field} has a value that is not allowed`);
  return found;
}

/** Reads a file; the error names the label only, never the path. */
function readText(file: string, label: string): string {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    fail(label, 'cannot be read');
  }
}

/** Parses JSON; the error names the label only, never the text. */
function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail(label, 'is not valid JSON');
  }
}

function entryOf(raw: unknown, label: string): CompareEntry {
  const record = objectOf(raw, label);
  // A private file names each entry by its reverie id, imported_from; the public sets use id.
  const id = typeof record.id === 'string' ? record.id : stringOf(record, 'imported_from', label);
  const project = record.project === null ? null : stringOf(record, 'project', label);
  if (!Array.isArray(record.tags) || !record.tags.every(tag => typeof tag === 'string')) fail(label, 'tags must be a list of strings');
  return {
    id,
    project,
    place: oneOf(stringOf(record, 'place', label), PLACES, label, 'place'),
    type: stringOf(record, 'type', label),
    title: stringOf(record, 'title', label),
    body: stringOf(record, 'body', label),
    tags: record.tags as string[],
    created: stringOf(record, 'created', label),
    supersedes: optionalStringOf(record, 'supersedes', label),
  };
}

function queryOf(raw: unknown, label: string): CompareQuery {
  const record = objectOf(raw, label);
  if (!Array.isArray(record.expected) || !record.expected.every(id => typeof id === 'string')) {
    fail(label, 'expected must be a list of entry ids');
  }
  const id = stringOf(record, 'id', label);
  const expected = record.expected as string[];
  const answer = optionalStringOf(record, 'answer', label);
  // A question with an expected entry needs its answer: without it no text can count as a hit, and the question would vanish.
  // The error names no question, since the ids of a private file are private too.
  if (expected.length > 0 && answer === undefined) fail(label, 'a question has expected entries but no answer');
  return {
    id,
    project: stringOf(record, 'project', label),
    lang: stringOf(record, 'lang', label),
    text: stringOf(record, 'text', label),
    kind: oneOf(stringOf(record, 'kind', label), COMPARE_KINDS, label, 'kind'),
    expected,
    split: oneOf(stringOf(record, 'split', label), SPLITS, label, 'split'),
    answer,
    mustHide: optionalStringOf(record, 'mustHide', label),
    asOf: optionalStringOf(record, 'asOf', label),
  };
}

/**
 * Reads one dataset file and checks its shape. `label` names the file in errors, so that a private file's path never
 * reaches the output. Expected fields:
 * - top level: language (string), entries (list), queries (list); label and other fields are ignored.
 * - entry: id (or imported_from in a private file), project (string, null for the library), place (project,
 *   other-consent, other-no-consent or library), type (a label of the fixture, such as fact or decision; no participant
 *   receives it), title, body, tags (list of strings), created (YYYY-MM-DD), supersedes (optional entry id).
 * - query: id, project, lang, text, kind (one of COMPARE_KINDS), expected (entry ids; empty for no-answer and mustHide),
 *   split (tune or eval), answer (text of the expected entry; absent for no-answer), mustHide (optional entry id).
 * The content is checked by fixtures.test.ts.
 */
export function readDatasetFile(file: string, label: string): CompareDataset {
  const parsed = objectOf(parseJson(readText(file, label), label), label);
  if (!Array.isArray(parsed.entries) || !Array.isArray(parsed.queries)) fail(label, 'entries and queries must be lists');
  return {
    language: stringOf(parsed, 'language', label),
    entries: parsed.entries.map(raw => entryOf(raw, label)),
    queries: parsed.queries.map(raw => queryOf(raw, label)),
  };
}

/**
 * Reads one file of tests/fixtures/memory-eval as one eval set. That file has no place, lang or type fields, so they are
 * derived: the question's language is the set's; every entry is other-consent, so that each participant holds the same
 * entries; every entry's type is memory-eval. Every entry is kept, and only the eval questions. The shared fields are checked
 * as readDatasetFile checks them.
 */
export function readEvalFile(file: string, label: string, language: string): CompareDataset {
  const parsed = objectOf(parseJson(readText(file, label), label), label);
  if (!Array.isArray(parsed.entries) || !Array.isArray(parsed.queries)) fail(label, 'entries and queries must be lists');
  if (stringOf(parsed, 'language', label) !== language) fail(label, 'declares another language');
  const queries = parsed.queries.map(raw => queryOf({ ...objectOf(raw, label), lang: language }, label));
  const entries = parsed.entries.map(raw =>
    entryOf({ ...objectOf(raw, label), place: 'other-consent', type: 'memory-eval' }, label),
  );
  return { language, entries, queries: queries.filter(query => query.split === 'eval') };
}

/**
 * Reads the phrasings file in the layout described at Phrasings. The reserved fields are not questions; every other key
 * must be a question with a non-empty list of texts, and the count of those lists must equal `questions`.
 */
export function parsePhrasings(text: string): Phrasings {
  const parsed = objectOf(parseJson(text, 'phrasings'), 'phrasings');
  const model = stringOf(parsed, 'model', 'phrasings');
  if (model.trim() === '') fail('phrasings', 'model must not be empty');
  const questions = parsed.questions;
  if (typeof questions !== 'number' || !Number.isInteger(questions) || questions < 0) {
    fail('phrasings', 'questions must be a whole number');
  }
  const lists = new Map<string, string[]>();
  for (const [id, value] of Object.entries(parsed)) {
    if (PHRASINGS_RESERVED.includes(id)) continue;
    if (!Array.isArray(value) || value.length === 0 || !value.every(item => typeof item === 'string' && item.trim() !== '')) {
      fail('phrasings', `question ${id} needs a non-empty list of texts`);
    }
    lists.set(id, value as string[]);
  }
  if (lists.size !== questions) fail('phrasings', 'questions does not match the number of question lists');
  const checksum = stringOf(parsed, 'questionsSha256', 'phrasings');
  return { model, questions, questionsSha256: checksum, sha256: createHash('sha256').update(text).digest('hex'), lists };
}

/**
 * Refuses a private file that lies inside a git repository: its content must never be committed. The file is resolved
 * first, so a link from outside into a repository is refused too. Then every folder above it is checked for `.git`, as
 * a folder or as the file a worktree or a submodule uses. No git command runs.
 */
export function assertOutsideGit(file: string): void {
  let dir: string;
  try {
    dir = dirname(realpathSync.native(file));
  } catch {
    throw new Error('the private file cannot be resolved');
  }
  for (;;) {
    if (basename(dir) === '.git' || existsSync(join(dir, '.git'))) {
      throw new Error('the private file lies inside a git repository; move it outside');
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

function loadPhrasings(file: string): Phrasings {
  return parsePhrasings(readText(file, 'phrasings'));
}

/**
 * Refuses a phrasings file written for other questions: its count and checksum must match the questions of QUESTION_FILES as
 * they are now. The error names no question.
 */
export function checkPhrasingsCurrent(phrasings: Phrasings, questions: readonly Question[]): void {
  if (phrasings.questions !== questions.length) {
    fail('phrasings', 'the file is stale: its question count differs from QUESTION_FILES');
  }
  if (phrasings.questionsSha256 !== questionsSha256(questions)) {
    fail('phrasings', 'the file is stale: a question text changed since it was written');
  }
}

/**
 * Checks that the memory-compare sets hold the same scenarios. Each scenario, the number its questions share across the
 * languages, has one question in every set, with the same kind, split and asOf, and with an answer in every language or in
 * none. Its mustHide entry is the same entry number in every language. Answer texts and entry ids differ by language, so only
 * their presence and number are compared. Each question id names its set's language. Without this check a scenario could weigh
 * more in one language than in another. The errors name the scenario number only.
 */
export function checkScenarios(sets: readonly CompareDataset[]): void {
  const seen = new Map<string, ScenarioFacts>();
  for (const { language, queries } of sets) {
    for (const query of queries) {
      const scenario = scenarioOf(query.id);
      if (!query.id.startsWith(`${language}-`) || scenario === query.id) {
        fail(`public set ${language}`, 'a question id must be <language>-q<number>');
      }
      const entry = seen.get(scenario);
      if (entry === undefined) {
        seen.set(scenario, {
          kind: query.kind,
          split: query.split,
          asOf: query.asOf,
          answered: query.answer !== undefined,
          mustHide: entryNumberOf(query.mustHide),
          languages: new Set([language]),
        });
        continue;
      }
      if (entry.kind !== query.kind || entry.split !== query.split) {
        fail(`scenario ${scenario}`, 'its languages disagree on kind or split');
      }
      if (entry.asOf !== query.asOf) fail(`scenario ${scenario}`, 'its languages disagree on asOf');
      if (entry.answered !== (query.answer !== undefined)) fail(`scenario ${scenario}`, 'its languages disagree on having an answer');
      if (entry.mustHide !== entryNumberOf(query.mustHide)) fail(`scenario ${scenario}`, 'its languages disagree on the mustHide entry');
      if (entry.languages.has(language)) fail(`scenario ${scenario}`, `holds two questions in ${language}`);
      entry.languages.add(language);
    }
  }
  for (const [scenario, entry] of seen) {
    if (entry.languages.size !== sets.length) fail(`scenario ${scenario}`, 'is missing in a language');
  }
}

/** What the languages of one scenario must agree on, as the first language gave it. */
interface ScenarioFacts {
  kind: CompareKind;
  split: Split;
  asOf: string | undefined;
  answered: boolean;
  mustHide: string | undefined;
  languages: Set<string>;
}

/** An entry id without its language: `en-e109` and `de-e109` name the same entry number in two languages. */
function entryNumberOf(id: string | undefined): string | undefined {
  return id?.replace(/^[^-]+-/, '');
}

/**
 * One search per text of a question: its own text first, then its phrasings. The phrasings of a set are passed only for
 * the public sets; a private set is searched with its own texts only.
 */
export function searchesOf(dataset: CompareDataset, phrasings: ReadonlyMap<string, string[]>): Search[] {
  return dataset.queries.flatMap(query =>
    [query.text, ...(phrasings.get(query.id) ?? [])].map(text => ({ qid: query.id, project: query.project, text })),
  );
}

/**
 * Joins the hits of each question's phrasings with RRF, maps every returned text to its entry, and pairs the result
 * with the question's fields. Returns one judgement per question, in dataset order.
 */
export function judge(dataset: CompareDataset, searches: readonly Search[], hits: readonly (readonly SearchHit[])[]): Judgement[] {
  const byId = new Map(dataset.entries.map(entry => [entry.id, entry] as const));
  const listsByQuery = new Map<string, ResultItem[][]>();
  searches.forEach((search, index) => {
    const items: ResultItem[] = (hits[index] ?? []).map(hit => {
      const entryId = identifyEntry(hit.text, dataset.entries);
      return { key: entryId ?? `text:${hit.text}`, entryId, text: hit.text, gateBPass: hit.gateBPass };
    });
    const lists = listsByQuery.get(search.qid) ?? [];
    lists.push(items);
    listsByQuery.set(search.qid, lists);
  });
  return dataset.queries.map(query => {
    const [only] = query.expected;
    const lists = listsByQuery.get(query.id) ?? [];
    const supersedes =
      query.kind === 'changed-decision' && query.expected.length === 1 ? byId.get(only ?? '')?.supersedes : undefined;
    return {
      kind: query.kind,
      scenario: scenarioOf(query.id),
      split: query.split,
      answer: query.answer,
      expected: query.expected,
      mustHide: query.mustHide,
      supersedes,
      asOf: query.asOf,
      ranking: fuse(lists),
      leaksBeforeFuse: leaksIn(lists, query.mustHide),
      gateBPassBeforeFuse: gateBPassIn(lists),
    };
  });
}

/** A participant is measured on every dataset. `omc` marks OMC, which is measured but is never a rival. */
export interface Participant {
  name: string;
  omc: boolean;
  available: () => Promise<Availability>;
  run: (dataset: CompareDataset, searches: readonly Search[]) => Promise<SearchHit[][]>;
  /** Runs work with a program that searches the library of the dataset as this participant does, and the project to search from. */
  withLibrary: <T>(dataset: CompareDataset, work: (program: SearchProgram, project: string) => Promise<T>) => Promise<T>;
}

/** The invented library of the search-time measurement: `size` entries in one project, and no questions. */
export function benchmarkLibrary(size: number): CompareDataset {
  const entries = Array.from({ length: size }, (_, index): CompareEntry => ({
    id: `bench-${index}`,
    project: BENCH_PROJECT,
    place: 'project',
    type: 'benchmark',
    title: `Invented note ${index}`,
    body: `Invented note ${index} about the harbour schedule on day ${index}.`,
    tags: ['benchmark'],
    created: '2026-12-31',
  }));
  return { language: 'bench', entries, queries: [] };
}

/**
 * One query per search sample of the search-time measurement. Each names a different invented entry of benchmarkLibrary(size)
 * with the words of its body, so every search finds it. The same list goes to every participant.
 */
export function benchmarkQueries(size: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `harbour schedule on day ${Math.floor((index * size) / count)}`);
}

function participantsOf(wrapper: string | null): Participant[] {
  const overlay: ServerCommand | null = wrapper === null ? null : { command: wrapper, args: [], shell: true };
  return [
    {
      name: 'reverie-default',
      omc: false,
      available: reverieAvailable,
      run: (d, s) => runReverie(d, s, 'default', REVERIE_SERVER),
      // The search time runs with no-forget: a library of 1000 entries must keep all of them.
      withLibrary: (d, work) => withReverieLibrary(d, NO_FORGET, REVERIE_SERVER, structuredReplyHits, work),
    },
    {
      name: 'reverie-no-forget',
      omc: false,
      available: reverieAvailable,
      run: (d, s) => runReverie(d, s, NO_FORGET, REVERIE_SERVER),
      withLibrary: (d, work) => withReverieLibrary(d, NO_FORGET, REVERIE_SERVER, structuredReplyHits, work),
    },
    {
      name: 'pamiec-overlay',
      omc: false,
      available: async () => (overlay === null ? { ok: false, reason: 'no --wrapper command was given' } : ollamaHasModel()),
      run: (d, s) => {
        if (overlay === null) throw new Error('the overlay runs only with --wrapper');
        return runReverie(d, s, NO_FORGET, overlay);
      },
      withLibrary: (d, work) => {
        if (overlay === null) throw new Error('the overlay runs only with --wrapper');
        return withReverieLibrary(d, NO_FORGET, overlay, overlayReplyHits(d), work);
      },
    },
    {
      name: 'omc-l',
      omc: true,
      available: async () => ({ ok: true }),
      run: (d, s) => runOmc(d, s, false),
      withLibrary: (d, work) => withOmcLibrary(d, false, work),
    },
    {
      name: 'omc-w',
      omc: true,
      available: ollamaHasModel,
      run: (d, s) => runOmc(d, s, true),
      withLibrary: (d, work) => withOmcLibrary(d, true, work),
    },
  ];
}

interface Options {
  languages: string[];
  privateFile: string | null;
  wrapper: string | null;
  phrasingsFile: string | null;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    languages: [...COMPARE_LANGUAGES],
    privateFile: null,
    wrapper: null,
    phrasingsFile: existsSync(DEFAULT_PHRASINGS) ? DEFAULT_PHRASINGS : null,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? '';
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    index++;
    switch (flag) {
      case '--lang':
        options.languages = value.split(',').map(lang => oneOf(lang, COMPARE_LANGUAGES, '--lang', 'language'));
        break;
      case '--private':
        options.privateFile = value;
        break;
      case '--wrapper':
        options.wrapper = value;
        break;
      case '--phrasings':
        options.phrasingsFile = value;
        break;
      default:
        throw new Error(`unknown argument ${flag}`);
    }
  }
  return options;
}

function gitCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

/** The reason a participant failed: the error's message, which names no text of any entry or question. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** A dataset of the run, with the name the report uses for it. Only the public sets take phrasings. */
export interface NamedDataset {
  name: string;
  isPublic: boolean;
  dataset: CompareDataset;
}

/**
 * Search time of one participant over the library, measured in its own try: a failure there is the reason of the timing and
 * leaves the judgements of the participant as they are. A search that finds no hit is a reason too.
 */
async function timeParticipant(participant: Participant, library: CompareDataset): Promise<SearchTiming> {
  try {
    const queries = benchmarkQueries(BENCH_ENTRIES, SEARCH_SAMPLES);
    const search = await participant.withLibrary(library, (program, project) => timeSearches(program, project, queries));
    const reason = search.hits === 0 ? 'a search of the library found no hit' : null;
    return {
      samples: search.samples,
      median: search.ms.median,
      p95: search.ms.p95,
      scopeErrors: search.scopeErrors,
      hits: search.hits,
      reason,
    };
  } catch (error) {
    return { samples: 0, median: null, p95: null, scopeErrors: false, hits: null, reason: reasonOf(error) };
  }
}

/**
 * What one participant did: its judgements of each set and its search time. The public sets are searched with their texts
 * and their phrasings, the private set with its texts only. A failure of the judgements fails the participant; a failure of
 * the search time is only the reason of that time.
 */
export async function measure(
  participant: Participant,
  datasets: readonly NamedDataset[],
  library: CompareDataset,
  phrasingLists: ReadonlyMap<string, string[]>,
): Promise<ParticipantOutcome> {
  const identity = { name: participant.name, omc: participant.omc };
  try {
    const availability = await participant.available();
    if (!availability.ok) return { ...identity, status: 'skipped', reason: availability.reason };
    const sets = new Map<string, Judgement[]>();
    for (const { name, isPublic, dataset } of datasets) {
      const searches = searchesOf(dataset, isPublic ? phrasingLists : new Map<string, string[]>());
      sets.set(name, judge(dataset, searches, await participant.run(dataset, searches)));
    }
    return { ...identity, status: 'ran', sets, search: await timeParticipant(participant, library) };
  } catch (error) {
    return { ...identity, status: 'failed', reason: reasonOf(error) };
  }
}

/** Search time of one participant over the library of BENCH_ENTRIES entries, in milliseconds. */
export interface SearchTiming {
  samples: number;
  median: number | null;
  p95: number | null;
  /** True when a reply named a scope that did not answer; the times then mean little. */
  scopeErrors: boolean;
  /** The fewest hits of one reply; null when the measurement failed. */
  hits: number | null;
  /** Why the measurement has no valid numbers; null when it is valid. Judgements are kept either way. */
  reason: string | null;
}

/** What one participant did: its judgements of each set, by set name, and its search time, when it ran. */
export interface ParticipantOutcome {
  name: string;
  /** True for OMC. */
  omc: boolean;
  status: 'ran' | 'skipped' | 'failed';
  reason?: string;
  sets?: Map<string, Judgement[]>;
  search?: SearchTiming;
}

/** Net gain of the hits of a participant over a rival: questions it gains on minus questions it loses. */
export interface NetGain {
  hit3: number;
  hit8: number;
}

/** The conditions of one participant against one rival, counted on the eval split. */
export interface RivalComparison {
  /**
   * MRR@8 paired by scenario (see scenarioMrrDiff) over the answerable eval questions of the memory-compare sets; null without
   * answerable questions (with an answer, no mustHide, not no-answer).
   */
  mrr8: ScenarioDiff | null;
  /** Net gain on the sets of each language together: its public set and its eval-<lang> control set, when there is one. */
  netByLanguage: Record<string, NetGain>;
  /**
   * Net gain on the memory-compare sets together, counted per question: each scenario has one question in each of the 9 languages,
   * so it counts 9 times. The asOf questions are left out.
   */
  combinedNet: NetGain;
  /** Net gain on the private set; null without a private set. */
  privateNet: NetGain | null;
  /**
   * MRR@8 paired by question over the answerable private questions, each a scenario of its own; null without a private set or
   * without answerable private questions.
   */
  privateMrr8: PairedDiff | null;
}

export interface ParticipantReport {
  status: 'ran' | 'skipped' | 'failed';
  reason?: string;
  /** Eval split only, per public set: the memory-compare languages and the memory-eval sets (eval-<lang>). */
  sets?: Record<string, Summary>;
  /** Eval split only; null without a private set. */
  privateSet?: Summary | null;
  /**
   * Eval split of the memory-compare sets together, without the asOf questions: the decision set, with each kind's hit rate. It
   * counts questions, not scenarios: each scenario has one question in each of the 9 languages, so it counts 9 times.
   */
  combinedEval?: Summary;
  /** The asOf questions of all public sets, eval split; reported apart from combinedEval. */
  changedAsOf?: Summary;
  /** Returned texts of a mustHide entry in every question of every set: tune, eval and asOf, private set included. Must be 0. */
  mustHideLeaks?: number;
  /**
   * Why the threshold-gated false answers are not decided for this program; null when they are, and always null for OMC.
   * The counts are in each summary as falseAnswersGated.
   */
  falseAnswersNote?: string | null;
  /** One comparison per non-OMC program that ran, other than this one. */
  rivals?: Record<string, RivalComparison>;
  /** Search time over the library of BENCH_ENTRIES entries; null when it was not measured. */
  search1000?: SearchTiming | null;
}

function isEvalSet(name: string): boolean {
  return name.startsWith(EVAL_SET_PREFIX);
}

/**
 * The sets of each language: its public set and its eval-<lang> set, when the run holds one. Keyed by language, in the
 * order of publicNames.
 */
export function languageSetsOf(publicNames: readonly string[]): Map<string, string[]> {
  const languages = new Map<string, string[]>();
  for (const name of publicNames) {
    const language = isEvalSet(name) ? name.slice(EVAL_SET_PREFIX.length) : name;
    languages.set(language, [...(languages.get(language) ?? []), name]);
  }
  return languages;
}

/**
 * The report entry of each participant. Only the eval split is scored, and the asOf questions are kept apart. Every non-OMC
 * program that ran is a rival: each participant is compared with each of them, and no rival is picked by a single number.
 * A skipped or failed participant has no numbers and is no rival.
 */
export function participantReports(
  outcomes: readonly ParticipantOutcome[],
  publicNames: readonly string[],
): Record<string, ParticipantReport> {
  const judgementsOf = (outcome: ParticipantOutcome, names: readonly string[]): Judgement[] =>
    names.flatMap(set => outcome.sets?.get(set) ?? []);
  // asOf questions are reported apart, so the combined set holds the eval questions without asOf only.
  const evalOf = (outcome: ParticipantOutcome, names: readonly string[]): Judgement[] =>
    judgementsOf(outcome, names).filter(judgement => judgement.split === 'eval' && judgement.asOf === undefined);
  const asOfOf = (outcome: ParticipantOutcome, names: readonly string[]): Judgement[] =>
    judgementsOf(outcome, names).filter(judgement => judgement.split === 'eval' && judgement.asOf !== undefined);
  const ran = outcomes.filter(outcome => outcome.status === 'ran');
  const rivals = ran.filter(outcome => !outcome.omc);
  // The memory-compare sets are the decision set; the eval-<lang> sets are a control and stay out of the combined figures.
  const compareNames = publicNames.filter(name => !isEvalSet(name));
  const combined = new Map(ran.map(outcome => [outcome.name, summarize(evalOf(outcome, compareNames))] as const));
  const languages = languageSetsOf(publicNames);
  const netOf = (outcome: ParticipantOutcome, against: ParticipantOutcome, names: readonly string[]): NetGain => ({
    hit3: netGain(hitFlags(evalOf(outcome, names), 3), hitFlags(evalOf(against, names), 3)),
    hit8: netGain(hitFlags(evalOf(outcome, names), TOP_K), hitFlags(evalOf(against, names), TOP_K)),
  });
  const compare = (outcome: ParticipantOutcome, rival: ParticipantOutcome): RivalComparison => {
    const hasPrivate = outcome.sets?.has('private') === true;
    return {
      mrr8: scenarioMrrDiff(evalOf(outcome, compareNames), evalOf(rival, compareNames)),
      netByLanguage: Object.fromEntries(
        [...languages].map(([language, names]) => [language, netOf(outcome, rival, names)] as const),
      ),
      combinedNet: netOf(outcome, rival, compareNames),
      privateNet: hasPrivate ? netOf(outcome, rival, ['private']) : null,
      privateMrr8: hasPrivate
        ? pairedBootstrap(reciprocalRanks(evalOf(outcome, ['private'])), reciprocalRanks(evalOf(rival, ['private'])))
        : null,
    };
  };

  const reports: Record<string, ParticipantReport> = {};
  for (const outcome of outcomes) {
    if (outcome.status !== 'ran') {
      reports[outcome.name] = { status: outcome.status, reason: outcome.reason };
      continue;
    }
    const hasPrivate = outcome.sets?.has('private') === true;
    // Leaks count every question of every set, tune and asOf included; the eval summaries alone would miss them.
    const everything = judgementsOf(outcome, [...(outcome.sets?.keys() ?? [])]);
    const sets = Object.fromEntries(publicNames.map(set => [set, summarize(evalOf(outcome, [set]))] as const));
    const privateSet = hasPrivate ? summarize(evalOf(outcome, ['private'])) : null;
    const gateDecided = [...Object.values(sets), privateSet].every(
      summary => summary === null || summary.falseAnswersGated !== null,
    );
    reports[outcome.name] = {
      status: 'ran',
      sets,
      privateSet,
      combinedEval: combined.get(outcome.name),
      changedAsOf: summarize(asOfOf(outcome, publicNames)),
      mustHideLeaks: summarize(everything).mustHideLeaks,
      falseAnswersNote: outcome.omc || gateDecided ? null : FALSE_ANSWERS_NOTE,
      rivals: Object.fromEntries(
        rivals
          .filter(rival => rival.name !== outcome.name)
          .map(rival => [rival.name, compare(outcome, rival)] as const),
      ),
      search1000: outcome.search ?? null,
    };
  }
  return reports;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const datasets: NamedDataset[] = options.languages.map(lang => {
    const label = `public set ${lang}`;
    const dataset = readDatasetFile(join(FIXTURE_DIR, `${lang}.json`), label);
    if (dataset.language !== lang) fail(label, 'declares another language');
    return { name: lang, isPublic: true, dataset };
  });
  // The second set is every memory-eval file listed in QUESTION_FILES, for the languages asked for.
  for (const file of QUESTION_FILES) {
    const lang = basename(file, '.json');
    if (dirname(file) !== EVAL_FIXTURE_DIR || !options.languages.includes(lang)) continue;
    const label = `eval set ${lang}`;
    datasets.push({ name: `${EVAL_SET_PREFIX}${lang}`, isPublic: true, dataset: readEvalFile(file, label, lang) });
  }
  checkScenarios(datasets.filter(item => item.isPublic && !isEvalSet(item.name)).map(item => item.dataset));
  if (options.privateFile !== null) {
    assertOutsideGit(options.privateFile);
    datasets.push({ name: 'private', isPublic: false, dataset: readDatasetFile(options.privateFile, 'private set') });
  }
  const phrasings = options.phrasingsFile === null ? null : loadPhrasings(options.phrasingsFile);
  if (phrasings !== null) checkPhrasingsCurrent(phrasings, loadQuestions(QUESTION_FILES));
  const phrasingLists = phrasings?.lists ?? new Map<string, string[]>();

  const library = benchmarkLibrary(BENCH_ENTRIES);
  const outcomes: ParticipantOutcome[] = [];
  for (const participant of participantsOf(options.wrapper)) {
    outcomes.push(await measure(participant, datasets, library, phrasingLists));
  }

  const publicNames = datasets.filter(item => item.isPublic).map(item => item.name);
  const report = {
    schemaVersion: 1,
    environment: {
      commit: gitCommit(),
      node: process.version,
      platform: platform(),
      arch: arch(),
      models: {
        reverie: 'bge-m3 via openai_compat on the local Ollama',
        omcWithVectors: 'bge-m3 via the local Ollama',
        omcKeywordOnly: 'none',
      },
      reverieConfig: {
        default: ['embedding', 'storage'],
        noForget: ['memory', 'decay', 'embedding', 'storage'],
        /** The variant of the overlay's searches, and of every reverie search-time measurement. */
        overlayVariant: NO_FORGET,
        timingVariant: NO_FORGET,
      },
      settings: {
        topK: TOP_K,
        rrfK: RRF_K,
        searchSamples: SEARCH_SAMPLES,
        benchmarkEntries: BENCH_ENTRIES,
        bootstrap: { seed: BOOTSTRAP_SEED, resamples: BOOTSTRAP_RESAMPLES },
        languages: options.languages,
        privateSet: options.privateFile !== null,
        /** The questions each set holds, as loaded: the eval and tune questions, asOf included. */
        questions: Object.fromEntries(datasets.map(item => [item.name, item.dataset.queries.length])),
        overlay: options.wrapper !== null,
        phrasings:
          phrasings === null
            ? { source: 'none' }
            : { source: 'file', sha256: phrasings.sha256, model: phrasings.model, questions: phrasings.questions },
      },
    },
    participants: participantReports(outcomes, publicNames),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (outcomes.some(outcome => outcome.status === 'failed' || (outcome.search?.reason ?? null) !== null)) process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => undefined,
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
