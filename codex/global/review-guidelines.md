# Review Guidelines

- Review only the pull request diff.
- Prioritize bugs, security issues, data-loss risks, broken builds, and missing validation.
- Separate distinct issues into separate findings when possible.
- Include impact and a concrete remediation path.
- Call out missing tests when changed behavior is not covered.
- Avoid generic praise, summaries of the diff, or broad rewrites outside the PR scope.
- For `strict` profile, include medium-risk maintainability and testability issues.
- For `relaxed` profile, focus on high-confidence correctness, security, and production risks.
- For GitHub Actions or reusable workflow changes, flag mutable branch refs such as `@main`, overly broad permissions, and secret exposure risks.
