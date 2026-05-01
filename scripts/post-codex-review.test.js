const assert = require("assert");
const fs = require("fs");
const path = require("path");
const postCodexReview = require("./post-codex-review");

const {
  buildReviewComments,
  fingerprint,
  formatFindingBody,
  loadPublisherConfig,
  parsePatchAnchorableLines,
  parsePatchRightSideLines,
  parseReviewPayload,
} = postCodexReview._private;

const patch = [
  "@@ -1,3 +1,4 @@",
  " public class UserController {",
  "+  @Autowired",
  "+  private UserService userService;",
  " }",
].join("\n");

const deletedLinePatch = [
  "@@ -10,3 +10,2 @@",
  " public class UserController {",
  "-  private LegacyService legacyService;",
  " }",
].join("\n");

assert.deepStrictEqual([...parsePatchRightSideLines(patch)], [1, 2, 3, 4]);
assert.deepStrictEqual([...parsePatchAnchorableLines(deletedLinePatch).LEFT], [10, 11, 12]);
assert.deepStrictEqual([...parsePatchAnchorableLines(deletedLinePatch).RIGHT], [10, 11]);

const payload = parseReviewPayload(`
\`\`\`json
{
  "summary": "Review completed.",
  "findings": [
    {
      "rule_id": "java.constructor-injection",
      "severity": "high",
      "title": "Field injection bypasses constructor rules",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
      "side": "RIGHT",
      "body": "Use constructor injection so dependencies are explicit.",
      "suggestion": "private final UserService userService;"
    }
  ]
}
\`\`\`
`);

const result = buildReviewComments({
  payload,
  changedFiles: new Set(["src/main/java/com/example/UserController.java"]),
  anchorableLines: new Map([
    ["src/main/java/com/example/UserController.java", parsePatchAnchorableLines(patch)],
  ]),
  existingMarkers: new Set(),
});

assert.strictEqual(result.comments.length, 1);
assert.strictEqual(result.unanchored.length, 0);
assert.strictEqual(result.comments[0].side, "RIGHT");

const body = formatFindingBody(payload.findings[0], "abc123abc123abcd");
assert.match(body, /^<!-- codex-review:abc123abc123abcd -->/);
assert.match(body, /```suggestion\nprivate final UserService userService;\n```$/);

const rephrasedPayload = parseReviewPayload(`
{
  "summary": "Review completed again.",
  "findings": [
    {
      "rule_id": "java.constructor-injection",
      "severity": "high",
      "title": "Constructor injection should be used",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
      "side": "RIGHT",
      "body": "Prefer constructor injection for this dependency.",
      "suggestion": "private final UserService userService;"
    }
  ]
}
`);

const existingMarker = fingerprint(payload.findings[0]);
assert.strictEqual(existingMarker, fingerprint(rephrasedPayload.findings[0]));

const deduped = buildReviewComments({
  payload: rephrasedPayload,
  changedFiles: new Set(["src/main/java/com/example/UserController.java"]),
  anchorableLines: new Map([
    ["src/main/java/com/example/UserController.java", parsePatchAnchorableLines(patch)],
  ]),
  existingMarkers: new Set([existingMarker]),
});

assert.strictEqual(deduped.comments.length, 0);
assert.strictEqual(deduped.duplicateCount, 1);

const invalidPayload = parseReviewPayload(`
{
  "summary": "Review completed.",
  "findings": [
    {
      "severity": "critical",
      "title": "Unsupported severity",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
      "body": "This should be rejected.",
      "suggestion": null
    },
    {
      "severity": "low",
      "title": "Valid finding",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
      "body": "This should remain.",
      "suggestion": null
    }
  ]
}
`);

assert.strictEqual(invalidPayload.findings.length, 1);
assert.strictEqual(invalidPayload.rejectedFindings.length, 1);
assert.match(invalidPayload.rejectedFindings[0].reason, /severity/);

