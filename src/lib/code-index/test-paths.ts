/**
 * Paths of test files, by the usual layouts: a test or spec directory, a .test or .spec file name, Go _test files and
 * Python test_ and _test files.
 */

const TEST_PATH = /(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$/;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}
