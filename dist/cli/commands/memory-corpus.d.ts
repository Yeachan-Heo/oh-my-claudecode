/**
 * `omc memory corpus`: observation corpora for the knowledge agent. Needs OMC_OBSERVATIONS=1 (the observation store is off
 * otherwise). The corpus functions live in scripts/lib/observation-corpus.mjs.
 */
import type { Command } from 'commander';
/** Registers `omc memory corpus build|list|prime|query|rebuild|reprime` under the memory command. */
export declare function registerMemoryCorpusCommand(memoryCmd: Command): void;
