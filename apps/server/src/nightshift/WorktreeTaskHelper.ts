import * as DateTime from "effect/DateTime";
// @effect-diagnostics nodeBuiltinImport:off -- standalone git and filesystem helpers run outside an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const DEFAULT_GITIGNORE = ["node_modules/", "target/", "dist/", ".env", ""].join("\n");
const NIGHTSHIFT_BRANCH_PREFIX = "nightshift/";

interface GitExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function execGit(args: ReadonlyArray<string>, cwd: string): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [...args],
      { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const err = error as NodeJS.ErrnoException & { readonly code?: number | string };
        if (typeof err.code === "number") {
          resolve({ stdout, stderr, exitCode: err.code });
          return;
        }
        reject(error);
      },
    );
  });
}

async function execGitOrThrow(args: ReadonlyArray<string>, cwd: string): Promise<string> {
  const result = await execGit(args, cwd);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
  return result.stdout;
}

async function ensureLocalGitIdentity(repoPath: string): Promise<void> {
  const nameResult = await execGit(["config", "user.name"], repoPath);
  if (nameResult.exitCode !== 0 || nameResult.stdout.trim().length === 0) {
    await execGitOrThrow(["config", "--local", "user.name", "Nightshift"], repoPath);
  }
  const emailResult = await execGit(["config", "user.email"], repoPath);
  if (emailResult.exitCode !== 0 || emailResult.stdout.trim().length === 0) {
    await execGitOrThrow(["config", "--local", "user.email", "nightshift@local"], repoPath);
  }
}

export function expandTilde(p: string): string {
  if (p === "~") return NodeOS.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), p.slice(2));
  }
  return p;
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const relative = NodePath.relative(parentDir, candidatePath);
  return relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
}

function assertSafePathSegment(segment: string, label: string): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\")
  ) {
    throw new Error(`Invalid ${label} path segment: ${segment}`);
  }
}

export async function initGreenfieldTaskDir(input: {
  readonly greenfieldRoot: string;
  readonly dateStr: string;
  readonly slug: string;
  readonly taskMarkdown: string;
}): Promise<{ readonly dirPath: string; readonly branch: string }> {
  assertSafePathSegment(input.dateStr, "dateStr");
  assertSafePathSegment(input.slug, "slug");

  const resolvedRoot = NodePath.resolve(expandTilde(input.greenfieldRoot));
  const dirPath = NodePath.resolve(resolvedRoot, input.dateStr, input.slug);
  if (!isStrictlyInside(resolvedRoot, dirPath)) {
    throw new Error(`Task directory escapes greenfieldRoot: ${dirPath}`);
  }

  const branch = `${NIGHTSHIFT_BRANCH_PREFIX}${input.dateStr}-${input.slug}`;

  await NodeFSP.mkdir(dirPath, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(dirPath, ".gitignore"), DEFAULT_GITIGNORE, "utf8");
  await NodeFSP.writeFile(NodePath.join(dirPath, "TASK.md"), input.taskMarkdown, "utf8");

  await execGitOrThrow(["init", "-b", branch], dirPath);
  await ensureLocalGitIdentity(dirPath);
  await execGitOrThrow(["add", "-A"], dirPath);
  await execGitOrThrow(
    ["-c", "commit.gpgsign=false", "commit", "-m", "nightshift: initialize task"],
    dirPath,
  );

  return { dirPath, branch };
}

function parseShortstat(output: string): {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
} {
  const filesMatch = /(\d+)\s+files?\s+changed/u.exec(output);
  const insertionsMatch = /(\d+)\s+insertions?\(\+\)/u.exec(output);
  const deletionsMatch = /(\d+)\s+deletions?\(-\)/u.exec(output);

  return {
    filesChanged: filesMatch?.[1] ? Number.parseInt(filesMatch[1], 10) : 0,
    insertions: insertionsMatch?.[1] ? Number.parseInt(insertionsMatch[1], 10) : 0,
    deletions: deletionsMatch?.[1] ? Number.parseInt(deletionsMatch[1], 10) : 0,
  };
}

