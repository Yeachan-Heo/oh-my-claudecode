export type PushStatus = 'ok' | 'failed' | 'timeout' | 'skipped';

export type PushFailureReason = 'host-key' | 'ssh-key' | 'auth' | 'permission' | 'network' | 'other';

export interface PushCheckResult {
  push: PushStatus;
  gh: PushStatus;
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
