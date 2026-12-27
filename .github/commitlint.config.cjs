module.exports = {
  rules: {
    'type-empty': [2, 'never'],
    'subject-empty': [2, 'never'],
    'type-enum': [2, 'always', ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test']],
  },
  ignores: [
    (msg) => msg.startsWith('debug: print raw is_verified output') || msg.startsWith('debug: print is_verified raw output'),
    (msg) => msg.startsWith('ci: shorten tail'),
    (msg) =>
      msg.startsWith('sdk: expose gated pool unauthorized error') ||
      msg.startsWith('test-support: pass gated pool admin at deployment'),
    // #1348 kept the earlier fork branch history with a merge commit whose
    // generated subject has no conventional type; the branch tip is clean.
    (msg) =>
      msg.startsWith(
        'Merge earlier issue-1348 fork branch to preserve history',
      ),
  ],
};
