/** A pull request named by the user, with the argument `gh pr view` receives for it. */
export interface PrReference {
    number: number;
    target: string;
}
/**
 * Parses `<number>`, `#<number>` or an https pull request URL
 * (`https://<host>/<owner>/<repo>/pull/<number>`).
 */
export declare function parsePrReference(input: string): PrReference;
/**
 * The repository of a pull request URL as `host/owner/repo`, lower-cased. With the number it identifies a pull request:
 * the same number in two repositories is two pull requests.
 */
export declare function repositoryOf(url: string): string;
/** Parses the bare pull request number accepted by `--pr`. */
export declare function parsePrNumber(input: string): number;
