import { readFileSync } from "node:fs";
import { Command } from "commander";
import { getFollowThroughConfig } from "../../notifications/config.js";
import { evaluate, loadSamples } from "../../features/commitments/eval.js";
import { isOffRecordEgress, offRecordEverSync } from "../../../scripts/lib/off-record-gate.mjs";
import { openSharedInbox, type Inbox } from "../../features/commitments/inbox.js";
import {
  buildPrompt,
  parseAnswer,
  readBatch,
  requireOwnerPlatform,
  runClaude,
  type ParsedAnswer,
} from "../../features/commitments/scan.js";
import { acknowledgementText, sendToChatRef, sourceChatRef } from "../../features/commitments/reply.js";
import {
  acceptEntry,
  commitmentsPath,
  completeEntry,
  correctEntry,
  EXIT_INTAKE_PAUSED,
  EXIT_REFUSED,
  EXIT_REPLY_NOT_DELIVERED,
  followThroughEnabled,
  loadStore,
  parseSourceRef,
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
  maskKeptText,
  CommitmentError,
} from "../../features/commitments/store.js";
import { lockPathFor, withFileLockSync } from "../../lib/file-lock.js";

/** Side effects of the command group, injectable so tests need no config file or real state directory. */
export interface CommitmentsDeps {
  storePath(): string;
  config(): FollowThroughPolicy;
  inbox(): Inbox;
  /** Sends one prompt to the model and returns its answer. */
  runModel(prompt: string): Promise<string>;
  /** Sends one text to a `<channel>:<chat>` reference; false when it was not delivered. */
  sendToChat(chatRef: string, text: string): Promise<boolean>;
  now(): Date;
  out(line: string): void;
  err(line: string): void;
  exit(code: number): void;
}

