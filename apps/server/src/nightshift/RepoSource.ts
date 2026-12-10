// @effect-diagnostics nodeBuiltinImport:off -- spawns git/gh with fixed argument arrays and walks local repo directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { RawIdeaSnippet } from "./IdeaRanker.ts";
import { extractMarkdownSnippets } from "./MarkdownSource.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const MS_PER_DAY = 86_400_000;
const MAX_REPOS = 200;
const MAX_GITHUB_REPOS = 15;
const MAX_TODOS_PER_REPO = 15;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const MAX_TODO_LENGTH = 300;
const MAX_ISSUE_LENGTH = 500;
const GIT_TIMEOUT_MS = 10_000;
const GH_TIMEOUT_MS = 15_000;

const REPO_NOTE_FILES = [
  "TODO.md",
  "IDEAS.md",
  "ROADMAP.md",
  "BACKLOG.md",
  "NOTES.md",
  "PLAN.md",
] as const;

interface DiscoveredRepo {
  readonly repoPath: string;
  readonly projectId?: ProjectId | undefined;
  readonly isRegisteredProject: boolean;
}

interface ExecResult {
  readonly ok: boolean;
  readonly stdout: string;
}

function expandTilde(inputPath: string): string {
  if (inputPath === "~") {
    return NodeOS.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function truncateText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function hasGitMarker(dirPath: string): boolean {
  try {
    return NodeFS.existsSync(NodePath.join(dirPath, ".git"));
  } catch {
    return false;
  }
}

function isDir(dirPath: string): boolean {
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function discoverReposFromRoot(
  rawRoot: string,
  projectId: ProjectId | undefined,
  isRegisteredProject: boolean,
  repos: Map<string, DiscoveredRepo>,
): void {
  const root = NodePath.resolve(expandTilde(rawRoot));
  if (!isDir(root)) {
    return;
  }

  const register = (repoPath: string, registered: boolean) => {
    const existing = repos.get(repoPath);
    if (existing) {
      if ((registered && !existing.isRegisteredProject) || (!existing.projectId && projectId)) {
        repos.set(repoPath, {
          repoPath,
          isRegisteredProject: existing.isRegisteredProject || registered,
          ...((existing.projectId ?? projectId)
            ? { projectId: existing.projectId ?? projectId }
            : {}),
        });
      }
      return;
    }
    if (repos.size >= MAX_REPOS) {
      return;
    }
    repos.set(repoPath, {
      repoPath,
      isRegisteredProject: registered,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  };

  if (hasGitMarker(root)) {
    register(root, isRegisteredProject);
    return;
  }

  let level1: ReadonlyArray<NodeFS.Dirent>;
  try {
    level1 = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry1 of level1) {
    if (!entry1.isDirectory() || entry1.name.startsWith(".") || entry1.name === "node_modules") {
      continue;
    }
    const dir1 = NodePath.join(root, entry1.name);
    if (hasGitMarker(dir1)) {
      register(dir1, false);
      continue;
    }
    let level2: ReadonlyArray<NodeFS.Dirent>;
    try {
      level2 = NodeFS.readdirSync(dir1, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry2 of level2) {
      if (!entry2.isDirectory() || entry2.name.startsWith(".") || entry2.name === "node_modules") {
        continue;
      }
      const dir2 = NodePath.join(dir1, entry2.name);
      if (hasGitMarker(dir2)) {
        register(dir2, false);
      }
    }
  }
}

function repoActivityMtimeMs(repoPath: string): number | null {
  const gitPath = NodePath.join(repoPath, ".git");
  const candidates = [
    NodePath.join(gitPath, "index"),
    NodePath.join(gitPath, "HEAD"),
    NodePath.join(gitPath, "FETCH_HEAD"),
    NodePath.join(gitPath, "logs", "HEAD"),
    gitPath,
  ];
  let latest: number | null = null;
  for (const candidate of candidates) {
    try {
      const mtimeMs = NodeFS.statSync(candidate).mtimeMs;
      if (latest === null || mtimeMs > latest) {
        latest = mtimeMs;
      }
    } catch {
      continue;
    }
  }
  return latest;
}

async function runCommand(
  cmd: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly timeoutMs: number },
): Promise<ExecResult> {
  try {
    const result = await execFileAsync(cmd, [...args], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      timeout: options.timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
    });
    return { ok: true, stdout: result.stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function parseIsoOrFallback(value: unknown, fallbackIso: string): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return DateTime.formatIso(DateTime.makeUnsafe(parsed));
    }
  }
  return fallbackIso;
}

function isGitHubRemoteUrl(remoteUrl: string): boolean {
  const trimmed = remoteUrl.trim().toLowerCase();
  return (
    trimmed.includes("github.com:") ||
    trimmed.includes("github.com/") ||
    trimmed.startsWith("ssh://git@github.com/")
  );
}

async function collectRepoTodosAndNotes(
  repo: DiscoveredRepo,
  nowIso: string,
): Promise<ReadonlyArray<RawIdeaSnippet>> {
  const snippets: Array<RawIdeaSnippet> = [];
  const noteLocations = new Set<string>();

  for (const fileName of REPO_NOTE_FILES) {
    const filePath = NodePath.join(repo.repoPath, fileName);
    try {
      const stat = NodeFS.statSync(filePath);
      if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
        continue;
      }
      const body = NodeFS.readFileSync(filePath, "utf8");
      const whenIso = DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(stat.mtimeMs)));
      const extracted = extractMarkdownSnippets({
        body,
        source: "repo-notes",
        location: filePath,
        whenIso,
        repoPath: repo.repoPath,
        ...(repo.projectId !== undefined ? { projectId: repo.projectId } : {}),
      });
      for (const item of extracted) {
        noteLocations.add(item.location);
        snippets.push(item);
      }
    } catch {
      continue;
    }
  }

  const grep = await runCommand(
    "git",
    ["-C", repo.repoPath, "grep", "-n", "-I", "-E", "--max-count=3", "(TODO|FIXME)[:(]"],
    { timeoutMs: GIT_TIMEOUT_MS },
  );

  if (grep.ok && grep.stdout.length > 0) {
    const mtimeMs = repoActivityMtimeMs(repo.repoPath);
    const whenIso =
      mtimeMs !== null ? DateTime.formatIso(DateTime.makeUnsafe(Math.trunc(mtimeMs))) : nowIso;
    let count = 0;

    for (const rawLine of grep.stdout.split(/\r?\n/)) {
      if (count >= MAX_TODOS_PER_REPO) break;
      if (rawLine.length === 0) continue;

      const firstColon = rawLine.indexOf(":");
      if (firstColon <= 0) continue;
      const secondColon = rawLine.indexOf(":", firstColon + 1);
      if (secondColon <= firstColon + 1) continue;

      const relFile = rawLine.slice(0, firstColon);
      const lineNum = rawLine.slice(firstColon + 1, secondColon);
      const text = rawLine.slice(secondColon + 1).trim();

      if (
        relFile.includes("node_modules") ||
        relFile.includes("vendor/") ||
        relFile.endsWith(".min.js") ||
        relFile.endsWith(".lock")
      ) {
        continue;
      }

      const location = `${NodePath.join(repo.repoPath, relFile)}:${lineNum}`;
      if (noteLocations.has(location)) {
        continue;
      }

      const words = text
        .replace(/^[/#*\-<!\s]+/, "")
        .split(/\s+/)
        .filter((word) => word.length > 0);
      if (words.length < 4) {
        continue;
      }

      count += 1;
      snippets.push({
        source: "repo-todo",
        location,
        text: truncateText(text, MAX_TODO_LENGTH),
        whenIso,
        repoPath: repo.repoPath,
        ...(repo.projectId !== undefined ? { projectId: repo.projectId } : {}),
        weight: 1.0,
        kindHint: "fix",
      });
    }
  }

  return snippets;
}

interface GhIssueRow {
  readonly number?: number;
  readonly title?: string;
  readonly body?: string | null;
  readonly url?: string;
  readonly updatedAt?: string;
  readonly repository?: { readonly name?: string; readonly nameWithOwner?: string } | null;
}

function parseGhIssues(stdout: string): ReadonlyArray<GhIssueRow> {
  if (!stdout.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<GhIssueRow>) : [];
  } catch {
    return [];
  }
}

async function collectGitHubIssues(
  repos: ReadonlyArray<DiscoveredRepo>,
  nowIso: string,
): Promise<ReadonlyArray<RawIdeaSnippet>> {
  const seenUrls = new Set<string>();
  const snippets: Array<RawIdeaSnippet> = [];

  const pushIssue = (
    issue: GhIssueRow,
    matchedRepo: DiscoveredRepo | undefined,
    weight: number,
  ) => {
    const url = typeof issue.url === "string" ? issue.url.trim() : "";
    const title = typeof issue.title === "string" ? issue.title.trim() : "";
    if (!url || !title || seenUrls.has(url)) {
      return;
    }
    seenUrls.add(url);
    const body = typeof issue.body === "string" ? issue.body.trim() : "";
    const combined = body.length > 0 ? `${title}. ${body}` : title;
    snippets.push({
      source: "github-issue",
      location: url,
      text: truncateText(combined, MAX_ISSUE_LENGTH),
      whenIso: parseIsoOrFallback(issue.updatedAt, nowIso),
      ...(matchedRepo ? { repoPath: matchedRepo.repoPath } : {}),
      ...(matchedRepo?.projectId !== undefined ? { projectId: matchedRepo.projectId } : {}),
      weight,
      kindHint: "fix",
    });
  };

  const repoQueryCandidates = repos.slice(0, MAX_GITHUB_REPOS);
  for (const repo of repoQueryCandidates) {
    const remote = await runCommand("git", ["-C", repo.repoPath, "remote", "get-url", "origin"], {
      timeoutMs: 4_000,
    });
    if (!remote.ok || !isGitHubRemoteUrl(remote.stdout)) {
      continue;
    }
    const listed = await runCommand(
      "gh",
      [
        "issue",
        "list",
        "--state",
        "open",
        "--limit",
        "30",
        "--json",
        "number,title,body,url,updatedAt",
      ],
      { cwd: repo.repoPath, timeoutMs: GH_TIMEOUT_MS },
    );
    if (!listed.ok) {
      continue;
    }
    for (const issue of parseGhIssues(listed.stdout)) {
      pushIssue(issue, repo, 2.0);
    }
  }

  const assigned = await runCommand(
    "gh",
    [
      "search",
      "issues",
      "--assignee",
      "@me",
      "--state",
      "open",
      "--limit",
      "25",
      "--json",
      "title,url,repository,updatedAt",
    ],
    { timeoutMs: GH_TIMEOUT_MS },
  );

  if (assigned.ok) {
    for (const issue of parseGhIssues(assigned.stdout)) {
      const repoName = issue.repository?.name;
      const matched =
        typeof repoName === "string" && repoName.length > 0
          ? repos.find((candidate) => NodePath.basename(candidate.repoPath) === repoName)
          : undefined;
      pushIssue(issue, matched, 2.0);
    }
  }

  return snippets;
}

export const collectRepoAndIssueSnippets = Effect.fn("RepoSource.collect")(function* (input: {
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
  readonly extraRoots: ReadonlyArray<string>;
  readonly lookbackDays: number;
  readonly includeTodos: boolean;
  readonly includeIssues: boolean;
  readonly nowMs?: number;
}) {
  if (!input.includeTodos && !input.includeIssues) {
    return [] as ReadonlyArray<RawIdeaSnippet>;
  }

  const resolvedNowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  return yield* Effect.promise(async (): Promise<ReadonlyArray<RawIdeaSnippet>> => {
    const nowMs = resolvedNowMs;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const cutoffMs = nowMs - Math.max(1, input.lookbackDays) * MS_PER_DAY;
    const discovered = new Map<string, DiscoveredRepo>();

    for (const project of input.projects) {
      discoverReposFromRoot(project.workspaceRoot, project.id, true, discovered);
    }
    for (const root of input.extraRoots) {
      discoverReposFromRoot(root, undefined, false, discovered);
    }

    const activeRepos = Array.from(discovered.values()).filter((repo) => {
      if (repo.isRegisteredProject) {
        return true;
      }
      const mtimeMs = repoActivityMtimeMs(repo.repoPath);
      return mtimeMs !== null && mtimeMs >= cutoffMs;
    });

    const snippets: Array<RawIdeaSnippet> = [];

    if (input.includeTodos) {
      for (const repo of activeRepos) {
        const repoSnippets = await collectRepoTodosAndNotes(repo, nowIso);
        snippets.push(...repoSnippets);
      }
    }

    if (input.includeIssues) {
      const issueSnippets = await collectGitHubIssues(activeRepos, nowIso);
      snippets.push(...issueSnippets);
    }

    return snippets;
  });
});
