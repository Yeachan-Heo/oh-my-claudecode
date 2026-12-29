/**
 * `omc board` - a task list that named workers claim, finish and hand back (opt-in: OMC_BOARD=1).
 *
 * The store is src/features/board/store.ts. This file parses the commands, prints the results and maps every refusal to exit 1.
 * A claim token is printed by `claim` only; no other output contains it.
 */
import { Command } from 'commander';
export declare function boardCommand(): Command;
