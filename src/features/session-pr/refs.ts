/** A pull request named by the user, with the argument `gh pr view` receives for it. */
export interface PrReference {
  number: number;
  target: string;
}

const PR_NUMBER_TEXT = /^[1-9]\d{0,8}$/;
const PLAIN_OR_HASH = /^#?([1-9]\d{0,8})$/;
const PULL_PATH = /^\/[^/]+\/[^/]+\/pull\/([1-9]\d{0,8})\/?$/;

/**
 * Parses `<number>`, `#<number>` or an https pull request URL
 * (`https://<host>/<owner>/<repo>/pull/<number>`).
 */
export function parsePrReference(input: string): PrReference {
  const text = input.trim();
  const plain = PLAIN_OR_HASH.exec(text);
  if (plain) return { number: Number(plain[1]), target: plain[1] };

  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    url = undefined;
  }
  const match = url && url.protocol === 'https:' && url.search === '' && url.hash === ''
    ? PULL_PATH.exec(url.pathname)
    : null;
  if (!url || !match) {
    throw new Error(`Not a pull request reference: ${input}. Use <number>, #<number> or a pull request URL.`);
  }
  return { number: Number(match[1]), target: text };
}

/**
 * The repository of a pull request URL as `host/owner/repo`, lower-cased. With the number it identifies a pull request:
 * the same number in two repositories is two pull requests.
 */
export function repositoryOf(url: string): string {
  const parsed = new URL(url);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/\d+\/?$/.exec(parsed.pathname);
  if (parsed.protocol !== 'https:' || !match) {
    throw new Error(`Not a pull request URL: ${url}`);
  }
  return `${parsed.host}/${match[1]}/${match[2]}`.toLowerCase();
}

/** Parses the bare pull request number accepted by `--pr`. */
export function parsePrNumber(input: string): number {
  if (!PR_NUMBER_TEXT.test(input)) {
    throw new Error(`Not a pull request number: ${input}`);
  }
  return Number(input);
}
