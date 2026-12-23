/** Types of public-boundary.mjs (the TypeScript sources import it). */

export interface PublicBoundarySettings {
  /** Organization-marker regular expressions. */
  orgMarkers: string[];
  /** Regular expressions of documentation URLs that are not private. */
  allowPrivateDocUrls: string[];
  /** Address patterns (`*` for any run); empty means every remote. */
  publicRemotes: string[];
}

export interface NumberedLine {
  number: number;
  text: string;
}

export interface BoundaryHit {
  line: number;
  category: string;
  reason: string;
}

/** The `publicBoundary` section of a configuration file. Throws when the file or the section is invalid. */
export function readPublicBoundarySettings(configPath: string): PublicBoundarySettings;

/** The added lines of a zero-context unified diff, per new path. */
export function addedLinesByFile(diff: string): Map<string, NumberedLine[]>;

/** The hits of numbered lines scanned as one text, each mapped to its line. The matched text is not returned. */
export function scanLines(lines: NumberedLine[], settings: PublicBoundarySettings): BoundaryHit[];

export function publicBoundaryDenial(call: {
  toolName: string;
  toolInput: Record<string, unknown>;
  commands?: string[];
  cwd: string;
  configPath: string;
}): string | null;
