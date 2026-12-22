/**
 * Evidence for a verify-pr comment. `publish` calls `renderEvidence`: PNG files from the round's evidence/ directory are
 * uploaded through the Contents API to the assets repository and linked; without a target only their names appear.
 * `renderTerminalDetails` formats terminal output as a <details> block (ANSI sequences removed); `publish` does not
 * call it, so terminal output stays out of the comment.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readUserVerifyPrConfig } from '../../config/loader.js';
import { assertRepo, runGh } from './gh.js';

export interface AssetsTarget {
  repo: string;
  branch: string;
}

/** `OMC_VERIFY_ASSETS_REPO` and `OMC_VERIFY_ASSETS_BRANCH` win over the user config. Without both there is no target. */
export function resolveAssetsTarget(env: NodeJS.ProcessEnv = process.env): AssetsTarget | undefined {
  const user = readUserVerifyPrConfig();
  const repo = env.OMC_VERIFY_ASSETS_REPO?.trim() || user.assetsRepo;
  const branch = env.OMC_VERIFY_ASSETS_BRANCH?.trim() || user.assetsBranch;
  if (!repo || !branch) return undefined;
  return { repo: assertRepo(repo), branch };
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

const SAFE_PNG_NAME = /^[A-Za-z0-9._-]+\.png$/;
const SUMMARY_ESCAPES: Record<string, string> = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '@': '&#64;' };

/** Terminal output as a collapsed block of plain text. The fence is longer than any backtick run in the output. */
export function renderTerminalDetails(name: string, output: string): string {
  const text = output.replace(ANSI, '').replace(/\n+$/, '');
  // A loop, not Math.max(...runs): spreading one argument per run overflows the call stack on very large output.
  let longestRun = 0;
  for (const run of text.match(/`+/g) ?? []) longestRun = Math.max(longestRun, run.length);
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const summary = name.replace(/[<>&@]/g, (char) => SUMMARY_ESCAPES[char]);
  return `<details>\n<summary>${summary}</summary>\n\n${fence}text\n${text}\n${fence}\n</details>\n`;
}

function pngFiles(roundDir: string): string[] {
  const dir = join(roundDir, 'evidence');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.png')).sort();
}

/** Uploads one PNG to the assets branch and returns its raw URL. */
function uploadPng(roundDir: string, pr: number, name: string, target: AssetsTarget): string {
  const path = `verify-pr/pr${pr}/${basename(roundDir)}/evidence/${name}`;
  const body = JSON.stringify({
    message: `verify-pr evidence ${name}`,
    content: readFileSync(join(roundDir, 'evidence', name)).toString('base64'),
    branch: target.branch,
  });
  try {
    runGh(['api', '-X', 'PUT', `repos/${target.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, '--input', '-'], body);
  } catch (error) {
    // The path carries the round's own timestamp, so a re-published round meets its files again. The contents API answers
    // 422 with "sha" wasn't supplied for a path that already exists (wording as GitHub documents it; not checked against a
    // live response). Any other failure is raised and publish refuses.
    const exists = error instanceof Error && /HTTP 422/.test(error.message) && /"sha" wasn't supplied/.test(error.message);
    if (!exists) throw error;
  }
  return `https://raw.githubusercontent.com/${target.repo}/${target.branch}/${path}`;
}

/** Markdown for the round's PNG evidence: linked images with a target, file names without one. */
export function renderEvidence(options: { roundDir: string; pr: number; target: AssetsTarget | undefined }): string {
  const found = pngFiles(options.roundDir);
  // The name reaches the markdown and the upload path, so a name outside the safe set is left out, and the count says so.
  const names = found.filter((name) => SAFE_PNG_NAME.test(name));
  const skipped = found.length - names.length;
  const note = skipped > 0 ? `${skipped} evidence file(s) skipped: name outside [A-Za-z0-9._-]\n` : '';
  if (names.length === 0) return note;
  if (!options.target) return `Evidence files (not uploaded, no assets repository): ${names.join(', ')}\n${note}`;
  const lines = names.map((name) => `![${name}](${uploadPng(options.roundDir, options.pr, name, options.target as AssetsTarget)})`);
  return `${lines.join('\n')}\n${note}`;
}
