/**
 * `omc tracker bisect`: ranks the first-parent commits between a good and a bad ref by the files they change, against
 * the frames of a report and the component directory. The ranking is a list of candidates, not a reproduction:
 * nothing is built or run here.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { framePath, samePath } from './score.js';

export const BISECT_LABEL = 'ranking of candidates, not a reproduction';

const execFileAsync = promisify(execFile);
const MAX_CANDIDATES = 20;
const FILE_IN_FRAME_WEIGHT = 3;
const FILE_IN_FRAME_DIR_WEIGHT = 1;
const COMPONENT_WEIGHT = 1;

export interface BisectCandidate {
  sha: string;
  subject: string;
  files: string[];
  score: number;
}

export interface BisectInput {
  cwd: string;
  good: string;
  bad: string;
  frames: string[];
  component?: string;
}

export interface BisectResult {
  candidates: BisectCandidate[];
  /** Set when frames were given but none names a file changed between good and bad: the ranking then ignores them. */
  warning?: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  return stdout;
}

function directoryOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash >= 0 ? file.slice(0, slash) : '';
}

/** Score of one commit: a changed frame file counts most, a changed file in a frame's directory less, a component path segment adds one. */
function scoreFiles(files: string[], frameFiles: string[], component: string | undefined): number {
  const frameDirs = frameFiles.map(directoryOf).filter((dir) => dir !== '');
  let score = 0;
  for (const file of files) {
    const dir = directoryOf(file);
    if (frameFiles.some((frame) => samePath(frame, file))) score += FILE_IN_FRAME_WEIGHT;
    else if (dir !== '' && frameDirs.some((frameDir) => samePath(frameDir, dir))) score += FILE_IN_FRAME_DIR_WEIGHT;
    if (component !== undefined && component !== '' && file.split('/').includes(component)) score += COMPONENT_WEIGHT;
  }
  return score;
}

export async function rankCandidates(input: BisectInput): Promise<BisectResult> {
  for (const ref of [input.good, input.bad]) {
    if (ref === '' || ref.startsWith('-')) throw new Error(`not a git ref: "${ref}"`);
  }
  const log = await git(input.cwd, ['log', '--first-parent', '--format=%H%x09%s', `${input.good}..${input.bad}`]);
  const frameFiles = input.frames.map(framePath).filter((path): path is string => path !== undefined);
  const candidates: BisectCandidate[] = [];
  for (const line of log.split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    const files = (await git(input.cwd, ['diff', '--name-only', `${sha}^`, sha])).split('\n').filter((file) => file !== '');
    candidates.push({ sha, subject, files, score: scoreFiles(files, frameFiles, input.component) });
  }

  const frameHit = candidates.some((candidate) =>
    candidate.files.some((file) => frameFiles.some((frame) => samePath(frame, file))),
  );
  const result: BisectResult = { candidates: candidates.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES) };
  if (input.frames.length > 0 && !frameHit) {
    result.warning = `no frame names a file changed between ${input.good} and ${input.bad}; the ranking does not follow the frames`;
  }
  return result;
}
