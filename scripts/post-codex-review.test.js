const assert = require("assert");
const postCodexReview = require("./post-codex-review");

const {
  buildReviewComments,
  formatFindingBody,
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

assert.deepStrictEqual([...parsePatchRightSideLines(patch)], [1, 2, 3, 4]);

const payload = parseReviewPayload(`
\`\`\`json
{
  "summary": "Review completed.",
  "findings": [
    {
      "severity": "high",
      "title": "Field injection bypasses constructor rules",
      "path": "src/main/java/com/example/UserController.java",
      "line": 2,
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
    ["src/main/java/com/example/UserController.java", parsePatchRightSideLines(patch)],
  ]),
  existingMarkers: new Set(),
});

assert.strictEqual(result.comments.length, 1);
assert.strictEqual(result.unanchored.length, 0);

const body = formatFindingBody(payload.findings[0], "abc123abc123abcd");
assert.match(body, /^<!-- codex-review:abc123abc123abcd -->/);
assert.match(body, /```suggestion\nprivate final UserService userService;\n```$/);

console.log("post-codex-review tests passed");
