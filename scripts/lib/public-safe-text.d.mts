/** Types of public-safe-text.mjs (the TypeScript sources import it). */

export const CATEGORY_CREDENTIAL: 'credential';
export const CATEGORY_CREDENTIAL_WORD: 'credential_word';
export const CATEGORY_CREDENTIAL_LABEL: 'credential_label';
export const CATEGORY_LOCAL_PATH: 'local_path';
export const CATEGORY_REMOTE_LOCATION: 'remote_location';
export const CATEGORY_ORG_MARKER: 'org_marker';

/** Every category the owner recognizes. */
export const ALL_CATEGORIES: ReadonlySet<string>;

/** The categories the public boundary rejects: a credential word and a plain URL stay recognized but are not private here. */
export const PUBLIC_BOUNDARY_CATEGORIES: ReadonlySet<string>;

export interface PrivateTextHit {
  category: string;
  reason: string;
  /** Offset of the hit in the text. */
  index: number;
  /** Length of the hit in the text. The matched text itself is never returned. */
  length: number;
}

export interface PrivateTextOptions {
  /** Organization-marker regular expressions (case-insensitive). Default: none. */
  orgMarkers?: string[];
  /** Regular expressions of http(s) URLs the caller allows. A matching URL is not read by any rule. Default: none. */
  allowedUrls?: string[];
  /** Regular expressions of private paths, reported as local_path. Default: none. */
  privatePaths?: string[];
}

/** Compiles the expressions with the given flags. Throws a TypeError for an empty or invalid expression. */
export function compileExpressions(name: string, expressions: readonly unknown[], flags: string): RegExp[];

/**
 * Hits of the named categories in the text, in rule order. An empty array means no hit. Throws a TypeError for an
 * expression in `orgMarkers`, `allowedUrls` or `privatePaths` that is empty or not a valid regular expression.
 */
export function classifyPrivateText(
  text: string,
  categories?: ReadonlySet<string>,
  options?: PrivateTextOptions,
): PrivateTextHit[];
