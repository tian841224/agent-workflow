// final-check runs the commands the agent gives (see worktree-commands.ts). Which commands make up a project's full check
// takes reading the project (its README, CI configuration, Makefile or package scripts), so it is the agent's call, not a
// detection list of build tools; the system's part is to run them itself and record the result against the code.
//
// A change to a CI configuration file cannot be run locally: the files are listed so the final report can say they were
// not exercised.
const CI_PATHS = [/^\.github\/workflows\//, /^\.circleci\//, /^\.buildkite\//, /(?:^|\/)\.gitlab-ci\.ya?ml$/, /(?:^|\/)azure-pipelines\.ya?ml$/, /(?:^|\/)bitbucket-pipelines\.yml$/, /(?:^|\/)\.travis\.yml$/, /(?:^|\/)\.drone\.yml$/, /(?:^|\/)jenkinsfile$/];
export const isCiFile = (path: string): boolean => CI_PATHS.some((pattern) => pattern.test(path.toLowerCase()));

// Files that exercise the product without being part of it, told by the naming conventions of the common test runners.
const TEST_DIRECTORY = /(?:^|\/)(?:test|tests(?:[-_][^/]+)?|__tests__|__snapshots__|testdata|e2e)\//i;
const TEST_NAME = /(?:^|\/)(?:test_[^/]+\.py|conftest\.py|[^/]+_test\.(?:go|py|rb|exs)|[^/]+_spec\.rb|[^/]+[.-](?:test|spec)\.[cm]?[jt]sx?|[^/]*[a-z0-9]Tests?\.(?:java|kt|cs|swift|php|scala))$/;
export const isTestFile = (path: string): boolean => TEST_DIRECTORY.test(path) || TEST_NAME.test(path);

// Test names no migration carries. The other names in TEST_NAME are ambiguous there: a Rails or Alembic migration can end
// in _test.rb or _test.py.
export const isTestSource = (path: string): boolean => /(?:_test\.go|\.(?:test|spec)\.[cm]?[jt]sx?)$/.test(path);

export function ciOnlyFiles(paths: string[]): string[] {
  return paths.filter(isCiFile).sort();
}
