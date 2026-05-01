# AI PR Review Codex Workflows

Reusable GitHub Actions workflow for AI-assisted pull request review with `openai/codex-action@v1`.

The workflow composes shared review rules, runs Codex in read-only mode against the PR diff, validates structured JSON output, and publishes findings through GitHub's native pull request review API.

## Recommended Usage

Pin the reusable workflow and reviewer rules repository to an immutable release tag or commit SHA in production. Use `@main` only for short-lived experiments.

```yaml
name: Codex PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  codex-pr-review:
    uses: hcagricakir/ai-pr-review-codex-workflows/.github/workflows/codex-pr-review.yaml@<pinned-tag-or-sha>
    permissions:
      contents: read
      pull-requests: write
      issues: write
    with:
      reviewer_repo: hcagricakir/ai-pr-review-codex-workflows
      reviewer_ref: <same-pinned-tag-or-sha>
      review_profile: strict
      extra_rules_path: .codex
      publisher_config: >-
        {
          "invalidFindingBehavior": "fail",
          "anchorStrategy": "single-line",
          "maxFindings": 50,
          "maxInlineComments": 20,
          "minSeverity": "low",
          "publishMode": "inline-and-summary",
          "suggestionMode": "strict-single-line"
        }
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      # Required only when reviewer_repo is private.
      REVIEWER_REPO_TOKEN: ${{ secrets.REVIEWER_REPO_TOKEN }}
```

For public `reviewer_repo` usage, `REVIEWER_REPO_TOKEN` can be omitted. For private `reviewer_repo` usage, provide a fine-grained token with read-only `Contents` access to this repository.

## Inputs

- `review_profile`: `strict` or `relaxed`. Defaults to `strict`.
- `extra_rules_path`: repository-relative path containing caller-specific Markdown rules. Defaults to `.codex`. Absolute paths and `..` segments are rejected.
- `reviewer_repo`: repository containing the reusable workflow, shared rules, schema, and publisher script.
- `reviewer_ref`: branch, tag, or SHA used to checkout `reviewer_repo`. Defaults to `main`, but production callers should pin to a tag or SHA.
- `publisher_config`: JSON object controlling review publishing behavior. Defaults to `{"invalidFindingBehavior":"fail"}` at the reusable workflow boundary.

## Publisher Config

`publisher_config` is validated before Codex runs so misconfiguration fails early.

| Key | Values | Default | Behavior |
| --- | --- | --- | --- |
| `invalidFindingBehavior` | `fail`, `warn` | `warn` in the script, `fail` in the reusable workflow | Controls whether invalid findings fail publishing or are logged and skipped. |
| `anchorStrategy` | `single-line` | `single-line` | Publishes one GitHub review comment per anchorable finding. |
| `maxFindings` | integer `1..50` | `50` | Maximum findings parsed from Codex output. The current schema caps Codex output at `50`. |
| `maxInlineComments` | integer `0..100` | `20` | Maximum inline comments to create. Extra findings fall back to the review summary body. Use `0` for summary-only behavior. |
| `minSeverity` | `high`, `medium`, `low` | `low` | Lowest severity that will be published. |
| `publishMode` | `inline-and-summary`, `summary-only` | `inline-and-summary` | Controls whether anchorable findings are published inline or all findings are listed in the summary body. |
| `suggestionMode` | `strict-single-line`, `disabled` | `strict-single-line` | Controls GitHub suggestion block publishing. |

Unknown config keys and out-of-range numeric values fail fast.

## Output Contract

Codex is constrained by [codex/review-schema.json](codex/review-schema.json) and must return only JSON:

```json
{
  "summary": "Concise review summary.",
  "findings": [
    {
      "rule_id": "java.constructor-injection",
      "fingerprint": null,
      "severity": "medium",
      "title": "Field injection is used",
      "path": "src/main/java/example/UserController.java",
      "line": 21,
      "side": "RIGHT",
      "body": "Use constructor injection so dependencies are explicit and testable.",
      "suggestion": "private final UserService userService;"
    }
  ]
}
```

Finding fields:

- `rule_id`: stable lowercase issue identifier. It must not depend on prose wording.
- `fingerprint`: required nullable field. Set to `null` unless a stable domain-specific fingerprint is available.
- `severity`: `high`, `medium`, or `low`.
- `path`: repository-relative file path.
- `line`: `RIGHT` head-side line for additions/context or `LEFT` base-side line for deleted lines.
- `side`: `RIGHT` or `LEFT`.
- `body`: actionable explanation and remediation path.
- `suggestion`: exact single-line replacement when safe; otherwise `null`.

The Codex structured output schema requires every defined finding property to be present. Nullable fields such as `fingerprint` and `suggestion` must still be included.

## Instruction Composition

The reusable workflow builds `caller/.codex-runtime/combined-instructions.md` in this order:

1. Workflow-generated review contract and diff instructions.
2. Global rules from `codex/global/*.md` in this repository.
3. Repo-specific rules from the caller repository under `extra_rules_path`.

Global rules are always applied. Repo-specific rules can extend them but must not weaken correctness, security, or maintainability expectations.

The combined instruction file is uploaded as a short-lived artifact for debugging.

## Publishing Behavior

The publisher uses GitHub's native pull request review API:

- Anchorable findings become inline review comments.
- `RIGHT` comments target head-side lines; `LEFT` comments target deleted base-side lines.
- Unanchored findings fall back to the review summary body.
- If inline review creation fails, the workflow posts a fallback issue comment.
- Hidden `<!-- codex-review:... -->` markers are emitted for inline, summary, and fallback findings.
- Reruns collect markers from existing inline comments, review bodies, and issue comments to avoid duplicate findings.
- Findings are sorted by severity before publishing.
- Findings below `minSeverity` are filtered and logged.

Suggestion behavior:

- With `suggestionMode: "strict-single-line"`, GitHub suggestion blocks are emitted only for single-line replacements without fenced code blocks or hidden comments.
- Unsafe suggestions are not published as GitHub suggestion blocks; the comment includes a `Suggestion omitted` note.
- Suggestions are emitted only on `RIGHT`-side inline comments.

The POC run in `ai-pr-review-codex-action-poc` verified inline comments, unsafe suggestion omission, and `LEFT`-side deleted-line comments.

## Security And Operations

- The job skips draft PRs and forked PRs to avoid exposing secrets.
- The reusable workflow runs Codex with `sandbox: read-only`.
- Job permissions are scoped to `contents: read`, `pull-requests: write`, and `issues: write`.
- `concurrency` cancels stale review runs for the same PR.
- `timeout-minutes: 20` bounds runtime.
- `review_profile`, `extra_rules_path`, and `publisher_config` are validated before Codex runs.
- Use protected branches and CODEOWNERS on this repository before enterprise adoption.
- Publish immutable release tags and ask caller repositories to pin both `uses:` and `reviewer_ref`.
- Keep `OPENAI_API_KEY` scoped to trusted same-repository PRs; do not enable this workflow for forked PRs without a separate threat model.

## Local Validation

Run:

```sh
npm test
node -c scripts/post-codex-review.js
git diff --check
```

`actionlint` is recommended for workflow validation when available in the local environment or CI.
