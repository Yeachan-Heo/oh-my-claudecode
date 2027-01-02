/**
 * Offline lint of a memory bundle. Critical issues make the bundle unusable (exit 2); warnings make it suspect (exit 1, or 2 under
 * --strict). A bundle with no issue is clean (exit 0).
 */
import { BUNDLE_OKF_VERSION, CONCEPT_DIRS, corpusDigest, isConceptPath, parseDocument, sha256 } from './bundle.js';

export type LintCode =
  | 'index_missing'
  | 'okf_version'
  | 'frontmatter'
  | 'staging'
  | 'edited_since_export'
  | 'index_listing'
  | 'drift'
  | 'bad_id'
  | 'duplicate_id';

export interface LintIssue {
  code: LintCode;
  severity: 'critical' | 'warning';
  path: string;
  message: string;
}

export interface LintResult {
  issues: LintIssue[];
  /** 0 clean, 1 warnings only, 2 a critical issue or, with strict, any warning. */
  code: 0 | 1 | 2;
}

const KNOWN_KINDS = new Set(['note', 'directive', 'wiki', 'claim', 'skill', 'notepad', 'observation', 'summary']);

/** The names an index lists: the lines `- <name>` of its body. */
function listedNames(body: string): string[] {
  return body.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2).trim()).sort();
}

export function lintBundle(files: Map<string, string>, options: { strict?: boolean } = {}): LintResult {
  const issues: LintIssue[] = [];
  const add = (code: LintCode, severity: LintIssue['severity'], path: string, message: string) => {
    issues.push({ code, severity, path, message });
  };

  for (const path of files.keys()) {
    if (path.split('/').some((segment) => segment.endsWith('.staging'))) {
      add('staging', 'critical', path, 'a staging leftover of an interrupted export');
    }
  }

  let root: Record<string, unknown> | null = null;
  const rootText = files.get('index.md');
  if (rootText === undefined) {
    add('index_missing', 'critical', 'index.md', 'the root index is missing');
  } else {
    try {
      root = parseDocument(rootText).data;
      if (root.okf_version !== BUNDLE_OKF_VERSION) add('okf_version', 'critical', 'index.md', `okf_version is not "${BUNDLE_OKF_VERSION}"`);
    } catch (error) {
      add('frontmatter', 'critical', 'index.md', `root index: ${(error as Error).message}`);
    }
  }

  const folders = CONCEPT_DIRS.filter((dir) => [...files.keys()].some((path) => path.startsWith(`${dir}/`)));
  for (const dir of folders) {
    const indexPath = `${dir}/index.md`;
    const indexText = files.get(indexPath);
    if (indexText === undefined) {
      add('index_missing', 'critical', indexPath, `the index of ${dir}/ is missing`);
      continue;
    }
    let listed: string[] = [];
    try {
      const parsed = parseDocument(indexText);
      if (parsed.data.okf_version !== BUNDLE_OKF_VERSION) add('okf_version', 'critical', indexPath, `okf_version is not "${BUNDLE_OKF_VERSION}"`);
      listed = listedNames(parsed.body);
    } catch (error) {
      add('frontmatter', 'critical', indexPath, `index: ${(error as Error).message}`);
      continue;
    }
    const present = [...files.keys()]
      .filter((path) => isConceptPath(path) && path.startsWith(`${dir}/`))
      .map((path) => path.slice(dir.length + 1))
      .sort();
    if (JSON.stringify(listed) !== JSON.stringify(present)) {
      add('index_listing', 'warning', indexPath, `the index does not list the files of ${dir}/ exactly`);
    }
  }

  const seen = new Set<string>();
  for (const path of [...files.keys()].filter(isConceptPath).sort()) {
    try {
      const { data, body } = parseDocument(files.get(path) ?? '');
      const omc = data.omc as Record<string, unknown> | undefined;
      if (!omc || typeof omc.id !== 'string' || typeof omc.kind !== 'string' || !KNOWN_KINDS.has(omc.kind)) {
        add('frontmatter', 'critical', path, 'the omc block is missing or names no known kind');
        continue;
      }
      // The id is the file name of the concept. A separator, '..' or NUL in it would let an import write outside its folder.
      const name = path.slice(path.indexOf('/') + 1, -'.md'.length);
      if (omc.id === '' || /[\\/\0]/.test(omc.id) || omc.id.includes('..') || omc.id !== name) {
        add('bad_id', 'critical', path, `omc.id "${omc.id}" is not the file name of this concept`);
        continue;
      }
      const key = `${omc.kind}:${omc.id}`;
      if (seen.has(key)) {
        add('duplicate_id', 'critical', path, `another concept of this bundle has the id ${key}`);
        continue;
      }
      seen.add(key);
      if (omc.content_sha256 !== sha256(body)) {
        add('edited_since_export', 'warning', path, 'the body changed after the export');
      }
    } catch (error) {
      add('frontmatter', 'critical', path, `concept: ${(error as Error).message}`);
    }
  }

  if (root && typeof root.corpus_digest === 'string' && root.corpus_digest !== corpusDigest(files)) {
    add('drift', 'warning', 'index.md', 'the corpus digest does not match the concept files');
  } else if (root && typeof root.corpus_digest !== 'string') {
    add('drift', 'warning', 'index.md', 'the root index has no corpus digest');
  }

  const critical = issues.some((issue) => issue.severity === 'critical');
  const warning = issues.some((issue) => issue.severity === 'warning');
  const code: LintResult['code'] = critical || (warning && options.strict === true) ? 2 : warning ? 1 : 0;
  return { issues, code };
}
