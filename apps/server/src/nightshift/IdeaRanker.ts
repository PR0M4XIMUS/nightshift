// @effect-diagnostics-next-line nodeBuiltinImport:off -- fingerprintIdea is a synchronous pure helper.
import * as NodeCrypto from "node:crypto";

import type { NightshiftIdeaCandidate, NightshiftTaskKind, ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { redactSecrets } from "./SecretRedactor.ts";

export interface RawIdeaSnippet {
  readonly source: string;
  readonly location: string;
  readonly text: string;
  readonly whenIso: string;
  readonly repoPath?: string;
  readonly projectId?: ProjectId;
  readonly weight: number;
  readonly endedWith?: string;
  readonly kindHint?: NightshiftTaskKind;
}

const STRONG_MARKERS =
  /\b(?:ideas?:?|todo|fixme|next:|next steps?|later|should build|we should (?:build|make|add|try|write)|i want to (?:build|make|write|try|learn)|let'?s (?:build|make)|could build|would be (?:cool|nice|great)|follow[- ]?ups?|backlog|roadmap|someday|wishlist|not done|side project)\b/gi;

const MEDIUM_MARKERS =
  /\b(?:should|maybe|eventually|explore|research|investigate|look into|compare|benchmark|try out|prototype|experiment)\b/gi;

const RESEARCH_PREFIX = /^(?:research|investigate|compare|benchmark|explore|evaluate|audit)\b/i;

const SHORT_STOPWORDS = new Set([
  "am",
  "an",
  "as",
  "at",
  "be",
  "by",
  "do",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "no",
  "of",
  "on",
  "or",
  "so",
  "to",
  "up",
  "us",
  "we",
]);

const MS_PER_DAY = 86_400_000;
const HALF_LIFE_DAYS = 14;
const MIN_RECENCY_FACTOR = 0.15;
const JACCARD_THRESHOLD = 0.6;
const CROSS_SOURCE_BONUS = 1.25;
const MAX_LOCATIONS = 6;
const MAX_TITLE_LENGTH = 120;
const MAX_SUMMARY_LENGTH = 600;
const MAX_ENDED_WITH_LENGTH = 280;

export function markerWeight(text: string): number {
  STRONG_MARKERS.lastIndex = 0;
  MEDIUM_MARKERS.lastIndex = 0;
  let strongCount = 0;
  while (STRONG_MARKERS.exec(text) !== null) {
    strongCount += 1;
  }
  let mediumCount = 0;
  while (MEDIUM_MARKERS.exec(text) !== null) {
    mediumCount += 1;
  }
  return Math.min(4.0, strongCount * 2.0 + mediumCount * 0.75);
}

function tokenize(text: string): Set<string> {
  const rawTokens = text.toLowerCase().match(/[a-z0-9]+/g);
  if (!rawTokens || rawTokens.length === 0) {
    return new Set();
  }
  const filtered = new Set<string>();
  for (const token of rawTokens) {
    if (token.length >= 2 && !SHORT_STOPWORDS.has(token)) {
      filtered.add(token);
    }
  }
  if (filtered.size > 0) {
    return filtered;
  }
  return new Set(rawTokens);
}

export function fingerprintIdea(text: string): string {
  const tokens = Array.from(tokenize(text)).toSorted();
  const canonical = tokens.length > 0 ? tokens.join(" ") : text.trim().toLowerCase();
  return NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function tokenJaccard(a: string, b: string): number {
  return setJaccard(tokenize(a), tokenize(b));
}

function truncateText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function stripLeadingDecorators(text: string): string {
  return text
    .replace(/^\(under\s+"[^"]+"\)\s*/i, "")
    .replace(/^[-*]\s*(?:\[\s\]\s*)?/, "")
    .replace(/^#+\s*/, "")
    .trim();
}

function buildTitle(text: string): string {
  const firstNonEmptyLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? text;
  const cleaned = stripLeadingDecorators(firstNonEmptyLine);
  const candidate = truncateText(
    cleaned.length > 0 ? cleaned : firstNonEmptyLine,
    MAX_TITLE_LENGTH,
  );
  return candidate.length > 0 ? candidate : "Untitled idea";
}

function inferKindHint(input: {
  readonly text: string;
  readonly source: string;
  readonly repoPath?: string;
  readonly explicit?: NightshiftTaskKind;
}): NightshiftTaskKind {
  if (input.explicit !== undefined) {
    return input.explicit;
  }
  const stripped = stripLeadingDecorators(input.text).replace(
    /^(?:\*\*|__)?(?:idea|ideas|next|next steps?|later|someday|backlog)\s*(?:\*\*|__)?\s*[:-]\s*/i,
    "",
  );
  if (RESEARCH_PREFIX.test(stripped)) {
    return "research";
  }
  if (
    input.repoPath !== undefined ||
    /(?:todo|issue)/i.test(input.source) ||
    /\b(?:TODO|FIXME)\b/i.test(input.text)
  ) {
    return "fix";
  }
  return "build";
}

function parseTimestampMs(whenIso: string, fallbackMs: number): number {
  const parsed = Date.parse(whenIso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

function recencyFactor(whenMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - whenMs) / MS_PER_DAY);
  return Math.max(MIN_RECENCY_FACTOR, Math.pow(0.5, ageDays / HALF_LIFE_DAYS));
}

interface CandidateGroup {
  fingerprint: string;
  tokens: Set<string>;
  title: string;
  summary: string;
  kindHint: NightshiftTaskKind;
  hasExplicitKindHint: boolean;
  sources: Array<string>;
  locations: Array<string>;
  mentions: number;
  bestBaseScore: number;
  extraMentionScore: number;
  crossSourceBonus: number;
  repoPath?: string;
  projectId?: ProjectId;
  endedWith?: string;
  lastSeenMs: number;
}

interface HistoryMatcher {
  readonly fingerprint: string;
  readonly fullTokens: ReadonlySet<string>;
  readonly firstLineTokens: ReadonlySet<string> | undefined;
}

function compileHistory(entries: ReadonlyArray<string>): ReadonlyArray<HistoryMatcher> {
  const matchers: Array<HistoryMatcher> = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const fullTokens = tokenize(trimmed);
    if (fullTokens.size === 0) continue;
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim();
    const firstLineTokens = firstLine && firstLine !== trimmed ? tokenize(firstLine) : undefined;
    matchers.push({
      fingerprint: fingerprintIdea(trimmed),
      fullTokens,
      firstLineTokens: firstLineTokens && firstLineTokens.size > 0 ? firstLineTokens : undefined,
    });
  }
  return matchers;
}

function matchesHistory(
  fingerprint: string,
  tokens: ReadonlySet<string>,
  history: ReadonlyArray<HistoryMatcher>,
): boolean {
  for (const entry of history) {
    if (entry.fingerprint === fingerprint) {
      return true;
    }
    if (setJaccard(tokens, entry.fullTokens) >= JACCARD_THRESHOLD) {
      return true;
    }
    if (entry.firstLineTokens && setJaccard(tokens, entry.firstLineTokens) >= JACCARD_THRESHOLD) {
      return true;
    }
  }
  return false;
}

export function rankIdeaSnippets(input: {
  readonly snippets: ReadonlyArray<RawIdeaSnippet>;
  readonly limit: number;
  readonly dismissedFingerprints: ReadonlySet<string>;
  readonly historyTitlesAndBriefs: ReadonlyArray<string>;
  readonly nowMs: number;
}): ReadonlyArray<NightshiftIdeaCandidate> {
  if (input.limit <= 0 || input.snippets.length === 0) {
    return [];
  }

  const history = compileHistory(input.historyTitlesAndBriefs);
  const groups: Array<CandidateGroup> = [];

  for (const snippet of input.snippets) {
    const redactedText = redactSecrets(snippet.text).trim();
    if (redactedText.length < 8) {
      continue;
    }

    const tokens = tokenize(redactedText);
    if (tokens.size === 0) {
      continue;
    }

    const fingerprint = fingerprintIdea(redactedText);
    if (input.dismissedFingerprints.has(fingerprint)) {
      continue;
    }
    if (matchesHistory(fingerprint, tokens, history)) {
      continue;
    }

    const redactedSummary = redactSecrets(truncateText(redactedText, MAX_SUMMARY_LENGTH));
    const redactedTitle = redactSecrets(buildTitle(redactedText));
    const redactedEndedWith =
      snippet.endedWith !== undefined
        ? redactSecrets(truncateText(snippet.endedWith, MAX_ENDED_WITH_LENGTH))
        : undefined;
    const endedWith =
      redactedEndedWith !== undefined && redactedEndedWith.length > 0
        ? redactedEndedWith
        : undefined;

    const whenMs = parseTimestampMs(snippet.whenIso, input.nowMs);
    const weight = Math.max(0.1, snippet.weight) + markerWeight(redactedText) * 0.25;
    const baseScore = weight * recencyFactor(whenMs, input.nowMs);
    const kindHint = inferKindHint({
      text: redactedText,
      source: snippet.source,
      ...(snippet.repoPath !== undefined ? { repoPath: snippet.repoPath } : {}),
      ...(snippet.kindHint !== undefined ? { explicit: snippet.kindHint } : {}),
    });

    const existing = groups.find(
      (group) =>
        group.fingerprint === fingerprint || setJaccard(group.tokens, tokens) >= JACCARD_THRESHOLD,
    );

    if (existing !== undefined) {
      existing.mentions += 1;
      if (baseScore > existing.bestBaseScore) {
        existing.extraMentionScore += existing.bestBaseScore * 0.5 + 0.5;
        existing.bestBaseScore = baseScore;
        existing.title = redactedTitle;
        existing.summary = redactedSummary;
        if (snippet.kindHint !== undefined || !existing.hasExplicitKindHint) {
          existing.kindHint = kindHint;
          existing.hasExplicitKindHint = snippet.kindHint !== undefined;
        }
      } else {
        existing.extraMentionScore += baseScore * 0.5 + 0.5;
      }

      if (!existing.sources.includes(snippet.source)) {
        existing.sources.push(snippet.source);
        existing.crossSourceBonus += CROSS_SOURCE_BONUS;
      }
      if (
        existing.locations.length < MAX_LOCATIONS &&
        !existing.locations.includes(snippet.location)
      ) {
        existing.locations.push(snippet.location);
      }
      if (whenMs > existing.lastSeenMs) {
        existing.lastSeenMs = whenMs;
      }
      if (existing.repoPath === undefined && snippet.repoPath !== undefined) {
        existing.repoPath = snippet.repoPath;
        if (!existing.hasExplicitKindHint && existing.kindHint === "build") {
          existing.kindHint = "fix";
        }
      }
      if (existing.projectId === undefined && snippet.projectId !== undefined) {
        existing.projectId = snippet.projectId;
      }
      if (
        endedWith !== undefined &&
        (existing.endedWith === undefined || whenMs >= existing.lastSeenMs)
      ) {
        existing.endedWith = endedWith;
      }
      continue;
    }

    groups.push({
      fingerprint,
      tokens,
      title: redactedTitle,
      summary: redactedSummary,
      kindHint,
      hasExplicitKindHint: snippet.kindHint !== undefined,
      sources: [snippet.source],
      locations: [snippet.location],
      mentions: 1,
      bestBaseScore: baseScore,
      extraMentionScore: 0,
      crossSourceBonus: 0,
      ...(snippet.repoPath !== undefined ? { repoPath: snippet.repoPath } : {}),
      ...(snippet.projectId !== undefined ? { projectId: snippet.projectId } : {}),
      ...(endedWith !== undefined ? { endedWith } : {}),
      lastSeenMs: whenMs,
    });
  }

  const totalScore = (group: CandidateGroup): number =>
    group.bestBaseScore + group.extraMentionScore + group.crossSourceBonus;

  const sorted = groups.toSorted((a, b) => {
    const scoreDiff = totalScore(b) - totalScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    if (b.lastSeenMs !== a.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
    return a.fingerprint.localeCompare(b.fingerprint);
  });

  return sorted.slice(0, input.limit).map((group) => ({
    id: `idea_${group.fingerprint}`,
    fingerprint: group.fingerprint,
    title: group.title,
    summary: group.summary,
    kindHint: group.kindHint,
    sources: group.sources,
    locations: group.locations,
    mentions: group.mentions,
    score: Math.round(totalScore(group) * 1000) / 1000,
    ...(group.repoPath !== undefined ? { repoPath: group.repoPath } : {}),
    ...(group.projectId !== undefined ? { projectId: group.projectId } : {}),
    ...(group.endedWith !== undefined ? { endedWith: group.endedWith } : {}),
    lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(group.lastSeenMs)),
  }));
}
