// Declarations for finalize-config.mjs, the plain JavaScript module the standalone Stop hook also imports.

/** The `finalize` section of `.claude/omc.jsonc`. The module does not check its shape; each reader checks what it uses. */
export type FinalizeSection = Record<string, unknown>;

/** A finalize command proposed from a package.json script. Nothing is written when it is proposed. */
export interface FinalizeCommandProposal {
  name: string;
  run: string;
  lane?: string;
}

/** Removes control characters from text that goes into a message. */
export function stripControlChars(text: unknown): string;

/** Removes // and block comments and trailing commas outside strings. */
export function stripJsonc(text: string): string;

/** The project directory of the finalize gate: the git top-level of cwd, or cwd itself outside a repository. */
export function projectRoot(cwd: string): string;

export function projectConfigPath(cwd: string): string;

/** The parsed project config object, or {} when the file is missing. Throws when the file cannot be read or parsed. */
export function readProjectConfigObject(cwd: string): Record<string, unknown>;

/** The `finalize` section of the project config, or null when there is none. Throws when the config or section is malformed. */
export function readProjectFinalizeSection(cwd: string): FinalizeSection | null;

/** Problems of a `finalize` section; empty when it is well formed. */
export function finalizeSectionProblems(section: unknown): string[];

/** Writes the `finalize` section into `.claude/omc.jsonc`. It never replaces an existing section. */
export function writeFinalizeSection(cwd: string, section: FinalizeSection): void;

/** Proposed finalize commands from the scripts of a package.json object. Nothing is written here. */
export function proposeFinalizeCommands(packageJson: unknown): FinalizeCommandProposal[];
