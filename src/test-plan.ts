// final-check runs the commands the agent gives (see worktree-commands.ts). Which commands make up a project's full check
// takes reading the project (its README, CI configuration, Makefile or package scripts), so it is the agent's call, not a
// detection list of build tools; the system's part is to run them itself and record the result against the code.
//
// A change to a CI configuration file cannot be run locally: the files are listed so the final report can say they were
// not exercised.
const CI_PATHS = [/^\.github\/workflows\//, /^\.circleci\//, /^\.buildkite\//, /(?:^|\/)\.gitlab-ci\.ya?ml$/, /(?:^|\/)azure-pipelines\.ya?ml$/, /(?:^|\/)bitbucket-pipelines\.yml$/, /(?:^|\/)\.travis\.yml$/, /(?:^|\/)\.drone\.yml$/, /(?:^|\/)jenkinsfile$/];
export const isCiFile = (path: string): boolean => CI_PATHS.some((pattern) => pattern.test(path.toLowerCase()));

export function ciOnlyFiles(paths: string[]): string[] {
  return paths.filter(isCiFile).sort();
}
