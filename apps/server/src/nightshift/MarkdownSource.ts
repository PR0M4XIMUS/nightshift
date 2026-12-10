// @effect-diagnostics nodeBuiltinImport:off -- bounded local directory traversal for markdown note scanning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { RawIdeaSnippet } from "./IdeaRanker.ts";

const MAX_WALK_DEPTH = 5;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNIPPET_LENGTH = 500;
const MS_PER_DAY = 86_400_000;

const IDEA_PREFIX_REGEX =
  /^(?:[-*]\s+)?(?:\*\*|__)?(?:todo|fixme|idea|ideas|next|next steps?|later|someday|follow[- ]?ups?|backlog|not done|wishlist|open questions?|roadmap)\b\s*(?:\*\*|__)?\s*[:-]/i;

const IDEA_HEADING_REGEX =
  /\b(?:ideas?|todo|to do|next steps?|later|someday|backlog|wishlist|follow[- ]?ups?|not done|open questions?|roadmap|plans?)\b/i;

const CHECKED_PREFIXES = ["- [x]", "- [X]", "* [x]", "* [X]"] as const;

function expandTilde(inputPath: string): string {
  if (inputPath === "~") {
    return NodeOS.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parseCodeFence(line: string): { readonly marker: string; readonly info: string } | null {
  const first = line[0];
  if (first !== "`" && first !== "~") {
    return null;
  }
  let width = 0;
  while (width < line.length && line[width] === first) {
    width += 1;
  }
  if (width < 3) {
    return null;
  }
  const info = line.slice(width);
  if (first === "`" && info.includes("`")) {
    return null;
  }
  return { marker: line.slice(0, width), info };
}

function truncateSnippet(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_SNIPPET_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_SNIPPET_LENGTH - 3).trimEnd()}...`;
}

export function extractMarkdownSnippets(input: {
  readonly body: string;
  readonly source: string;
  readonly location: string;
  readonly whenIso: string;
  readonly repoPath?: string;
  readonly projectId?: ProjectId;
}): ReadonlyArray<RawIdeaSnippet> {
  const out: Array<RawIdeaSnippet> = [];
  const lines = input.body.split(/\r?\n/);
  let heading = "";
  let openFence: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    const fence = parseCodeFence(line);
    if (openFence !== null) {
      if (fence !== null && fence.info.trim() === "" && fence.marker.startsWith(openFence)) {
        openFence = null;
      }
      continue;
    }
    if (fence !== null) {
      openFence = fence.marker;
      continue;
    }
    if (line.length === 0) {
      continue;
    }
    if (line.startsWith("#")) {
      heading = line.replace(/^#+\s*/, "").trim();
      continue;
    }

    const unchecked = line.startsWith("- [ ]")
      ? line.slice(5).trim()
      : line.startsWith("* [ ]")
        ? line.slice(5).trim()
        : null;
    const isChecked = CHECKED_PREFIXES.some((prefix) => line.startsWith(prefix));
    const isListItem = !isChecked && (line.startsWith("- ") || line.startsWith("* "));

    let weight = 0;
    if (unchecked !== null) {
      weight = unchecked.length >= 6 ? 3.0 : 0;
    } else if (IDEA_PREFIX_REGEX.test(line)) {
      weight = 2.5;
    } else if (isListItem && IDEA_HEADING_REGEX.test(heading) && line.length >= 12) {
      weight = 2.5;
    }

    if (weight < 1.0) {
      continue;
    }

    const baseContent = unchecked ?? line.replace(/^[-*]\s+/, "");
    let text = heading.length > 0 ? `(under "${heading}") ${baseContent}` : baseContent;

    for (let offset = 1; offset <= 2; offset += 1) {
      const next = (lines[i + offset] ?? "").trim();
      if (
        next.length === 0 ||
        next.startsWith("#") ||
        next.startsWith("- ") ||
        next.startsWith("* ") ||
        parseCodeFence(next) !== null ||
        IDEA_PREFIX_REGEX.test(next)
      ) {
        break;
      }
      text = `${text} ${next}`;
    }

    out.push({
      source: input.source,
      location: `${input.location}:${i + 1}`,
      text: truncateSnippet(text),
      whenIso: input.whenIso,
      ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      weight,
    });
  }

  return out;
}

function walkMarkdownFiles(rootDir: string, cutoffMs: number, collected: Set<string>): void {
  const stack: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: rootDir, depth: 0 },
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;

    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || current.depth >= MAX_WALK_DEPTH) {
          continue;
        }
        stack.push({ dir: NodePath.join(current.dir, entry.name), depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) {
        continue;
      }
      const filePath = NodePath.join(current.dir, entry.name);
      try {
        const stat = NodeFS.statSync(filePath);
        if (stat.size <= MAX_FILE_BYTES && stat.mtimeMs >= cutoffMs) {
          collected.add(filePath);
        }
      } catch {
        continue;
      }
    }
  }
}

export const collectMarkdownSnippets = Effect.fn("MarkdownSource.collect")(function* (input: {
  readonly dirs: ReadonlyArray<string>;
  readonly lookbackDays: number;
  readonly nowMs?: number;
}) {
  const resolvedNowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  return yield* Effect.sync((): ReadonlyArray<RawIdeaSnippet> => {
    const nowMs = resolvedNowMs;
    const maxAgeDays = Math.max(input.lookbackDays * 4, 60);
    const cutoffMs = nowMs - maxAgeDays * MS_PER_DAY;
    const files = new Set<string>();

    for (const rawDir of input.dirs) {
      const resolved = NodePath.resolve(expandTilde(rawDir));
      try {
        if (!NodeFS.statSync(resolved).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      walkMarkdownFiles(resolved, cutoffMs, files);
    }

    const snippets: Array<RawIdeaSnippet> = [];
    for (const filePath of Array.from(files).toSorted()) {
      try {
        const stat = NodeFS.statSync(filePath);
        const body = NodeFS.readFileSync(filePath, "utf8");
        const whenIso = DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(stat.mtimeMs)));
        snippets.push(
          ...extractMarkdownSnippets({
            body,
            source: "markdown",
            location: filePath,
            whenIso,
          }),
        );
      } catch {
        continue;
      }
    }
    return snippets;
  });
});
