export interface BashCall {
  ts: string | null;
  session: string;
  command: string;
  resultBytes: number | null;
}

export interface UncutGroup {
  command: string;
  calls: number;
  bytes: number;
}

export function claudeProjectDir(cwd: string, configDir?: string): string;
export function transcriptFilesOf(dir: string): string[];
export function listBashCalls(transcriptPaths: string[]): Promise<BashCall[]>;
export function groupUncutCalls(
  calls: BashCall[],
  isCut: (command: string) => boolean,
  options?: { minBytes?: number; limit?: number },
): UncutGroup[];
