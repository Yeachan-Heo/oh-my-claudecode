export type PushStatus = 'ok' | 'failed' | 'timeout' | 'skipped';

// gh also has 'missing': the program did not start, so it is neither logged in nor logged out.
// 'unresolved': an ssh alias of the remote could not be read, so gh was not asked.
export type GhStatus = PushStatus | 'missing' | 'unresolved';

export type PushFailureReason = 'host-key' | 'ssh-key' | 'auth' | 'permission' | 'network' | 'other';

export interface PushCheckResult {
  push: PushStatus;
  gh: GhStatus;
  // Why the push failed. Null when the push did not fail, including when only gh failed.
  reason: PushFailureReason | null;
  // The remote the push goes to. Null when the check was skipped.
  remote: string | null;
  // The GitHub host gh was asked about. Null when gh was not asked.
  host: string | null;
}

export declare function wantsPush(prompt: string): boolean;

export declare function wantsPr(prompt: string): boolean;

export declare function pushFailureText(remote: string, reason: PushFailureReason): string;

export declare function pushCheckWarnings(result: PushCheckResult): string[];

export declare function checkPush(options: {
  cwd: string;
  pr: boolean;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<PushCheckResult>;
