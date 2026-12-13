import type { UserConfig } from '@commitlint/types';

// Dependabot writes "Bump x from a to b" and picks the case of "Bump" from its
// own commit history; dependabot.yml cannot change it. Skip only messages in
// that exact form so every other commit keeps the conventional rules
// (DOS/Rate#725).
const DEPENDABOT_SUBJECT =
  /^\w+\(deps(?:-dev)?\): Bump (?:\S+ from \S+ to \S+|the \S+ group\b)/;

const Configuration: UserConfig = {
  extends: ['@commitlint/config-conventional'],
  ignores: [(message) => DEPENDABOT_SUBJECT.test(message)],
  rules: {
    // GitHub's squash-merge body prefixes each PR commit subject with "* "
    // (+2 chars), so even valid <=100-char headers exceed 100 chars in the
    // body (and in the footer once an earlier commit contains a trailer such as
    // Co-Authored-By, or when footers include long URLs) (DOS/Rate#3750).
    // Keep all conventional-commit header/type/scope/subject rules strictly
    // enforced.
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};

module.exports = Configuration;