const defaultDeps: CommitmentsDeps = {
  storePath: commitmentsPath,
  config: getFollowThroughConfig,
  inbox: openSharedInbox,
  runModel: runClaude,
  sendToChat: sendToChatRef,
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
  const guarded = async (action: () => void | Promise<void>): Promise<void> => {
    if (!followThroughEnabled()) {
      deps.err("omc commitments requires OMC_FOLLOW_THROUGH=1");
      deps.exit(1);
      return;
    }
    try {
      await action();
    } catch (error) {
      const exitCode = error instanceof CommitmentError ? error.exitCode : EXIT_REFUSED;
      deps.err(error instanceof Error ? error.message : String(error));
      deps.exit(exitCode);
    }
  };

  /** Loads the ledger, applies one change and saves it only when the change did not throw. */
  const mutate = (change: (store: Store) => void): void => {
    const path = deps.storePath();
    withLedgerLock(path, () => {
      const store = loadStore(path);
      change(store);
      saveStore(path, store);
    });
  };

  // Text typed in a session that was ever off-record is not kept.
  const refuseOffRecordText = (): void => {
    if (offRecordEverSync(process.env.CLAUDE_CODE_SESSION_ID)) {
      throw new CommitmentError("this session was off-record: its text is not kept in the ledger", EXIT_REFUSED);
    }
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
        refuseOffRecordText();
        const path = deps.storePath();
        withLedgerLock(path, () => {
          const store = loadStore(path);
          const policy = deps.config();
          const outcome = proposeEntry(store, options, policy, deps.now());
          requireOwnerMessage(deps.inbox(), options.source, policy.ownerId);
          if (outcome.created) saveStore(path, store);
          deps.out(outcome.commitment.id);
        });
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
        if (options.text !== undefined) refuseOffRecordText();
        mutate((store) => correctEntry(store, id, options, deps.now()));
      }),
    );

  commitments
    .command("accept <id>")
    .description("Accept a proposed commitment (it becomes open) and send one confirmation to its source chat")
    .action((id: string) =>
      guarded(async () => {
        const path = deps.storePath();
        const entry = withLedgerLock(path, () => {
          const store = loadStore(path);
          const accepted = acceptEntry(store, id, deps.now());
          saveStore(path, store);
          return accepted;
        });
        const chatRef = sourceChatRef(entry);
        if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
          throw new CommitmentError(`accepted ${id}, but no confirmation is sent in an off-record session`, EXIT_REPLY_NOT_DELIVERED);
        }
        if (!(await deps.sendToChat(chatRef, acknowledgementText(entry)))) {
          throw new CommitmentError(
            `accepted ${id}, but the confirmation to ${chatRef} was not delivered`,
            EXIT_REPLY_NOT_DELIVERED,
          );
        }
      }),
    );

  commitments
    .command("done <id>")
    .description("Mark an open commitment as done; the entry stays in the ledger with a revision")
    .action((id: string) => guarded(() => mutate((store) => completeEntry(store, id, deps.now()))));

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
    .command("batch")
    .description("Print the new messages from followThrough.sources as JSON and consume them")
    .action(() =>
      guarded(() => {
        const path = deps.storePath();
        const messages = withLedgerLock(path, () => {
          const store = loadStore(path);
          if (store.intakePaused) {
            throw new CommitmentError("intake is paused; run `omc commitments resume --all`", EXIT_INTAKE_PAUSED);
          }
          const policy = deps.config();
          requireOwnerPlatform(policy);
          const batch = readBatch(deps.inbox(), policy, store.inboxCursor);
          if (batch.lastId !== store.inboxCursor) {
            store.inboxCursor = batch.lastId;
            saveStore(path, store);
          }
          return batch.messages;
        });
        deps.out(JSON.stringify(messages, null, 2));
      }),
    );

  commitments
    .command("scan")
    .description("Read the new messages, ask claude -p for the owner's promises and propose them")
    .action(() =>
      guarded(async () => {
        const path = deps.storePath();
        const store = loadStore(path);
        if (store.intakePaused) {
          throw new CommitmentError("intake is paused; run `omc commitments resume --all`", EXIT_INTAKE_PAUSED);
        }
        const policy = deps.config();
        requireOwnerPlatform(policy);
        const batch = readBatch(deps.inbox(), policy, store.inboxCursor);
        if (batch.lastId === store.inboxCursor) {
          deps.out("0 new messages");
          return;
        }
        const answer: ParsedAnswer =
          batch.messages.length > 0
            ? parseAnswer(await deps.runModel(buildPrompt(batch.messages)), batch.messages)
            : { proposals: [], rejected: 0 };
        // The model may take minutes: the answer is applied to the ledger as it is saved now, so a rejection made
        // meanwhile is kept. A pause made meanwhile refuses the answer and keeps the cursor, so the batch is read again.
        const { proposed, rejected } = withLedgerLock(path, () => {
          const latest = loadStore(path);
          if (latest.intakePaused) {
            throw new CommitmentError(
              "intake was paused while the model answered; the messages stay unread",
              EXIT_INTAKE_PAUSED,
            );
          }
          // Without the masker every proposal would be refused and the cursor would pass the messages.
          if (maskKeptText("") === null) {
            throw new CommitmentError("the secret store cannot be read; the messages stay unread", EXIT_REFUSED);
          }
          let proposed = 0;
          let rejected = answer.rejected;
          for (const item of answer.proposals) {
            try {
              const outcome = proposeEntry(
                latest,
                { source: item.source, text: item.text, due: item.due ?? undefined },
                policy,
                deps.now(),
              );
              if (outcome.created) proposed++;
            } catch (error) {
              if (!(error instanceof CommitmentError)) throw error;
              rejected++;
            }
          }
          latest.inboxCursor = Math.max(latest.inboxCursor, batch.lastId);
          saveStore(path, latest);
          return { proposed, rejected };
        });
        deps.out(`${proposed} proposed, ${rejected} rejected, ${batch.messages.length} messages read`);
      }),
    );

  commitments
    .command("eval <file>")
    .description("Score recorded model answers in a samples file against the expected sources (precision, recall)")
    .action((file: string) =>
      guarded(() => {
        deps.out(JSON.stringify(evaluate(loadSamples(readFileSync(file, "utf8"))), null, 2));
      }),
    );

  commitments
    .command("export")
    .description("Print the whole ledger as JSON")
    .action(() => guarded(() => deps.out(JSON.stringify(loadStore(deps.storePath()), null, 2))));

  return commitments;
}

// Like the escalation store, the ledger lock waits for a holder instead of failing the command at once.
const LEDGER_LOCK_OPTIONS = { timeoutMs: 5_000 };

/**
 * One read-modify-write of the ledger under its lock file, so two commands (or a scan and a reject) never write over
 * each other's change.
 */
function withLedgerLock<T>(path: string, change: () => T): T {
  return withFileLockSync(lockPathFor(path), change, LEDGER_LOCK_OPTIONS);
}

/** A manual proposal must name a message the inbox holds from the owner: the model cannot vouch for a sender. */
function requireOwnerMessage(inbox: Inbox, source: string, ownerId: string | undefined): void {
  const ref = parseSourceRef(source);
  const row = inbox.find(ref.channel, ref.chat, ref.messageId);
  if (!row) throw new CommitmentError(`${source} is not in the inbox; read the messages with batch first`, EXIT_REFUSED);
  if (row.senderId !== ownerId) throw new CommitmentError(`${source} is not a message from the owner`, EXIT_REFUSED);
}

function formatLine(entry: Commitment): string {
  return `${entry.id}  ${entry.status.padEnd(8)}  due ${entry.due ?? "-"}  ${entry.text}`;
}
