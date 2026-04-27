const crypto = require("crypto");

const SEVERITY_ORDER = {
  high: 0,
  medium: 1,
  low: 2,
};

const MAX_INLINE_COMMENTS = 20;

async function postCodexReview({ github, context, core = console, reviewPayload }) {
  const pullRequest = context.payload.pull_request;
  if (!pullRequest) {
    throw new Error("Codex PR review publisher can only run on pull_request events.");
  }

  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const pull_number = pullRequest.number;

  const parsed = parseReviewPayload(reviewPayload);
  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number,
    per_page: 100,
  });

  const changedFiles = new Set(files.map((file) => file.filename));
  const anchorableLines = collectAnchorableLines(files);
  const existingMarkers = await collectExistingMarkers(github, { owner, repo, pull_number });

  const { comments, unanchored, duplicateCount } = buildReviewComments({
    payload: parsed,
    changedFiles,
    anchorableLines,
    existingMarkers,
  });

  if (duplicateCount > 0) {
    core.info(`Skipped ${duplicateCount} duplicate Codex review finding(s).`);
  }

  const body = buildReviewBody(parsed.summary, unanchored);

  if (comments.length === 0 && unanchored.length === 0) {
    core.info("No new Codex review findings to publish.");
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
    core.warning(`Inline review publishing failed: ${error.message}`);
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: pull_number,
      body: buildFallbackIssueComment(parsed, error),
    });
  }
}

function parseReviewPayload(rawPayload) {
  if (!rawPayload || !rawPayload.trim()) {
    throw new Error("Codex review output is empty.");
  }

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

  return {
    summary: payload.summary.trim(),
    findings: payload.findings.slice(0, MAX_INLINE_COMMENTS).map(normalizeFinding).filter(Boolean),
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

function normalizeFinding(finding) {
  if (!finding || typeof finding !== "object") {
    return null;
  }

  const severity = String(finding.severity || "").toLowerCase();
  const title = trimToLength(finding.title, 160);
  const path = normalizePath(finding.path);
  const line = Number(finding.line);
  const body = trimToLength(finding.body, 3000);
  const suggestion = normalizeSuggestion(finding.suggestion);

  if (!Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, severity)) {
    return null;
  }

  if (!title || !path || !Number.isInteger(line) || line < 1 || !body) {
    return null;
  }

  return {
    severity,
    title,
    path,
    line,
    body,
    suggestion,
  };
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

function normalizeSuggestion(suggestion) {
  if (typeof suggestion !== "string") {
    return null;
  }

  const trimmed = suggestion.trimEnd();
  if (!trimmed.trim()) {
    return null;
  }

  if (trimmed.includes("```") || trimmed.includes("<!--")) {
    return null;
  }

  return trimmed.slice(0, 4000);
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
    byPath.set(file.filename, parsePatchRightSideLines(file.patch || ""));
  }

  return byPath;
}

function parsePatchRightSideLines(patch) {
  const lines = new Set();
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
      lines.add(newLine);
      newLine += 1;
      continue;
    }

    if (patchLine.startsWith("-") && !patchLine.startsWith("---")) {
      oldLine += 1;
      continue;
    }

    if (patchLine.startsWith(" ")) {
      lines.add(newLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return lines;
}

async function collectExistingMarkers(github, params) {
  const existingComments = await github.paginate(github.rest.pulls.listReviewComments, {
    ...params,
    per_page: 100,
  });

  const markers = new Set();
  for (const comment of existingComments) {
    const matches = String(comment.body || "").matchAll(/<!-- codex-review:([a-f0-9]{16}) -->/g);
    for (const match of matches) {
      markers.add(match[1]);
    }
  }

  return markers;
}

function buildReviewComments({ payload, changedFiles, anchorableLines, existingMarkers }) {
  const comments = [];
  const unanchored = [];
  const seen = new Set();
  let duplicateCount = 0;

  const findings = [...payload.findings].sort((left, right) => {
    return SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
  });

  for (const finding of findings) {
    const marker = fingerprint(finding);
    const duplicateKey = `${finding.path}:${finding.line}:${marker}`;

    if (seen.has(duplicateKey)) {
      continue;
    }
    seen.add(duplicateKey);

    if (existingMarkers.has(marker)) {
      duplicateCount += 1;
      continue;
    }

    const fileLines = anchorableLines.get(finding.path);
    const canAnchor = changedFiles.has(finding.path) && fileLines && fileLines.has(finding.line);

    if (!canAnchor) {
      unanchored.push(finding);
      continue;
    }

    comments.push({
      path: finding.path,
      line: finding.line,
      side: "RIGHT",
      body: formatFindingBody(finding, marker),
    });

    if (comments.length >= MAX_INLINE_COMMENTS) {
      break;
    }
  }

  return { comments, unanchored, duplicateCount };
}

function formatFindingBody(finding, marker) {
  const parts = [
    `<!-- codex-review:${marker} -->`,
    "",
    `**${severityLabel(finding.severity)}: ${finding.title}**`,
    "",
    finding.body,
  ];

  if (finding.suggestion) {
    parts.push("", "```suggestion", finding.suggestion, "```");
  }

  return parts.join("\n");
}

function buildReviewBody(summary, unanchored) {
  const parts = [summary.trim()];

  if (unanchored.length > 0) {
    parts.push("", "Some findings could not be anchored to the PR diff and are listed here:");
    for (const finding of unanchored) {
      parts.push(
        "",
        `- **${severityLabel(finding.severity)}: ${finding.title}** (${finding.path}:${finding.line})`,
        `  ${finding.body}`,
      );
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
    parts.push("", `- **${severityLabel(finding.severity)}: ${finding.title}** (${finding.path}:${finding.line})`, finding.body);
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
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      severity: finding.severity,
      title: finding.title,
      path: finding.path,
      line: finding.line,
      body: finding.body,
      suggestion: finding.suggestion || "",
    }))
    .digest("hex")
    .slice(0, 16);
}

module.exports = postCodexReview;
module.exports._private = {
  buildReviewComments,
  extractJson,
  formatFindingBody,
  normalizePath,
  parsePatchRightSideLines,
  parseReviewPayload,
};
