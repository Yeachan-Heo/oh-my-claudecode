// Type declarations for claude-child.cjs (editor and TypeScript support only; scripts/ is not compiled by tsc).
export interface ClaudeChildResult {
  stdout: string;
  stderr: string;
  timedOut: boolean;
  code: number | null;
  signal: string | null;
  error: string | null;
}

export declare const CHILD_TIMEOUT_MS: number;
export declare function safeCallArgs(options: { model: string; role: string }): string[];
export declare function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function childBinary(env: NodeJS.ProcessEnv): string;
export declare function runClaudeChild(options: {
  env: NodeJS.ProcessEnv;
  role: string;
  model: string;
  prompt: string;
  timeoutMs?: number;
}): Promise<ClaudeChildResult>;
