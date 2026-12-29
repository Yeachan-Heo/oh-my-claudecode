/**
 * `omc infer`: one-shot inference from the terminal. Each call prints one JSON envelope with --json and sets the exit
 * code: 0 ok, 1 failed, 2 usage or unavailable, 130 interrupted. The command is off unless OMC_INFER=1. Every capability
 * reuses the module it names: the provider CLIs of scripts/lib/provider-args.mjs (read-only), the media jobs, the image
 * and speech tools and the embedding client. It never talks to a Gateway and never searches the web.
 */
import type { Command } from 'commander';
export declare function registerInferCommand(program: Command): void;
