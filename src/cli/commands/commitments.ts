import { Command } from "commander";
import { getFollowThroughConfig } from "../../notifications/config.js";
import {
  acceptEntry,
  commitmentsPath,
  correctEntry,
  EXIT_REFUSED,
  followThroughEnabled,
  loadStore,
  pauseEntry,
  proposeEntry,
  rejectEntry,
  resumeEntry,
  saveStore,
  setIntakePaused,
  type Commitment,
  type CommitmentStatus,
  type FollowThroughPolicy,
  type Store,
  CommitmentError,
} from "../../features/commitments/store.js";

/** Side effects of the command group, injectable so tests need no config file or real state directory. */
export interface CommitmentsDeps {
  storePath(): string;
  config(): FollowThroughPolicy;
  now(): Date;
  out(line: string): void;
  err(line: string): void;
  exit(code: number): void;
}

const defaultDeps: CommitmentsDeps = {
  storePath: commitmentsPath,
  config: getFollowThroughConfig,
  now: () => new Date(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  exit: (code) => {
    process.exitCode = code;
  },
};

interface ProposeOptions {
  source: string;
  text: string;
  due?: string;
  owner?: string;
  tz?: string;
}

interface CorrectOptions {
  due?: string;
  text?: string;
}

interface PauseOptions {
  all?: boolean;
}

interface ListOptions {
  status?: CommitmentStatus;
  json?: boolean;
}

/**
 * `omc commitments` command group. Every subcommand needs OMC_FOLLOW_THROUGH=1 (exit 1 otherwise). A refused
 * change exits with the code its CommitmentError names and leaves the ledger untouched.
 */
export function commitmentsCommand(overrides: Partial<CommitmentsDeps> = {}): Command {
  const deps: CommitmentsDeps = { ...defaultDeps, ...overrides };
  const commitments = new Command("commitments");
  commitments.description("Follow the promises made in authorized private chats (requires OMC_FOLLOW_THROUGH=1)");

  /** Runs one subcommand: the switch first, then the action; a refusal prints its reason and sets its exit code. */
  const guarded = (action: () => void): void => {
    if (!followThroughEnabled()) {
      deps.err("omc commitments requires OMC_FOLLOW_THROUGH=1");
      deps.exit(1);
      return;
    }
    try {
      action();
    } catch (error) {
      const exitCode = error instanceof CommitmentError ? error.exitCode : EXIT_REFUSED;
      deps.err(error instanceof Error ? error.message : String(error));
      deps.exit(exitCode);
    }
  };

  /** Loads the ledger, applies one change and saves it only when the change did not throw. */
  const mutate = (change: (store: Store) => void): void => {
    const path = deps.storePath();
    const store = loadStore(path);
    change(store);
    saveStore(path, store);
  };

  commitments
    .command("propose")
    .description("Record a promise taken from a source message, with state proposed")
    .requiredOption("--source <ref>", "source message as <channel>:<chat>:<message>, e.g. tg:1:42")
    .requiredOption("--text <text>", "the promise, in the owner's words")
    .option("--due <date>", "due date as YYYY-MM-DD")
    .option("--owner <id>", "platform id of the promiser; must equal followThrough.ownerId")
    .option("--tz <zone>", "IANA time zone of the due date; default is the system zone")
    .action((options: ProposeOptions) =>
      guarded(() => {
        const path = deps.storePath();
        const store = loadStore(path);
        const outcome = proposeEntry(store, options, deps.config(), deps.now());
        if (outcome.created) saveStore(path, store);
        deps.out(outcome.commitment.id);
      }),
    );

  commitments
    .command("correct <id>")
    .description("Change the due date or the text of a commitment; the id stays and a revision is added")
    .option("--due <date>", "new due date as YYYY-MM-DD")
    .option("--text <text>", "new text")
    .action((id: string, options: CorrectOptions) =>
      guarded(() => {
        if (options.due === undefined && options.text === undefined) {
          throw new CommitmentError("give --due or --text", EXIT_REFUSED);
        }
        mutate((store) => correctEntry(store, id, options, deps.now()));
      }),
    );

  commitments
    .command("accept <id>")
    .description("Accept a proposed commitment; it becomes open")
    .action((id: string) => guarded(() => mutate((store) => acceptEntry(store, id, deps.now()))));

  commitments
    .command("reject <id>")
    .description("Reject a commitment; its source is never proposed again")
    .action((id: string) => guarded(() => mutate((store) => rejectEntry(store, id, deps.now()))));

  commitments
    .command("pause [id]")
    .description("Pause one commitment, or with --all stop accepting new proposals")
    .option("--all", "stop accepting proposals from every source")
    .action((id: string | undefined, options: PauseOptions) =>
      guarded(() => {
        if (options.all) {
          mutate((store) => setIntakePaused(store, true));
          return;
        }
        if (id === undefined) throw new CommitmentError("give an id or --all", EXIT_REFUSED);
        mutate((store) => pauseEntry(store, id, deps.now()));
      }),
    );

  commitments
    .command("resume [id]")
    .description("Resume one paused commitment, or with --all accept proposals again")
    .option("--all", "accept proposals from every source again")
    .action((id: string | undefined, options: PauseOptions) =>
      guarded(() => {
        if (options.all) {
          mutate((store) => setIntakePaused(store, false));
          return;
        }
        if (id === undefined) throw new CommitmentError("give an id or --all", EXIT_REFUSED);
        mutate((store) => resumeEntry(store, id, deps.now()));
      }),
    );

  commitments
    .command("list")
    .description("List commitments, most recent first")
    .option("--status <status>", "only this status: proposed, open, done, rejected or paused")
    .option("--json", "print JSON")
    .action((options: ListOptions) =>
      guarded(() => {
        const entries = loadStore(deps.storePath()).commitments.filter(
          (entry) => options.status === undefined || entry.status === options.status,
        );
        const sorted = [...entries].reverse();
        if (options.json) {
          deps.out(JSON.stringify(sorted));
          return;
        }
        for (const entry of sorted) deps.out(formatLine(entry));
      }),
    );

  commitments
    .command("export")
    .description("Print the whole ledger as JSON")
    .action(() => guarded(() => deps.out(JSON.stringify(loadStore(deps.storePath()), null, 2))));

  return commitments;
}

function formatLine(entry: Commitment): string {
  return `${entry.id}  ${entry.status.padEnd(8)}  due ${entry.due ?? "-"}  ${entry.text}`;
}