async function resolveDiffBaseCommit(repoPath: string): Promise<string | null> {
  const currentBranchRes = await execGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath);
  const currentBranch = currentBranchRes.exitCode === 0 ? currentBranchRes.stdout.trim() : "";

  const candidateRefs: Array<string> = [];
  const originHead = await execGit(
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    repoPath,
  );
  if (originHead.exitCode === 0) {
    const trimmed = originHead.stdout.trim();
    if (trimmed.startsWith("refs/remotes/")) {
      candidateRefs.push(trimmed.slice("refs/remotes/".length));
    }
  }
  candidateRefs.push("@{u}", "main", "master", "develop", "trunk");

  for (const ref of candidateRefs) {
    if (ref === currentBranch) continue;
    const verify = await execGit(["rev-parse", "--verify", "--quiet", ref], repoPath);
    if (verify.exitCode !== 0) continue;
    const mergeBase = await execGit(["merge-base", ref, "HEAD"], repoPath);
    if (mergeBase.exitCode === 0 && mergeBase.stdout.trim().length > 0) {
      return mergeBase.stdout.trim();
    }
  }

  const rootRes = await execGit(["rev-list", "--max-parents=0", "HEAD"], repoPath);
  if (rootRes.exitCode === 0) {
    const rootCommit = rootRes.stdout.trim().split(/\r?\n/u)[0]?.trim();
    if (rootCommit) return rootCommit;
  }

  return null;
}

