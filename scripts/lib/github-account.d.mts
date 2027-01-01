export interface GithubAccount {
  login: string;
  host: string;
}

export interface BoundedResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export declare function readGithubAccount(
  cwd: string,
): GithubAccount | { invalid: true } | { unreadable: true; gitMissing?: true } | null;

export declare function runBounded(
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<BoundedResult>;

export declare function accountToken(
  account: GithubAccount,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<string | null>;

export declare function tokenVariable(host: string): string;

export declare function accountPassthrough(cwd: string, env: NodeJS.ProcessEnv): Record<string, string>;

export declare function accountSpawnEnv(
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<Record<string, string>>;

export declare function powershellMayRun(env: NodeJS.ProcessEnv, platform: string): boolean;

export declare function ensureGithubAccountEnv(
  envFile: string | undefined,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: string,
): string;
