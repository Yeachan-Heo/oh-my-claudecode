export interface SecretCommandRun {
  ok: boolean;
  stdout: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

export declare const MAX_OUTPUT_BYTES: number;
export declare function runSecretCommand(
  argv: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): SecretCommandRun;
export declare function readEnvLines(text: string): Record<string, string>;
