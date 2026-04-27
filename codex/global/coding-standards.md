# Coding Standards

- Review for correctness, readability, maintainability, and operational risk.
- Prefer simple, explicit code over clever abstractions.
- Require meaningful names for classes, methods, variables, and tests.
- Flag duplicated business logic when it can cause inconsistent behavior.
- Flag changes that hide exceptions, leak implementation details, or make failures harder to diagnose.
- Do not block on style-only preferences unless they reduce correctness or maintainability.
- Repo-specific rules may extend these standards but must not weaken correctness, security, or maintainability expectations.
