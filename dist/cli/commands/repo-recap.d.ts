/**
 * Repo Recap Command (`omc repo-recap collect`)
 *
 * Read-only facts for the repo-recap skill: open PRs with size and category,
 * open issues, recent releases and recently merged PRs, all read through gh.
 * The command never writes to the tracker and never renders Markdown; the
 * skill does both.
 */
import { Command } from 'commander';
import { type RepoRecapData } from '../../features/repo-recap/collect.js';
export declare function formatRepoRecapSummary(data: RepoRecapData): string;
export declare function repoRecapCommand(): Command;
