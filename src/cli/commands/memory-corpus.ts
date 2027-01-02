/**
 * `omc memory corpus`: observation corpora for the knowledge agent. Needs OMC_OBSERVATIONS=1 (the observation store is off
 * otherwise). The corpus functions live in scripts/lib/observation-corpus.mjs.
 */
import type { Command } from 'commander';
import { getOmcRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { memoryOmcRootOf } from '../../features/memory-bundle/collect.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import {
  buildCorpus,
  listCorpora,
  primeCorpus,
  queryCorpus,
  rebuildCorpus,
  type CorpusFilters,
} from '../../../scripts/lib/observation-corpus.mjs';
import {
  observationStoreUnavailableReason,
  observationsOn,
  observerMaxCalls,
} from '../../../scripts/lib/observation-store.mjs';

interface FilterOptions {
  query?: string;
  types?: string;
  concepts?: string;
  files?: string;
  dateStart?: string;
  dateEnd?: string;
  limit?: string;
}

interface CorpusCommandOptions {
  project?: string;
}

// The two roots of a corpus action: `eventsRoot` holds events.db, `omcRoot` holds the corpora. Both are the .omc the observer writes the
// events to: the memory location under OMC_MEMORY=1, the state root otherwise.
interface CorpusRoots {
  eventsRoot: string;
  omcRoot: string;
}

function splitList(value: string | undefined): string[] | undefined {
  return value === undefined ? undefined : value.split(',').map((item) => item.trim()).filter(Boolean);
}

function filtersOf(options: FilterOptions): CorpusFilters {
  return {
    query: options.query,
    types: splitList(options.types),
    concepts: splitList(options.concepts),
    files: splitList(options.files),
    dateStart: options.dateStart,
    dateEnd: options.dateEnd,
    limit: options.limit === undefined ? undefined : Number(options.limit),
  };
}

// Runs one corpus action. Prints the error and sets the exit code instead of throwing. Under OMC_MEMORY=1 a directory whose memory
// location is refused gets no corpus and no events, as the memory tools refuse it. The memory location is the project's own, so a linked
// worktree reads the events and keeps the corpora in its repository's .omc.
async function run(options: CorpusCommandOptions, action: (roots: CorpusRoots) => Promise<void> | void): Promise<void> {
  if (!observationsOn(process.env)) {
    console.error('observation corpora are off: set OMC_OBSERVATIONS=1');
    process.exitCode = 2;
    return;
  }
  const reason = observationStoreUnavailableReason();
  if (reason) {
    console.error(reason);
    process.exitCode = 1;
    return;
  }
  const directory = options.project ?? process.cwd();
  const memory = resolveSessionMemoryRoot(directory);
  if (!memory.ok) {
    console.error(`Memory location refused: ${memory.reason}`);
    process.exitCode = 1;
    return;
  }
  try {
    const root = memorySwitch('memory', process.env) ? memoryOmcRootOf(directory) : getOmcRoot(resolveToWorktreeRoot(directory));
    await action({ eventsRoot: root, omcRoot: root });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}

/** Registers `omc memory corpus build|list|prime|query|rebuild|reprime` under the memory command. */
export function registerMemoryCorpusCommand(memoryCmd: Command): void {
  const corpus = memoryCmd
    .command('corpus')
    .description('Observation corpora for the knowledge agent (needs OMC_OBSERVATIONS=1)');
  const withProject = (command: Command) => command.option('--project <dir>', 'Project directory (default: the current one)');

  withProject(corpus.command('build'))
    .description('Write a corpus of observations filtered by query, types, concepts, files, dates and limit')
    .requiredOption('--name <name>', 'Corpus name (lower-case slug)')
    .option('--query <text>', 'Words in the title or the narrative')
    .option('--types <list>', 'Comma-separated observation types')
    .option('--concepts <list>', 'Comma-separated concepts')
    .option('--files <list>', 'Comma-separated path fragments')
    .option('--date-start <date>', 'Keep observations at or after this date (a bare YYYY-MM-DD is UTC midnight)')
    .option('--date-end <date>', 'Keep observations at or before this date (a bare YYYY-MM-DD covers the whole day, UTC)')
    .option('--limit <n>', 'Observations kept, 1 to 500 (default 50)')
    .action((options: FilterOptions & CorpusCommandOptions & { name: string }) => run(options, ({ eventsRoot, omcRoot }) => {
      const built = buildCorpus({ omcRoot, eventsRoot, name: options.name, filters: filtersOf(options) });
      console.log(`corpus ${built.name}: ${built.count} observations`);
    }));

  withProject(corpus.command('list'))
    .description('List the corpora of this project with their row count and primed state')
    .action((options: CorpusCommandOptions) => run(options, ({ omcRoot }) => {
      const limit = observerMaxCalls({ OMC_OBSERVER_MAX_CALLS: process.env.OMC_OBSERVER_MAX_CALLS });
      console.log(`observer calls per session: ${limit}`);
      for (const row of listCorpora(omcRoot)) {
        console.log(`${row.name}\t${row.count} observations\t${row.primed ? 'primed' : 'not primed'}`);
      }
    }));

  withProject(corpus.command('prime <name>'))
    .description('Prime the corpus into a persisted session (one model call)')
    .action((name: string, options: CorpusCommandOptions) => run(options, async ({ omcRoot }) => {
      const { sessionId } = await primeCorpus({ omcRoot, name });
      console.log(`corpus ${name} primed (session ${sessionId})`);
    }));

  withProject(corpus.command('query <name> <question...>'))
    .description('Ask a question of a primed corpus')
    .action((name: string, question: string[], options: CorpusCommandOptions) => run(options, async ({ omcRoot }) => {
      const { answer } = await queryCorpus({ omcRoot, name, question: question.join(' ') });
      console.log(answer);
    }));

  withProject(corpus.command('rebuild <name>'))
    .description('Build the corpus again and prime a new session for it; without filter options the saved filters are kept')
    .option('--query <text>', 'Words in the title or the narrative')
    .option('--types <list>', 'Comma-separated observation types')
    .option('--concepts <list>', 'Comma-separated concepts')
    .option('--files <list>', 'Comma-separated path fragments')
    .option('--date-start <date>', 'Keep observations at or after this date (a bare YYYY-MM-DD is UTC midnight)')
    .option('--date-end <date>', 'Keep observations at or before this date (a bare YYYY-MM-DD covers the whole day, UTC)')
    .option('--limit <n>', 'Observations kept, 1 to 500 (default 50)')
    .action((name: string, options: FilterOptions & CorpusCommandOptions) => run(options, async ({ eventsRoot, omcRoot }) => {
      const built = await rebuildCorpus({ omcRoot, eventsRoot, name, filters: filtersOf(options) });
      console.log(`corpus ${name}: ${built.count} observations, primed (session ${built.sessionId})`);
    }));

  withProject(corpus.command('reprime <name>'))
    .description('Prime the corpus again into a new session')
    .action((name: string, options: CorpusCommandOptions) => run(options, async ({ omcRoot }) => {
      const { sessionId } = await primeCorpus({ omcRoot, name });
      console.log(`corpus ${name} primed again (session ${sessionId})`);
    }));
}
