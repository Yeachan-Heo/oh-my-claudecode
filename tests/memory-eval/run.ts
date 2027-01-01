/**
 * Measures the default memory search on the evaluation sets in tests/fixtures/memory-eval.
 *
 * Each language is written into one temporary project per project name, as wiki pages. Every question is searched in
 * its own project, and the hits are scored by scoreQueries. The ordinary prompts of the language go through the local
 * recall gate in each project, and scoreOrdinary counts the prompts that get a memory hit. Run by hand with
 * `npx tsx tests/memory-eval/run.ts > baseline.json`; the README in the fixture directory describes the data.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRecall } from '../../src/hooks/memory-recall/recall.js';
import { refreshIndex, searchMemoryWiki } from '../../src/hooks/wiki/memory-index.js';
import { getWikiDir, titleToSlug, writePage } from '../../src/hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../src/hooks/wiki/types.js';
import {
  type EvalHit,
  type EvalQuery,
  type JudgedQuery,
  type MemoryMetrics,
  type Ratio,
  type Split,
  scoreOrdinary,
  scoreQueries,
} from './metrics.js';

export const EVAL_LANGUAGES = ['en', 'pl', 'de', 'es', 'tr', 'ar', 'ja', 'zh'] as const;
export type EvalLanguage = (typeof EVAL_LANGUAGES)[number];

export const EVAL_PROJECTS = ['port-booking', 'bakery', 'weather-station', 'choir-site'] as const;
export type EvalProject = (typeof EVAL_PROJECTS)[number];

/** Hits kept per question: enough for the top three, for the no-answer check and for the order of foreign hits. */
const HIT_LIMIT = 10;

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'memory-eval');

export interface EvalEntry {
  id: string;
  project: EvalProject;
  title: string;
  body: string;
  tags: string[];
  /** YYYY-MM-DD: the date the entry was recorded. */
  created: string;
  /** YYYY-MM-DD: the date from which the decision holds. */
  validFrom?: string;
  /** Id of the older entry this one replaces. */
  supersedes?: string;
}

export interface EvalDataset {
  language: EvalLanguage;
  entries: EvalEntry[];
  queries: EvalQuery[];
}

export interface OrdinaryPrompt {
  id: string;
  language: EvalLanguage;
  text: string;
}

export interface LanguageMeasurement {
  all: MemoryMetrics;
  tune: MemoryMetrics;
  eval: MemoryMetrics;
  /** Ordinary prompts that the local recall gate answers with memory. Not split: the prompts are not labelled. */
  ordinary: Ratio;
}

export interface MemoryEvalBaseline {
  schemaVersion: 1;
  /** Always false: OMC_EMBED_URL is unset during the measurement, so no vectors take part. */
  embeddings: false;
  languages: Record<EvalLanguage, LanguageMeasurement>;
}