assert.throws(
  () => parseReviewPayload(`
  {
    "summary": "Review completed.",
    "findings": [
      {
        "severity": "critical",
        "title": "Unsupported severity",
        "path": "src/main/java/com/example/UserController.java",
        "line": 2,
        "body": "This should fail.",
        "suggestion": null
      }
    ]
  }
  `, { config: { invalidFindingBehavior: "fail" } }),
  /Rejected 1 Codex review finding/,
);

const unsafeSuggestionPayload = parseReviewPayload(`
{
  "summary": "Review completed.",
  "findings": [
    {
      "rule_id": "java.constructor-injection",
      "severity": "medium",
      "title": "Suggestion needs more than one line",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
      "body": "This suggestion cannot be safely applied to one line.",
      "suggestion": "private final UserService userService;\\nprivate final OtherService otherService;"
    }
  ]
}
`);

assert.strictEqual(unsafeSuggestionPayload.findings[0].suggestion, null);
assert.match(unsafeSuggestionPayload.findings[0].rejectedSuggestion, /single-line/);
assert.doesNotMatch(
  formatFindingBody(unsafeSuggestionPayload.findings[0], "abc123abc123abcd"),
  /```suggestion/,
);

const summaryOnly = buildReviewComments({
  payload,
  changedFiles: new Set(["src/main/java/com/example/UserController.java"]),
  anchorableLines: new Map([
    ["src/main/java/com/example/UserController.java", parsePatchAnchorableLines(patch)],
  ]),
  existingMarkers: new Set(),
  config: { publishMode: "summary-only" },
});

assert.strictEqual(summaryOnly.comments.length, 0);
assert.strictEqual(summaryOnly.unanchored.length, 1);

const limitedInline = buildReviewComments({
  payload: {
    summary: "Review completed.",
    findings: [
      payload.findings[0],
      {
        ...payload.findings[0],
        ruleId: "java.second-finding",
        line: 3,
        title: "Second finding",
      },
    ],
  },
  changedFiles: new Set(["src/main/java/com/example/UserController.java"]),
  anchorableLines: new Map([
    ["src/main/java/com/example/UserController.java", parsePatchAnchorableLines(patch)],
  ]),
  existingMarkers: new Set(),
  config: { maxInlineComments: 1 },
});

assert.strictEqual(limitedInline.comments.length, 1);
assert.strictEqual(limitedInline.unanchored.length, 1);

assert.throws(
  () => parseReviewPayload(`
  {
    "summary": "Review completed.",
    "findings": [
      {
        "severity": "low",
        "title": "Invalid side",
        "path": "src/main/java/com/example/UserController.java",
        "line": 2,
        "side": "CENTER",
        "body": "This should fail.",
        "suggestion": null
      }
    ]
  }
  `, { config: { invalidFindingBehavior: "fail" } }),
  /side must be RIGHT or LEFT/,
);

assert.deepStrictEqual(loadPublisherConfig('{"maxInlineComments":0,"minSeverity":"medium"}'), {
  anchorStrategy: "single-line",
  invalidFindingBehavior: "warn",
  maxFindings: 50,
  maxInlineComments: 0,
  minSeverity: "medium",
  publishMode: "inline-and-summary",
  suggestionMode: "strict-single-line",
});

const workflowPath = path.join(__dirname, "..", ".github", "workflows", "codex-pr-review.yaml");
const workflow = fs.readFileSync(workflowPath, "utf8");
assert.match(workflow, /REVIEWER_REPO_TOKEN:\n\s+required: false/);
assert.match(workflow, /token: \$\{\{ secrets\.REVIEWER_REPO_TOKEN \|\| github\.token \}\}/);

const schemaPath = path.join(__dirname, "..", "codex", "review-schema.json");
const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
const findingSchema = schema.properties.findings.items;
assert.deepStrictEqual(new Set(findingSchema.required), new Set(Object.keys(findingSchema.properties)));
assert.deepStrictEqual(findingSchema.properties.fingerprint.type, ["string", "null"]);

console.log("post-codex-review tests passed");
