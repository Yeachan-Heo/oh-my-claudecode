/**
 * Measures the default memory search on the evaluation sets in tests/fixtures/memory-eval.
 *
 * Each language is written into one temporary project per project name, as wiki pages. Every question is searched in
 * its own project, and the hits are scored by scoreQueries. Run by hand with
 * `npx tsx tests/memory-eval/run.ts > baseline.json`; the README in the fixture directory describes the data.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchMemoryWiki } from '../../src/hooks/wiki/memory-index.js';
import { getWikiDir, titleToSlug, writePage } from '../../src/hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../src/hooks/wiki/types.js';
import {
  type EvalHit,
  type EvalQuery,
  type JudgedQuery,
  type MemoryMetrics,
  type Split,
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

export interface LanguageMeasurement {
  all: MemoryMetrics;
  tune: MemoryMetrics;
  eval: MemoryMetrics;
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

/** Variables the search reads. They are cleared, so the measurement is the default product with only the index on. */
const SEARCH_ENV_KEYS = [
  'OMC_MEMORY_INDEX',
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_EMBED_URL',
  'OMC_MEMORY_UTILITY',
  'OMC_MEMORY_SCOPE',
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

/** Writes every entry as a wiki page. Returns the wiki document id of each page, mapped to its entry id. */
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
    docIds.set(`wiki:${page.filename.replace(/\.md$/, '')}`, entry.id);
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

/** Writes one dataset into temporary projects and searches every question in its own project. */
async function judgeLanguage(dataset: EvalDataset): Promise<JudgedQuery[]> {
  const roots = new Map<string, string>();
  try {
    for (const project of EVAL_PROJECTS) roots.set(project, createProjectRoot(dataset.language, project));
    const entryIds = writeEntries(dataset, roots);
    const wikiDirs = new Map([...roots].map(([project, root]) => [project, getWikiDir(root)] as const));

    const judged: JudgedQuery[] = [];
    for (const query of dataset.queries) {
      const root = roots.get(query.project);
      if (root === undefined) throw new Error(`${query.id}: unknown project ${query.project}`);
      const found = await searchMemoryWiki(root, query.text, { limit: HIT_LIMIT });
      if (found === null) throw new Error(`${dataset.language}: memory index unavailable`);
      const hits: EvalHit[] = found.matches.map(match => ({
        id: entryIds.get(match.doc.id) ?? match.doc.id,
        project: projectOf(match.doc.path, wikiDirs),
      }));
      judged.push({ query, hits });
    }
    return judged;
  } finally {
    for (const root of roots.values()) rmSync(root, { recursive: true, force: true });
  }
}

/** Scores all questions of a language, and the tune and eval splits apart. */
function measure(dataset: EvalDataset, judged: JudgedQuery[]): LanguageMeasurement {
  const replaced = new Set(dataset.entries.flatMap(entry => (entry.supersedes === undefined ? [] : [entry.supersedes])));
  const scored = (split?: Split): MemoryMetrics =>
    scoreQueries(judged.filter(item => split === undefined || item.query.split === split), replaced);
  return { all: scored(), tune: scored('tune'), eval: scored('eval') };
}

/** Measures every language with the default search: lexical only, the index on, no embeddings. */
export async function measureAll(): Promise<MemoryEvalBaseline> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-eval-home-')));
  try {
    return await withSearchEnv(home, async (): Promise<MemoryEvalBaseline> => {
      const languages = {} as Record<EvalLanguage, LanguageMeasurement>;
      for (const language of EVAL_LANGUAGES) {
        const dataset = loadDataset(language);
        languages[language] = measure(dataset, await judgeLanguage(dataset));
      }
      return { schemaVersion: 1, embeddings: false, languages };
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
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
