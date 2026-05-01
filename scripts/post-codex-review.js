const crypto = require("crypto");

const SEVERITY_ORDER = {
  high: 0,
  medium: 1,
  low: 2,
};

const DEFAULT_PUBLISHER_CONFIG = Object.freeze({
  anchorStrategy: "single-line",
  invalidFindingBehavior: "warn",
  maxFindings: 50,
  maxInlineComments: 20,
  minSeverity: "low",
  publishMode: "inline-and-summary",
  suggestionMode: "strict-single-line",
});

const PUBLISHER_CONFIG_KEYS = new Set(Object.keys(DEFAULT_PUBLISHER_CONFIG));

const VALID_CONFIG_VALUES = Object.freeze({
  anchorStrategy: new Set(["single-line"]),
  invalidFindingBehavior: new Set(["warn", "fail"]),
  publishMode: new Set(["inline-and-summary", "summary-only"]),
  suggestionMode: new Set(["strict-single-line", "disabled"]),
});

async function postCodexReview({ github, context, core = console, reviewPayload, publisherConfig }) {
  const pullRequest = context.payload.pull_request;
  if (!pullRequest) {
    throw new Error("Codex PR review publisher can only run on pull_request events.");
  }

  const config = loadPublisherConfig(publisherConfig);
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const pull_number = pullRequest.number;

  const parsed = parseReviewPayload(reviewPayload, { config });
  reportRejectedFindings(parsed.rejectedFindings, core);

  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number,
    per_page: 100,
  });

  const changedFiles = new Set(files.map((file) => file.filename));
  const anchorableLines = collectAnchorableLines(files);
  const existingMarkers = await collectExistingMarkers(github, { owner, repo, pull_number });

  const { comments, unanchored, duplicateCount, filteredCount } = buildReviewComments({
    payload: parsed,
    changedFiles,
    anchorableLines,
    existingMarkers,
    config,
  });

  logInfo(core, `Prepared Codex review payload: ${comments.length} inline, ${unanchored.length} summary, ${duplicateCount} duplicate, ${filteredCount} filtered, ${parsed.rejectedFindings.length} rejected.`);

  if (duplicateCount > 0) {
    logInfo(core, `Skipped ${duplicateCount} duplicate Codex review finding(s).`);
  }

  const body = buildReviewBody(parsed.summary, unanchored);

  if (comments.length === 0 && unanchored.length === 0) {
    logInfo(core, "No new Codex review findings to publish.");
    return;
  }

  try {
    const reviewRequest = {
      owner,
      repo,
      pull_number,
      event: "COMMENT",
      body,
    };

    if (comments.length > 0) {
      reviewRequest.comments = comments;
    }

    await github.rest.pulls.createReview(reviewRequest);
  } catch (error) {
    logWarning(core, `Inline review publishing failed: ${error.message}`);
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: pull_number,
      body: buildFallbackIssueComment(parsed, error),
    });
  }
}

function parseReviewPayload(rawPayload, options = {}) {
  if (!rawPayload || !rawPayload.trim()) {
    throw new Error("Codex review output is empty.");
  }

  const config = normalizePublisherConfig(options.config || options.publisherConfig || {});
  const jsonText = extractJson(rawPayload);
  const payload = JSON.parse(jsonText);

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Codex review output must be a JSON object.");
  }

  if (typeof payload.summary !== "string" || !payload.summary.trim()) {
    throw new Error("Codex review output must include a non-empty summary.");
  }

  if (!Array.isArray(payload.findings)) {
    throw new Error("Codex review output must include a findings array.");
  }

  const findings = [];
  const rejectedFindings = [];
  const rawFindings = payload.findings.slice(0, config.maxFindings);

  rawFindings.forEach((finding, index) => {
    const result = normalizeFinding(finding, index, config);
    if (result.finding) {
      findings.push(result.finding);
    } else {
      rejectedFindings.push(result.rejection);
    }
  });

  if (payload.findings.length > config.maxFindings) {
    rejectedFindings.push({
      index: `${config.maxFindings}+`,
      reason: `exceeds maxFindings ${config.maxFindings}`,
    });
  }

  if (rejectedFindings.length > 0 && config.invalidFindingBehavior === "fail") {
    throw new Error(formatRejectedFindings(rejectedFindings));
  }

  return {
    summary: payload.summary.trim(),
    findings,
    rejectedFindings,
  };
}

function extractJson(rawPayload) {
  const trimmed = rawPayload.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) {
    return fenced[1].trim();
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  return trimmed;
}

