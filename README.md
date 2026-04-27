# AI PR Review Codex Workflows

Reusable GitHub Actions workflows for AI-assisted pull request review with `openai/codex-action@v1`.

## Reusable Workflow

Caller repositories use:

```yaml
jobs:
  codex-pr-review:
    uses: hcagricakir/ai-pr-review-codex-workflows/.github/workflows/codex-pr-review.yaml@main
    permissions:
      contents: read
      pull-requests: write
      issues: write
    with:
      reviewer_repo: hcagricakir/ai-pr-review-codex-workflows
      reviewer_ref: main
      review_profile: strict
      extra_rules_path: .codex
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      REVIEWER_REPO_TOKEN: ${{ secrets.REVIEWER_REPO_TOKEN }}
```

## Instruction Composition

The reusable workflow merges rules in this order:

1. Global rules from `codex/global/*.md` in this repository.
2. Repo-specific rules from the caller repository, usually `.codex/**/*.md`.

Global rules are always applied. Repo-specific rules can extend them but must not weaken critical global rules.

The merged prompt is saved as `caller/.codex-runtime/combined-instructions.md` and uploaded as a short-lived workflow artifact for debugging.

## Review Publishing

Codex is constrained with `codex/review-schema.json` and must return structured JSON. The workflow then publishes findings through GitHub's native pull request review API:

- each finding becomes a separate inline review comment when it can be anchored to the PR diff,
- exact safe replacements are emitted as GitHub suggestion blocks,
- unanchored findings fall back to the review summary body,
- repeated findings are deduplicated with hidden markers.

## Inputs

- `review_profile`: `strict` or `relaxed`. Defaults to `strict`.
- `extra_rules_path`: caller repository path containing Markdown rules. Defaults to `.codex`.
- `reviewer_repo`: repository containing this reusable workflow and global rules.
- `reviewer_ref`: branch, tag, or SHA to checkout from `reviewer_repo`. Defaults to `main`.

## Secret

- `OPENAI_API_KEY`: required by `openai/codex-action@v1`.
- `REVIEWER_REPO_TOKEN`: required when this repository is private. Use a fine-grained token with read-only `Contents` access to this repository, stored in the caller repository.

## Operational Notes

- The workflow skips draft PRs and forked PRs to avoid exposing secrets.
- `concurrency` cancels stale review runs for the same PR.
- `timeout-minutes` bounds execution time.
- Use protected branches and CODEOWNERS on this repository before adopting it across production repositories.
