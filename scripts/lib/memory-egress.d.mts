declare const memoryEgressBrand: unique symbol;

/** The egress object of one memory. Only createMemoryEgress makes one; the brand keeps other objects out of the type. */
export interface MemoryEgress {
  readonly [memoryEgressBrand]: true;
  /** Whether security.disableExternalLLM applies now, or the memory location is unknown. Read from the files at each call. */
  disabled(): boolean;
  /** Whether a request to `url` is refused now. Under the switch only a literal loopback address passes, and only with `loopback` 'allow'. */
  refuses(url: string, loopback: 'allow' | 'refuse'): boolean;
  /** Sends the request unless refuses() says so; refused requests reject with MemoryEgressRefused before any connection opens. */
  fetch(url: string, init: RequestInit, loopback: 'allow' | 'refuse'): Promise<Response>;
}

/** The rejection of a request the switch refuses. */
export class MemoryEgressRefused extends Error {}

/** The egress object of a memory, from the facts the caller collects. `env` and `fetchImpl` are for tests; by default the process
 * environment is read and the global fetch is used at the time of each send. */
export function createMemoryEgress(facts: {
  cwd: string; gitTop: string | null; anchor: string; root: string;
  memoryRoot: string | null; locationUnknown: boolean;
  extraDirs?: readonly string[]; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch;
}): MemoryEgress;