function normalizeFinding(finding, index, config = DEFAULT_PUBLISHER_CONFIG) {
  if (!finding || typeof finding !== "object") {
    return rejectFinding(index, "finding must be an object");
  }

  const ruleId = normalizeRuleId(finding.rule_id);
  const stableFingerprint = normalizeStableFingerprint(finding.fingerprint);
  const severity = String(finding.severity || "").toLowerCase();
  const title = trimToLength(finding.title, 160);
  const path = normalizePath(finding.path);
  const line = Number(finding.line);
  const side = normalizeSide(finding.side);
  const body = trimToLength(finding.body, 3000);
  const suggestionResult = normalizeSuggestion(finding.suggestion, config);

  if (!Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, severity)) {
    return rejectFinding(index, "severity must be one of high, medium, low");
  }

  if (!title || !path || !Number.isInteger(line) || line < 1 || !body) {
    return rejectFinding(index, "title, path, positive integer line, and body are required");
  }

  if (!side) {
    return rejectFinding(index, "side must be RIGHT or LEFT");
  }

  return acceptFinding({
    ruleId,
    fingerprint: stableFingerprint,
    severity,
    title,
    path,
    line,
    side,
    body,
    suggestion: suggestionResult.suggestion,
    rejectedSuggestion: suggestionResult.rejection,
  });
}

function acceptFinding(finding) {
  return { finding, rejection: null };
}

function rejectFinding(index, reason) {
  return {
    finding: null,
    rejection: {
      index,
      reason,
    },
  };
}

