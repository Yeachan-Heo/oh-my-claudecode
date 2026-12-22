/** Types of task-list-notes.mjs (the TypeScript sources import it). */

/** The text a UserPromptSubmit of the main thread adds, and the commit that marks each notice in it as printed. */
export interface PromptNotes {
  text: string;
  commit(): void;
}

/** The notes of one UserPromptSubmit of the main thread; text is empty when there is none. */
export function promptNotes(
  data: { session_id?: unknown; cwd?: unknown } | null | undefined,
  prompt: unknown,
  options: { keywords: number },
  env?: NodeJS.ProcessEnv,
): Promise<PromptNotes>;
