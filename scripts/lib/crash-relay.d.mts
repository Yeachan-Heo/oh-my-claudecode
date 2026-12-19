export interface RelayResult {
  sent: number;
  refused: number;
  reason?: 'off' | 'no-dsn' | 'post-failed';
}

export interface ParsedDsn {
  key: string;
  dsn: string;
  endpoint: string;
}

export declare function parseDsn(raw: string | undefined): ParsedDsn | undefined;

export declare function relayCrashes(options?: {
  env?: NodeJS.ProcessEnv;
  rules?: readonly string[];
  now?: number;
  post?: (parsed: ParsedDsn, body: string) => Promise<void>;
}): Promise<RelayResult>;

export declare function startCrashRelayInBackground(env?: NodeJS.ProcessEnv): number | undefined;
