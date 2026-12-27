export declare const SEMANTIC_INDEX_BUILD_FLAG: '--semantic-index-build';

/** The part of child_process.spawn that the start uses. */
export type SpawnLike = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => { on(event: 'error', listener: () => void): unknown; unref(): unknown };

export interface StartSemanticIndexBuildOptions {
  env?: Record<string, string | undefined>;
  execPath?: string;
  script: string;
  spawn?: SpawnLike;
}

/** Starts the detached build of the project's semantic index while OMC_SEMANTIC_INDEX is 1. Returns whether a child started. */
export declare function startSemanticIndexBuild(directory: string, options: StartSemanticIndexBuildOptions): boolean;
