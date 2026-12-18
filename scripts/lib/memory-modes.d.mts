/** The mode of one run; `source` is `default` when the operator chose no mode. */
export interface MemoryMode {
  id: string;
  source: 'project' | 'env' | 'default';
  role: string;
  types: string[];
  concepts: string[];
  language: string | null;
}

export interface ModeListing {
  id: string;
  source: 'bundled' | 'user' | 'language';
}

export function resolveMode(options: {
  cwd: string;
  env?: Record<string, string | undefined>;
  configDir?: string;
}): Promise<MemoryMode>;

export function explicitMode(mode: MemoryMode): MemoryMode | null;

export function languageLine(mode: MemoryMode): string | null;

export function listModes(options?: { configDir?: string }): ModeListing[];
