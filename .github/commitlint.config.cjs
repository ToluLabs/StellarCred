module.exports = {
  rules: {
    'type-empty': [2, 'never'],
    'subject-empty': [2, 'never'],
    // 'merge' covers merge commits created by the GitHub web editor and by
    // branch updates (e.g. "merge: update <branch> onto main"), which are
    // not authored as conventional commits but still land in the PR range
    // this workflow lints.
    'type-enum': [2, 'always', ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'merge', 'perf', 'refactor', 'revert', 'style', 'test']],
  },
};