/** Reads the dataset of one language. The shape is checked by fixtures.test.ts. */
export function loadDataset(language: EvalLanguage): EvalDataset {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${language}.json`), 'utf-8')) as EvalDataset;
}

const ORDINARY_PROMPTS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'ordinary-prompts.json');

/** The ordinary prompts of one language. Their shape is checked by ordinary-prompts.test.ts. */
export function loadOrdinaryPrompts(language: EvalLanguage): OrdinaryPrompt[] {
  const prompts = JSON.parse(readFileSync(ORDINARY_PROMPTS_FILE, 'utf-8')) as OrdinaryPrompt[];
  return prompts.filter(prompt => prompt.language === language);
}

/**
 * Variables the search and the publishing hook read. They are cleared, so the measurement is the default product with
 * only the index on: OMC_MEMORY turns on wiki history, and OMC_MEMORY_PUBLISH would queue every test page for publishing.
 */
const SEARCH_ENV_KEYS = [
  'OMC_MEMORY_INDEX',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_EMBED_URL',
  'OMC_MEMORY_UTILITY',
  'OMC_MEMORY_SCOPE',
  'OMC_MEMORY',
  'OMC_MEMORY_PUBLISH',
  'OMC_WIKI_HISTORY',
  'OMC_MEMORY_MMR',
  'OMC_MEMORY_WEIGHT_STATED',
  'OMC_MEMORY_WEIGHT_UNKNOWN',
  'OMC_MEMORY_WEIGHT_INFERRED',
  'OMC_MEMORY_WEIGHT_IMPORTED',
  'OMC_MEMORY_WEIGHT_TOOL',
] as const;

async function withSearchEnv<T>(home: string, run: () => Promise<T>): Promise<T> {
  const saved = new Map(SEARCH_ENV_KEYS.map((key): [string, string | undefined] => [key, process.env[key]]));
  for (const key of SEARCH_ENV_KEYS) delete process.env[key];
  process.env.OMC_MEMORY_INDEX = '1';
  process.env.OMC_HOME = home;
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createProjectRoot(language: EvalLanguage, project: EvalProject): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `memory-eval-${language}-${project}-`)));
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

/**
 * The day every search runs on, passed as its clock. An entry is as old as the days from its date to this day, so the
 * ages are the same on every run, whatever day the measurement runs.
 */
const AGE_REFERENCE = Date.parse('2026-12-31T00:00:00.000Z');

/** The wiki page of an entry. `replaces` and `replacedBy` are the entries on either side of a supersession. */
function pageOf(entry: EvalEntry, replaces: EvalEntry | undefined, replacedBy: EvalEntry | undefined): WikiPage {
  const when = `${entry.created}T00:00:00.000Z`;
  return {
    filename: titleToSlug(entry.title),
    content: entry.body,
    frontmatter: {
      title: entry.title,
      tags: entry.tags,
      created: when,
      updated: when,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: WIKI_SCHEMA_VERSION,
      ...(entry.validFrom ? { valid_from: entry.validFrom } : {}),
      ...(replaces ? { supersedes: [titleToSlug(replaces.title)] } : {}),
      ...(replacedBy ? { lifecycle: 'superseded' as const, superseded_by: titleToSlug(replacedBy.title) } : {}),
    },
  };
}

/** Writes every entry as a wiki page. Returns the entry id of each page, keyed by its project and wiki document id. */
function writeEntries(dataset: EvalDataset, roots: ReadonlyMap<string, string>): Map<string, string> {
  const byId = new Map(dataset.entries.map(entry => [entry.id, entry] as const));
  const replacedBy = new Map<string, EvalEntry>();
  for (const entry of dataset.entries) {
    if (entry.supersedes === undefined) continue;
    const replaced = byId.get(entry.supersedes);
    if (replaced === undefined) throw new Error(`${entry.id} supersedes unknown entry ${entry.supersedes}`);
    replacedBy.set(replaced.id, entry);
  }

  const docIds = new Map<string, string>();
  const written = new Set<string>();
  for (const entry of dataset.entries) {
    const root = roots.get(entry.project);
    if (root === undefined) throw new Error(`${entry.id}: unknown project ${entry.project}`);
    const replaces = entry.supersedes === undefined ? undefined : byId.get(entry.supersedes);
    const page = pageOf(entry, replaces, replacedBy.get(entry.id));
    const key = `${entry.project}/${page.filename}`;
    if (written.has(key)) throw new Error(`${entry.id}: page ${page.filename} already written in ${entry.project}`);
    written.add(key);
    writePage(root, page);
    docIds.set(`${entry.project}/wiki:${page.filename.replace(/\.md$/, '')}`, entry.id);
  }
  return docIds;
}

/** The project whose wiki directory holds the file at `path`, or null when no project does. */
function projectOf(path: string, wikiDirs: ReadonlyMap<string, string>): string | null {
  for (const [project, dir] of wikiDirs) {
    if (path.startsWith(dir + sep)) return project;
  }
  return null;
}

/** What one language measured: the hits of every question, and per ordinary prompt whether the gate injects memory. */
interface Judgement {
  judged: JudgedQuery[];
  ordinaryHits: boolean[];
}

/** The settings of the local recall gate: injection on, ranking with memory-rank.ts, nothing sent off this machine. */
const LOCAL_GATE_ENV: NodeJS.ProcessEnv = { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_RECALL_GATE: 'local' };

/**
 * Whether the local recall gate injects memory for an ordinary prompt in any project. Each project gets its own
 * session, so the dedupe of one prompt does not reach the next.
 */
async function injectsMemory(roots: ReadonlyMap<string, string>, prompt: OrdinaryPrompt): Promise<boolean> {
  for (const [project, root] of roots) {
    const result = await runRecall({
      cwd: root,
      root,
      utilityRoot: root,
      sessionId: `${prompt.id}-${project}`,
      prompt: prompt.text,
      env: LOCAL_GATE_ENV,
      now: AGE_REFERENCE,
    });
    if (result.context !== null) return true;
  }
  return false;
}

/** Writes one dataset into temporary projects, searches every question in its own project, runs the ordinary prompts. */
async function judgeLanguage(dataset: EvalDataset): Promise<Judgement> {
  const roots = new Map<string, string>();
  try {
    for (const project of EVAL_PROJECTS) roots.set(project, createProjectRoot(dataset.language, project));
    const entryIds = writeEntries(dataset, roots);
    const wikiDirs = new Map([...roots].map(([project, root]) => [project, getWikiDir(root)] as const));

    const judged: JudgedQuery[] = [];
    for (const query of dataset.queries) {
      const root = roots.get(query.project);
      if (root === undefined) throw new Error(`${query.id}: unknown project ${query.project}`);
      const found = await searchMemoryWiki(root, query.text, { limit: HIT_LIMIT, now: AGE_REFERENCE });
      if (found === null) throw new Error(`${dataset.language}: memory index unavailable`);
      const hits: EvalHit[] = found.matches.map(match => {
        const project = projectOf(match.doc.path, wikiDirs);
        const entryId = project === null ? undefined : entryIds.get(`${project}/${match.doc.id}`);
        return { id: entryId ?? match.doc.id, project };
      });
      judged.push({ query, hits });
    }
    // The local gate reads the index as it is on disk and builds none, so every project's index is built first.
    for (const root of roots.values()) await refreshIndex(root);
    const ordinaryHits: boolean[] = [];
    for (const prompt of loadOrdinaryPrompts(dataset.language)) ordinaryHits.push(await injectsMemory(roots, prompt));
    return { judged, ordinaryHits };
  } finally {
    for (const root of roots.values()) rmSync(root, { recursive: true, force: true });
  }
}

/** Scores all questions of a language, the tune and eval splits apart, and the ordinary prompts. */
function measure(dataset: EvalDataset, judgement: Judgement): LanguageMeasurement {
  const replaced = new Set(dataset.entries.flatMap(entry => (entry.supersedes === undefined ? [] : [entry.supersedes])));
  const scored = (split?: Split): MemoryMetrics =>
    scoreQueries(judgement.judged.filter(item => split === undefined || item.query.split === split), replaced);
  return {
    all: scored(),
    tune: scored('tune'),
    eval: scored('eval'),
    ordinary: scoreOrdinary(judgement.ordinaryHits),
  };
}

/** Runs the callback with the search environment and a fresh OMC_HOME, which is removed afterwards. */
async function withMeasurementHome<T>(run: () => Promise<T>): Promise<T> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-eval-home-')));
  try {
    return await withSearchEnv(home, run);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function measureDataset(language: EvalLanguage): Promise<LanguageMeasurement> {
  const dataset = loadDataset(language);
  return measure(dataset, await judgeLanguage(dataset));
}

/** Measures one language with the default search: lexical only, the index on, no embeddings. */
export function measureLanguage(language: EvalLanguage): Promise<LanguageMeasurement> {
  return withMeasurementHome(() => measureDataset(language));
}

/** Measures every language with the default search: lexical only, the index on, no embeddings. */
export async function measureAll(): Promise<MemoryEvalBaseline> {
  return withMeasurementHome(async (): Promise<MemoryEvalBaseline> => {
    const languages = {} as Record<EvalLanguage, LanguageMeasurement>;
    for (const language of EVAL_LANGUAGES) languages[language] = await measureDataset(language);
    return { schemaVersion: 1, embeddings: false, languages };
  });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  measureAll().then(
    baseline => {
      process.stdout.write(`${JSON.stringify(baseline, null, 2)}\n`);
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
