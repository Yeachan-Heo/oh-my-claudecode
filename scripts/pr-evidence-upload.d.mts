/** Writable text sink: process.stdout and process.stderr, or a collector in tests. */
export interface TextSink {
  write(chunk: string): unknown;
}

export interface EvidenceUploadOptions {
  /** The arguments after the script name: `<pr-url> <file>... [--reviewed]`. */
  argv: string[];
  env?: Record<string, string | undefined>;
  /** The GitHub origin; the default is https://github.com. */
  baseUrl?: string;
  /** The project: the files must lie inside it or in the state directory. The default is the working directory. */
  cwd?: string;
  /** The OMC state directory; the default is resolved from `cwd`. */
  stateRoot?: string;
  stdout?: TextSink;
  stderr?: TextSink;
}

export interface EvidenceProbeOptions {
  prUrl: string;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  stdout?: TextSink;
  stderr?: TextSink;
}

/** Uploads the files of `argv` as PR attachments and resolves to the exit code (0, 1, 2, 3 or 4). */
export function runPrEvidenceUpload(options: EvidenceUploadOptions): Promise<number>;

/** Reads the PR page and an upload policy and prints the field names of the answers and the host of the upload URL; uploads nothing. */
export function probePrEvidence(options: EvidenceProbeOptions): Promise<number>;