function normalizeRuleId(ruleId) {
  if (typeof ruleId !== "string") {
    return "";
  }

  return ruleId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

function normalizeStableFingerprint(fingerprint) {
  if (typeof fingerprint !== "string") {
    return "";
  }

  return fingerprint.trim().slice(0, 200);
}

function normalizeSide(side) {
  if (side === undefined || side === null || String(side).trim() === "") {
    return "RIGHT";
  }

  const normalized = String(side || "RIGHT").toUpperCase();
  if (normalized === "RIGHT" || normalized === "LEFT") {
    return normalized;
  }

  return "";
}

function normalizePath(path) {
  if (typeof path !== "string") {
    return "";
  }

  let normalized = path.trim().replace(/\\/g, "/");
  normalized = normalized.replace(/^\.\//, "");
  normalized = normalized.replace(/^caller\//, "");

  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return "";
  }

  return normalized;
}

function normalizeSuggestion(suggestion, config = DEFAULT_PUBLISHER_CONFIG) {
  if (typeof suggestion !== "string") {
    return { suggestion: null, rejection: null };
  }

  if (config.suggestionMode === "disabled") {
    return {
      suggestion: null,
      rejection: "suggestions are disabled by publisher configuration",
    };
  }

  const trimmed = suggestion.trimEnd();
  if (!trimmed.trim()) {
    return { suggestion: null, rejection: null };
  }

  if (trimmed.includes("```") || trimmed.includes("<!--")) {
    return {
      suggestion: null,
      rejection: "suggestion contains a fenced code block or hidden comment",
    };
  }

  if (/[\r\n]/.test(trimmed)) {
    return {
      suggestion: null,
      rejection: "suggestion must be a single-line exact replacement",
    };
  }

  return { suggestion: trimmed.slice(0, 4000), rejection: null };
}

function trimToLength(value, maxLength) {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim().slice(0, maxLength);
}

function collectAnchorableLines(files) {
  const byPath = new Map();

  for (const file of files) {
    byPath.set(file.filename, parsePatchAnchorableLines(file.patch || ""));
  }

  return byPath;
}

function parsePatchRightSideLines(patch) {
  return parsePatchAnchorableLines(patch).RIGHT;
}

function parsePatchAnchorableLines(patch) {
  const lines = {
    LEFT: new Set(),
    RIGHT: new Set(),
  };
  let oldLine = 0;
  let newLine = 0;

  for (const patchLine of patch.split("\n")) {
    const hunk = patchLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }

    if (patchLine.startsWith("+") && !patchLine.startsWith("+++")) {
      lines.RIGHT.add(newLine);
      newLine += 1;
      continue;
    }

    if (patchLine.startsWith("-") && !patchLine.startsWith("---")) {
      lines.LEFT.add(oldLine);
      oldLine += 1;
      continue;
    }

    if (patchLine.startsWith(" ")) {
      lines.LEFT.add(oldLine);
      lines.RIGHT.add(newLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return lines;
}

async function collectExistingMarkers(github, { owner, repo, pull_number }) {
  const [existingReviewComments, existingReviews, existingIssueComments] = await Promise.all([
    github.paginate(github.rest.pulls.listReviewComments, {
      owner,
      repo,
      pull_number,
      per_page: 100,
    }),
    github.paginate(github.rest.pulls.listReviews, {
      owner,
      repo,
      pull_number,
      per_page: 100,
    }),
    github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pull_number,
      per_page: 100,
    }),
  ]);

  const markers = new Set();
  for (const item of [...existingReviewComments, ...existingReviews, ...existingIssueComments]) {
    collectMarkersFromText(item.body, markers);
  }

  return markers;
}

function collectMarkersFromText(text, markers = new Set()) {
  const matches = String(text || "").matchAll(/<!-- codex-review:([a-f0-9]{16}) -->/g);
  for (const match of matches) {
    markers.add(match[1]);
  }

  return markers;
}

function buildReviewComments({
  payload,
  changedFiles,
  anchorableLines,
  existingMarkers,
  config = DEFAULT_PUBLISHER_CONFIG,
}) {
  const publisherConfig = normalizePublisherConfig(config);
  const comments = [];
  const unanchored = [];
  const seen = new Set();
  let duplicateCount = 0;

  const findings = payload.findings.filter((finding) => {
    return SEVERITY_ORDER[finding.severity] <= SEVERITY_ORDER[publisherConfig.minSeverity];
  }).sort((left, right) => {
    return SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
  });
  const filteredCount = payload.findings.length - findings.length;

  for (const finding of findings) {
    const marker = fingerprint(finding);
    const duplicateKey = `${finding.path}:${finding.side}:${finding.line}:${marker}`;

    if (seen.has(duplicateKey)) {
      continue;
    }
    seen.add(duplicateKey);

    if (existingMarkers.has(marker)) {
      duplicateCount += 1;
      continue;
    }

    if (comments.length >= publisherConfig.maxInlineComments) {
      unanchored.push(finding);
      continue;
    }

    const anchor = resolveCommentAnchor({
      finding,
      changedFiles,
      anchorableLines,
      config: publisherConfig,
    });

    if (!anchor) {
      unanchored.push(finding);
      continue;
    }

    comments.push({
      ...anchor,
      body: formatFindingBody(finding, marker, {
        includeSuggestion: anchor.side === "RIGHT",
      }),
    });
  }

  return { comments, unanchored, duplicateCount, filteredCount };
}

function resolveCommentAnchor({ finding, changedFiles, anchorableLines, config }) {
  if (config.publishMode === "summary-only") {
    return null;
  }

  if (config.maxInlineComments === 0) {
    return null;
  }

  if (config.anchorStrategy !== "single-line") {
    return null;
  }

  const fileLines = anchorableLines.get(finding.path);
  const canAnchor = (
    changedFiles.has(finding.path) &&
    fileLines &&
    fileLines[finding.side] &&
    fileLines[finding.side].has(finding.line)
  );

  if (!canAnchor) {
    return null;
  }

  return {
    path: finding.path,
    line: finding.line,
    side: finding.side,
  };
}

function formatFindingBody(finding, marker, options = {}) {
  const includeSuggestion = options.includeSuggestion !== false;
  const parts = [
    `<!-- codex-review:${marker} -->`,
    "",
    `**${severityLabel(finding.severity)}: ${finding.title}**`,
    "",
    finding.body,
  ];

  if (finding.rejectedSuggestion) {
    parts.push("", `_Suggestion omitted: ${finding.rejectedSuggestion}._`);
  }

  if (includeSuggestion && finding.suggestion) {
    parts.push("", "```suggestion", finding.suggestion, "```");
  }

  return parts.join("\n");
}

function buildReviewBody(summary, unanchored) {
  const parts = [summary.trim()];

  if (unanchored.length > 0) {
    parts.push("", "Some findings could not be anchored to the PR diff and are listed here:");
    for (const finding of unanchored) {
      const marker = fingerprint(finding);
      parts.push(
        "",
        `<!-- codex-review:${marker} -->`,
        `- **${severityLabel(finding.severity)}: ${finding.title}** (${finding.path}:${finding.line})`,
        `  ${finding.body}`,
      );
      if (finding.rejectedSuggestion) {
        parts.push(`  _Suggestion omitted: ${finding.rejectedSuggestion}._`);
      }
    }
  }

  return parts.join("\n").slice(0, 60000);
}

function buildFallbackIssueComment(payload, error) {
  const parts = [
    "Codex completed the review, but GitHub rejected the inline review request.",
    "",
    `Reason: ${error.message}`,
    "",
    payload.summary,
  ];

  for (const finding of payload.findings) {
    const marker = fingerprint(finding);
    parts.push(
      "",
      `<!-- codex-review:${marker} -->`,
      `- **${severityLabel(finding.severity)}: ${finding.title}** (${finding.path}:${finding.line})`,
      finding.body,
    );
    if (finding.rejectedSuggestion) {
      parts.push(`_Suggestion omitted: ${finding.rejectedSuggestion}._`);
    }
    if (finding.suggestion) {
      parts.push("", "```suggestion", finding.suggestion, "```");
    }
  }

  return parts.join("\n").slice(0, 60000);
}

function severityLabel(severity) {
  return severity.charAt(0).toUpperCase() + severity.slice(1);
}

function fingerprint(finding) {
  const identity = finding.fingerprint
    ? {
        fingerprint: finding.fingerprint,
        path: finding.path,
        line: finding.line,
        side: finding.side,
      }
    : {
        rule_id: finding.ruleId || "",
        severity: finding.severity,
        title: finding.ruleId ? "" : normalizeTitleForFingerprint(finding.title),
        path: finding.path,
        line: finding.line,
        side: finding.side,
      };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 16);
}

function normalizeTitleForFingerprint(title) {
  return String(title || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 160);
}

function loadPublisherConfig(rawConfig = process.env.CODEX_REVIEW_PUBLISHER_CONFIG) {
  if (!rawConfig) {
    return { ...DEFAULT_PUBLISHER_CONFIG };
  }

  if (typeof rawConfig === "object") {
    return normalizePublisherConfig(rawConfig);
  }

  const trimmed = String(rawConfig).trim();
  if (!trimmed) {
    return { ...DEFAULT_PUBLISHER_CONFIG };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`Invalid CODEX_REVIEW_PUBLISHER_CONFIG JSON: ${error.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CODEX_REVIEW_PUBLISHER_CONFIG must be a JSON object.");
  }

  return normalizePublisherConfig(parsed);
}

function normalizePublisherConfig(config = {}) {
  for (const key of Object.keys(config)) {
    if (!PUBLISHER_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown publisher config key: ${key}`);
    }
  }

  const normalized = {
    ...DEFAULT_PUBLISHER_CONFIG,
    ...config,
  };

  normalized.maxFindings = normalizePositiveInteger(
    normalized.maxFindings,
    DEFAULT_PUBLISHER_CONFIG.maxFindings,
    1,
    50,
  );
  normalized.maxInlineComments = normalizePositiveInteger(
    normalized.maxInlineComments,
    DEFAULT_PUBLISHER_CONFIG.maxInlineComments,
    0,
    100,
  );

  for (const [key, allowedValues] of Object.entries(VALID_CONFIG_VALUES)) {
    if (!allowedValues.has(normalized[key])) {
      throw new Error(`${key} must be one of: ${[...allowedValues].join(", ")}`);
    }
  }

  if (!Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, normalized.minSeverity)) {
    throw new Error("minSeverity must be one of: high, medium, low");
  }

  return normalized;
}

