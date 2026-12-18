/**
 * One report run: collect every source, then store. Nothing is stored unless
 * every source succeeded, so a failing run leaves the previous report intact.
 */

import type { IntakeRunner } from '../cli/commands/intake.js';
import { buildReport, type TeamReportData } from './aggregate.js';
import { collectGithub, reportWindow, type ReportPeriod } from './collect-github.js';
import type { TeamReportStore } from './store.js';

const ORG_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface GenerateOptions {
  period: ReportPeriod;
  orgs: string[];
  repos: string[];
  now: Date;
}

export interface GenerateResult {
  id: number;
  data: TeamReportData;
}

export function validateScope(orgs: string[], repos: string[]): string | undefined {
  if (orgs.length === 0 && repos.length === 0) return 'give at least one --org or --repo';
  const badOrg = orgs.find((org) => !ORG_PATTERN.test(org));
  if (badOrg) return `invalid organisation name "${badOrg}"`;
  const badRepo = repos.find((repo) => !REPO_PATTERN.test(repo));
  if (badRepo) return `invalid repository "${badRepo}": use owner/name`;
  return undefined;
}

export function generateTeamReport(options: GenerateOptions, store: TeamReportStore, runner?: IntakeRunner): GenerateResult {
  const problem = validateScope(options.orgs, options.repos);
  if (problem) throw new Error(problem);

  const window = reportWindow(options.period, options.now);
  const github = collectGithub({ orgs: options.orgs, repos: options.repos }, window, runner);
  const data = buildReport({
    window,
    generatedAt: options.now.toISOString(),
    github: github.events,
    warnings: github.warnings,
  });
  const id = store.insert(data);
  return { id, data };
}