async function appendCheckpointNote(repoPath: string, note: string): Promise<void> {
  const notesPath = NodePath.join(repoPath, "NOTES.md");
  const entry = `- [${DateTime.formatIso(DateTime.nowUnsafe())}] ${note.trim()}\n`;

  let existing = "";
  try {
    existing = await NodeFSP.readFile(notesPath, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
  }

  if (existing.length === 0) {
    await NodeFSP.writeFile(notesPath, `# Notes\n\n${entry}`, "utf8");
    return;
  }

  const separator = existing.endsWith("\n") ? "" : "\n";
  await NodeFSP.writeFile(notesPath, `${existing}${separator}${entry}`, "utf8");
}

export async function checkpointTaskRepo(input: {
  readonly repoPath: string;
  readonly message: string;
  readonly appendNote?: string | undefined;
}): Promise<{
  readonly committed: boolean;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}> {
  const resolvedRepo = NodePath.resolve(expandTilde(input.repoPath));

  if (input.appendNote !== undefined && input.appendNote.trim().length > 0) {
    await appendCheckpointNote(resolvedRepo, input.appendNote);
  }

  await execGitOrThrow(["add", "-A"], resolvedRepo);
  const stagedNames = await execGitOrThrow(["diff", "--cached", "--name-only"], resolvedRepo);

  let committed = false;
  if (stagedNames.trim().length > 0) {
    await ensureLocalGitIdentity(resolvedRepo);
    await execGitOrThrow(
      ["-c", "commit.gpgsign=false", "commit", "-m", input.message],
      resolvedRepo,
    );
    committed = true;
  }

  const baseCommit = await resolveDiffBaseCommit(resolvedRepo);
  if (!baseCommit) {
    return { committed, filesChanged: 0, insertions: 0, deletions: 0 };
  }

  const shortstatRes = await execGit(["diff", "--shortstat", baseCommit, "HEAD"], resolvedRepo);
  const stats =
    shortstatRes.exitCode === 0
      ? parseShortstat(shortstatRes.stdout)
      : { filesChanged: 0, insertions: 0, deletions: 0 };

  return {
    committed,
    filesChanged: stats.filesChanged,
    insertions: stats.insertions,
    deletions: stats.deletions,
  };
}

async function readOptionalFile(filePath: string): Promise<string | undefined> {
  try {
    return await NodeFSP.readFile(filePath, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readTaskArtifacts(repoPath: string): Promise<{
  readonly specMarkdown?: string;
  readonly doneMarkdown?: string;
  readonly notesMarkdown?: string;
}> {
  const resolvedRepo = NodePath.resolve(expandTilde(repoPath));
  const [specMarkdown, doneMarkdown, notesMarkdown] = await Promise.all([
    readOptionalFile(NodePath.join(resolvedRepo, "SPEC.md")),
    readOptionalFile(NodePath.join(resolvedRepo, "DONE.md")),
    readOptionalFile(NodePath.join(resolvedRepo, "NOTES.md")),
  ]);

  return {
    ...(specMarkdown !== undefined ? { specMarkdown } : {}),
    ...(doneMarkdown !== undefined ? { doneMarkdown } : {}),
    ...(notesMarkdown !== undefined ? { notesMarkdown } : {}),
  };
}

async function isRealPathStrictlyInside(parentDir: string, targetPath: string): Promise<boolean> {
  if (!isStrictlyInside(parentDir, targetPath)) return false;

  try {
    const realParent = await NodeFSP.realpath(parentDir);
    const realTarget = await NodeFSP.realpath(targetPath);
    return isStrictlyInside(realParent, realTarget);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return isStrictlyInside(parentDir, targetPath);
    }
    return false;
  }
}

export async function discardTaskWorkspace(input: {
  readonly worktreePath: string;
  readonly branch?: string | undefined;
  readonly projectWorkspaceRoot?: string | undefined;
  readonly greenfieldRoot: string;
}): Promise<{ readonly ok: boolean; readonly message: string }> {
  const resolvedTarget = NodePath.resolve(expandTilde(input.worktreePath));
  const resolvedGreenfieldRoot = NodePath.resolve(expandTilde(input.greenfieldRoot));
  const branch = input.branch?.trim();
  const hasNightshiftBranch =
    typeof branch === "string" &&
    branch.startsWith(NIGHTSHIFT_BRANCH_PREFIX) &&
    branch.length > NIGHTSHIFT_BRANCH_PREFIX.length;

  if (branch !== undefined && branch.length > 0 && !hasNightshiftBranch) {
    return {
      ok: false,
      message: `Refusing to discard workspace: branch "${branch}" does not start with "${NIGHTSHIFT_BRANCH_PREFIX}".`,
    };
  }

  if (input.projectWorkspaceRoot && input.projectWorkspaceRoot.trim().length > 0) {
    if (!hasNightshiftBranch || !branch) {
      return {
        ok: false,
        message: `Refusing to discard project worktree without a "${NIGHTSHIFT_BRANCH_PREFIX}" branch.`,
      };
    }

    const resolvedProjectRoot = NodePath.resolve(expandTilde(input.projectWorkspaceRoot));
    if (resolvedTarget === resolvedProjectRoot) {
      return {
        ok: false,
        message: "Refusing to discard the main project workspace root.",
      };
    }

    const removeRes = await execGit(
      ["worktree", "remove", "--force", "--", resolvedTarget],
      resolvedProjectRoot,
    );
    if (removeRes.exitCode !== 0) {
      await execGit(["worktree", "prune"], resolvedProjectRoot);
    }

    const branchExists = await execGit(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      resolvedProjectRoot,
    );
    if (branchExists.exitCode === 0) {
      const deleteBranchRes = await execGit(["branch", "-D", "--", branch], resolvedProjectRoot);
      if (deleteBranchRes.exitCode !== 0) {
        return {
          ok: false,
          message: `Removed worktree but failed to delete branch "${branch}": ${deleteBranchRes.stderr.trim()}`,
        };
      }
    }

    return {
      ok: true,
      message: `Removed worktree ${resolvedTarget} and deleted branch ${branch}.`,
    };
  }

  const insideGreenfield = await isRealPathStrictlyInside(resolvedGreenfieldRoot, resolvedTarget);
  if (!insideGreenfield) {
    return {
      ok: false,
      message: `Refusing to discard workspace outside greenfieldRoot (${resolvedGreenfieldRoot}) without a nightshift/ project worktree.`,
    };
  }

  await NodeFSP.rm(resolvedTarget, { recursive: true, force: true });
  return {
    ok: true,
    message: `Deleted greenfield task folder ${resolvedTarget}.`,
  };
}