function normalizePositiveInteger(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const numeric = Number(value);
  if (!Number.isInteger(numeric)) {
    throw new Error(`Publisher config value must be an integer between ${min} and ${max}: ${value}`);
  }

  if (numeric < min || numeric > max) {
    throw new Error(`Publisher config value must be between ${min} and ${max}: ${value}`);
  }

  return numeric;
}

function reportRejectedFindings(rejectedFindings, core) {
  if (!rejectedFindings || rejectedFindings.length === 0) {
    return;
  }

  logWarning(core, formatRejectedFindings(rejectedFindings));
}

function formatRejectedFindings(rejectedFindings) {
  const details = rejectedFindings
    .slice(0, 10)
    .map((finding) => `#${finding.index}: ${finding.reason}`)
    .join("; ");
  const suffix = rejectedFindings.length > 10 ? `; +${rejectedFindings.length - 10} more` : "";

  return `Rejected ${rejectedFindings.length} Codex review finding(s): ${details}${suffix}`;
}

function logInfo(core, message) {
  if (core && typeof core.info === "function") {
    core.info(message);
    return;
  }

  console.info(message);
}

function logWarning(core, message) {
  if (core && typeof core.warning === "function") {
    core.warning(message);
    return;
  }

  if (core && typeof core.warn === "function") {
    core.warn(message);
    return;
  }

  console.warn(message);
}

module.exports = postCodexReview;
module.exports._private = {
  buildReviewComments,
  buildFallbackIssueComment,
  buildReviewBody,
  collectExistingMarkers,
  collectMarkersFromText,
  extractJson,
  fingerprint,
  formatFindingBody,
  loadPublisherConfig,
  normalizePath,
  parsePatchAnchorableLines,
  parsePatchRightSideLines,
  parseReviewPayload,
};
