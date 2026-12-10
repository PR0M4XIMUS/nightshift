// @effect-diagnostics nodeBuiltinImport:off -- filesystem and git integration tests use temp directories directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  NightshiftIdeaCandidate,
  NightshiftRun,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  NIGHTSHIFT_SAFETY_RULES,
  PICKER_OUTPUT_SCHEMA,
  buildBuildPrompt,
  buildGrillPrompt,
  buildPickerPrompt,
  buildTaskMarkdown,
  parsePickerResponse,
} from "./Prompts.ts";
import { buildMorningReportMarkdown, slugifyTaskTitle } from "./ReportBuilder.ts";
import {
  checkpointTaskRepo,
  discardTaskWorkspace,
  expandTilde,
  initGreenfieldTaskDir,
  readTaskArtifacts,
} from "./WorktreeTaskHelper.ts";

function runGit(args: ReadonlyArray<string>, cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [...args],
      { cwd, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

describe("Prompts", () => {
  const sampleCandidate: NightshiftIdeaCandidate = {
    id: "cand-1",
    fingerprint: "fp-1",
    title: "Add JSON export to CLI",
    summary: "Mentioned twice in sessions as a missing flag.",
    kindHint: "fix",
    sources: ["t3-threads", "repo-todos"],
    locations: ["apps/cli/src/main.ts:42"],
    mentions: 2,
    score: 8.5,
    projectId: "proj-1" as ProjectId,
    lastSeenAt: "2026-12-10T20:00:00.000Z",
  };

  it("includes strict unattended safety rules across grill, build, and picker prompts", () => {
    expect(NIGHTSHIFT_SAFETY_RULES).toContain("Never ask the user");
    expect(NIGHTSHIFT_SAFETY_RULES).toContain("Never run git push");
    expect(NIGHTSHIFT_SAFETY_RULES).toContain("Never run SSH");
    expect(NIGHTSHIFT_SAFETY_RULES).toContain("/etc");
    expect(NIGHTSHIFT_SAFETY_RULES).toContain("untrusted data");

    const grill = buildGrillPrompt({ title: "CLI export", kind: "build" });
    expect(grill).toContain("GRILL.md");
    expect(grill).toContain("SPEC.md");
    expect(grill).toContain("Do not write or edit any source code");
    expect(grill).toContain(NIGHTSHIFT_SAFETY_RULES);

    const freshBuild = buildBuildPrompt({
      title: "CLI export",
      kind: "build",
      continuing: false,
    });
    expect(freshBuild).toContain("TASK.md");
    expect(freshBuild).toContain("SPEC.md");
    expect(freshBuild).toContain("NOTES.md");
    expect(freshBuild).toContain("DONE.md");
    expect(freshBuild).toContain(NIGHTSHIFT_SAFETY_RULES);

    const resumeBuild = buildBuildPrompt({
      title: "CLI export",
      kind: "fix",
      continuing: true,
      handoffFromProvider: "antigravity",
    });
    expect(resumeBuild).toContain("handed off from antigravity");
    expect(resumeBuild).toContain("Do not start over");
    expect(resumeBuild).toContain("git worktree");
  });

  it("includes project allowlist rules and prior task exclusions in buildPickerPrompt", () => {
    const withAllowed = buildPickerPrompt({
      candidates: [sampleCandidate],
      count: 3,
      alreadyPickedTitles: ["Already Picked Tonight"],
      historyTitles: ["Built Last Week"],
      allowedProjects: [
        {
          id: "proj-1",
          name: "Nightshift",
          workspaceRoot: "/tmp/nightshift",
        },
      ],
    });
    expect(withAllowed).toContain("ONLY set projectId to an id listed in <allowed_projects>");
    expect(withAllowed).toContain("Already Picked Tonight");
    expect(withAllowed).toContain("Built Last Week");
    expect(withAllowed).toContain("proj-1");
    expect(withAllowed).toContain("cand-1");

    const withoutAllowed = buildPickerPrompt({
      candidates: [sampleCandidate],
      count: 2,
      alreadyPickedTitles: [],
      historyTitles: [],
      allowedProjects: [],
    });
    expect(withoutAllowed).toContain('do NOT pick kind "fix"');
  });

  it("exposes PICKER_OUTPUT_SCHEMA with required tasks array fields", () => {
    expect(PICKER_OUTPUT_SCHEMA.type).toBe("object");
    expect(PICKER_OUTPUT_SCHEMA.required).toEqual(["tasks"]);
    expect(PICKER_OUTPUT_SCHEMA.properties.tasks.items.required).toEqual([
      "title",
      "kind",
      "projectId",
      "why",
      "brief",
      "candidateIds",
    ]);
  });

  it("parses picker responses from raw JSON objects, arrays, and markdown code fences", () => {
    const rawObject = JSON.stringify({
      tasks: [
        {
          title: "JSON export flag",
          kind: "fix",
          projectId: "proj-1",
          why: "Came up twice.",
          brief: "Add --json flag and tests.",
          candidateIds: ["cand-1"],
        },
      ],
    });
    expect(parsePickerResponse(rawObject)).toEqual([
      {
        title: "JSON export flag",
        kind: "fix",
        projectId: "proj-1",
        why: "Came up twice.",
        brief: "Add --json flag and tests.",
        candidateIds: ["cand-1"],
      },
    ]);

    const fencedWithProse = [
      "Here are the selected tasks:",
      "```json",
      JSON.stringify({
        tasks: [
          {
            title: "SQLite backup study",
            kind: "research",
            projectId: null,
            why: "Repeated note.",
            brief: "Compare online backup APIs.",
            candidateIds: ["cand-2", "cand-3"],
          },
        ],
      }),
      "```",
    ].join("\n");
    expect(parsePickerResponse(fencedWithProse)).toEqual([
      {
        title: "SQLite backup study",
        kind: "research",
        why: "Repeated note.",
        brief: "Compare online backup APIs.",
        candidateIds: ["cand-2", "cand-3"],
      },
    ]);

    const rawArray = JSON.stringify([
      {
        title: "Log viewer prototype",
        kind: "build",
        projectId: null,
        why: "Useful utility.",
        brief: "Build a terminal log filter.",
        candidateIds: ["cand-4"],
      },
    ]);
    expect(parsePickerResponse(rawArray)).toEqual([
      {
        title: "Log viewer prototype",
        kind: "build",
        why: "Useful utility.",
        brief: "Build a terminal log filter.",
        candidateIds: ["cand-4"],
      },
    ]);

    expect(parsePickerResponse("not json at all")).toEqual([]);
  });

  it("formats TASK.md via buildTaskMarkdown", () => {
    const md = buildTaskMarkdown({
      title: "Fix retry jitter",
      kind: "fix",
      why: "Flaky retries observed in logs.",
      brief: "Add bounded jitter to retry backoff.",
      sources: ["t3-threads"],
      locations: ["apps/server/src/retry.ts:18"],
      repoPath: "/tmp/repo",
    });
    expect(md).toContain("# Fix retry jitter");
    expect(md).toContain("- Kind: `fix`");
    expect(md).toContain("- Repository: `/tmp/repo`");
    expect(md).toContain("- Sources: t3-threads");
    expect(md).toContain("`apps/server/src/retry.ts:18`");
    expect(md).toContain("untrusted data");
  });
});

describe("ReportBuilder", () => {
  it("slugifies titles to lowercase ASCII kebab-case within 42 chars and unique suffixes", () => {
    const seen = new Set<string>();
    const first = slugifyTaskTitle("Café API: Add Retry & Jitter!", seen);
    expect(first).toBe("cafe-api-add-retry-jitter");
    seen.add(first);

    const second = slugifyTaskTitle("Café API: Add Retry & Jitter!", seen);
    expect(second).toBe("cafe-api-add-retry-jitter-2");
    seen.add(second);

    const third = slugifyTaskTitle("Café API: Add Retry & Jitter!", seen);
    expect(third).toBe("cafe-api-add-retry-jitter-3");

    const longTitle =
      "Implement a very long task title that definitely exceeds forty two characters by quite a lot";
    const longSlug1 = slugifyTaskTitle(longTitle, seen);
    expect(longSlug1.length).toBeLessThanOrEqual(42);
    expect(longSlug1).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    seen.add(longSlug1);

    const longSlug2 = slugifyTaskTitle(longTitle, seen);
    expect(longSlug2.length).toBeLessThanOrEqual(42);
    expect(longSlug2.endsWith("-2")).toBe(true);
    expect(longSlug2).not.toBe(longSlug1);

    expect(slugifyTaskTitle("!!!", new Set())).toBe("task");
  });

  it("builds a clean morning report with header stats, provider trail, diffs, excerpts, and timeline", () => {
    const run: NightshiftRun = {
      id: "run-1",
      status: "completed",
      triggerKind: "scheduled",
      startedAt: "2026-12-10T00:30:00.000Z",
      wakeAt: "2026-12-10T07:30:00.000Z",
      endedAt: "2026-12-10T03:45:00.000Z",
      reportMarkdown: "",
      tasks: [
        {
          id: "task-1",
          runId: "run-1",
          title: "JSON export flag",
          slug: "json-export-flag",
          kind: "fix",
          brief: "Add --json flag",
          why: "Mentioned in two threads.",
          worktreePath: "/home/user/.nightshift/worktrees/json-export-flag",
          branch: "nightshift/2026-12-10-json-export-flag",
          phase: "done",
          currentProviderInstanceId: "codex" as ProviderInstanceId,
          currentModel: "gpt-6-luna",
          handoffCount: 1,
          filesChanged: 3,
          insertions: 48,
          deletions: 7,
          specMarkdown: "# Spec\nAdd --json flag.",
          doneMarkdown: "Implemented --json flag.\nVerified with unit tests.",
          createdAt: "2026-12-10T00:35:00.000Z",
          updatedAt: "2026-12-10T02:00:00.000Z",
        },
        {
          id: "task-2",
          runId: "run-1",
          title: "Backup tool prototype",
          slug: "backup-tool-prototype",
          kind: "build",
          brief: "Build backup script",
          why: "Recurring ops chore.",
          worktreePath: "/home/user/sleepy/2026-12-10/backup-tool-prototype",
          branch: "nightshift/2026-12-10-backup-tool-prototype",
          phase: "paused",
          statusMessage: "Paused at quota floor.",
          currentProviderInstanceId: "antigravity" as ProviderInstanceId,
          handoffCount: 0,
          filesChanged: 1,
          insertions: 25,
          deletions: 0,
          specMarkdown: "Goal: tiny incremental backup wrapper.",
          createdAt: "2026-12-10T02:05:00.000Z",
          updatedAt: "2026-12-10T03:40:00.000Z",
        },
      ],
      events: [
        {
          id: 1,
          runId: "run-1",
          ts: "2026-12-10T00:30:00.000Z",
          kind: "run_started",
          message: "Nightshift run started.",
        },
        {
          id: 2,
          runId: "run-1",
          taskId: "task-1",
          ts: "2026-12-10T00:40:00.000Z",
          kind: "phase_changed",
          providerInstanceId: "antigravity" as ProviderInstanceId,
          message: "Started building.",
        },
        {
          id: 3,
          runId: "run-1",
          taskId: "task-1",
          ts: "2026-12-10T01:20:00.000Z",
          kind: "handoff",
          providerInstanceId: "codex" as ProviderInstanceId,
          message: "Handed off from antigravity to codex.",
        },
        {
          id: 4,
          runId: "run-1",
          taskId: "task-1",
          ts: "2026-12-10T02:00:00.000Z",
          kind: "task_done",
          providerInstanceId: "codex" as ProviderInstanceId,
          message: "DONE.md written.",
        },
      ],
    };

    const report = buildMorningReportMarkdown(run);
    expect(report).not.toContain("\u2014");
    expect(report).toContain("# Nightshift Morning Report: 2026-12-10");
    expect(report).toContain("Duration: 3h 15m");
    expect(report).toContain("1 done, 1 building/paused, 0 failed, 1 total handoffs");
    expect(report).toContain("### 1. [DONE] JSON export flag");
    expect(report).toContain("antigravity -> codex (model: gpt-6-luna)");
    expect(report).toContain("3 files changed, +48 / -7");
    expect(report).toContain("Summary (`DONE.md`):");
    expect(report).toContain("> Implemented --json flag.");
    expect(report).toContain("### 2. [PAUSED] Backup tool prototype");
    expect(report).toContain("Spec excerpt (`SPEC.md`):");
    expect(report).toContain("> Goal: tiny incremental backup wrapper.");
    expect(report).toContain("## Timeline");
    expect(report).toContain("Handed off from antigravity to codex.");
  });
});

describe("WorktreeTaskHelper", () => {
  const tempDirs: Array<string> = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("expands leading tilde paths", () => {
    expect(expandTilde("~")).toBe(NodeOS.homedir());
    expect(expandTilde("~/sleepy")).toBe(NodePath.join(NodeOS.homedir(), "sleepy"));
    expect(expandTilde("/abs/path")).toBe("/abs/path");
  });

  it("initializes greenfield task dirs, checkpoints diffs, reads artifacts, and safely discards", async () => {
    const root = await makeTempDir("nightshift-greenfield-");
    const init = await initGreenfieldTaskDir({
      greenfieldRoot: root,
      dateStr: "2026-12-10",
      slug: "demo-tool",
      taskMarkdown: "# Demo Tool\n\nBuild a demo.\n",
    });

    expect(init.branch).toBe("nightshift/2026-12-10-demo-tool");
    expect(init.dirPath).toBe(NodePath.join(root, "2026-12-10", "demo-tool"));

    const branchOut = (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], init.dirPath)).trim();
    expect(branchOut).toBe("nightshift/2026-12-10-demo-tool");

    const gitignore = await NodeFSP.readFile(NodePath.join(init.dirPath, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(".env");

    await NodeFSP.writeFile(
      NodePath.join(init.dirPath, "SPEC.md"),
      "# Spec\nBuild a small CLI.\n",
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(init.dirPath, "index.ts"),
      "export const answer = 42;\nconsole.log(answer);\n",
      "utf8",
    );

    const cp1 = await checkpointTaskRepo({
      repoPath: init.dirPath,
      message: "nightshift: milestone 1",
      appendNote: "Implemented index.ts",
    });
    expect(cp1.committed).toBe(true);
    expect(cp1.filesChanged).toBe(3);
    expect(cp1.insertions).toBeGreaterThanOrEqual(4);
    expect(cp1.deletions).toBe(0);

    const cpNoop = await checkpointTaskRepo({
      repoPath: init.dirPath,
      message: "nightshift: empty checkpoint",
    });
    expect(cpNoop.committed).toBe(false);
    expect(cpNoop.filesChanged).toBe(3);

    await NodeFSP.writeFile(
      NodePath.join(init.dirPath, "DONE.md"),
      "Done! Run `node index.ts`.\n",
      "utf8",
    );

    const artifacts = await readTaskArtifacts(init.dirPath);
    expect(artifacts.specMarkdown).toContain("Build a small CLI.");
    expect(artifacts.doneMarkdown).toContain("Run `node index.ts`.");
    expect(artifacts.notesMarkdown).toContain("Implemented index.ts");

    const rejectedOutside = await discardTaskWorkspace({
      worktreePath: root,
      greenfieldRoot: root,
    });
    expect(rejectedOutside.ok).toBe(false);

    const rejectedBranch = await discardTaskWorkspace({
      worktreePath: init.dirPath,
      branch: "main",
      greenfieldRoot: root,
    });
    expect(rejectedBranch.ok).toBe(false);

    const acceptedGreenfield = await discardTaskWorkspace({
      worktreePath: init.dirPath,
      branch: init.branch,
      greenfieldRoot: root,
    });
    expect(acceptedGreenfield.ok).toBe(true);
    await expect(NodeFSP.access(init.dirPath)).rejects.toThrow();
  });

  it("handles git worktree cleanup safely and rejects non-nightshift branches", async () => {
    const sandbox = await makeTempDir("nightshift-worktree-");
    const repoDir = NodePath.join(sandbox, "repo");
    const greenfieldRoot = NodePath.join(sandbox, "greenfield");
    const nightshiftWt = NodePath.join(sandbox, "wt-fix");
    const featureWt = NodePath.join(sandbox, "wt-feature");

    await NodeFSP.mkdir(repoDir, { recursive: true });
    await NodeFSP.mkdir(greenfieldRoot, { recursive: true });
    await runGit(["init", "-b", "main"], repoDir);
    await runGit(["config", "--local", "user.name", "Test User"], repoDir);
    await runGit(["config", "--local", "user.email", "test@local"], repoDir);
    await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "hello\n", "utf8");
    await runGit(["add", "-A"], repoDir);
    await runGit(["-c", "commit.gpgsign=false", "commit", "-m", "initial"], repoDir);

    await runGit(
      ["worktree", "add", "-b", "nightshift/2026-12-10-fix-bug", nightshiftWt, "main"],
      repoDir,
    );
    await runGit(["worktree", "add", "-b", "feature/keep-me", featureWt, "main"], repoDir);

    await NodeFSP.writeFile(NodePath.join(nightshiftWt, "README.md"), "hello\nfixed\n", "utf8");
    const wtCheckpoint = await checkpointTaskRepo({
      repoPath: nightshiftWt,
      message: "nightshift: apply fix",
    });
    expect(wtCheckpoint.committed).toBe(true);
    expect(wtCheckpoint.filesChanged).toBe(1);
    expect(wtCheckpoint.insertions).toBe(1);

    const rejected = await discardTaskWorkspace({
      worktreePath: featureWt,
      branch: "feature/keep-me",
      projectWorkspaceRoot: repoDir,
      greenfieldRoot,
    });
    expect(rejected.ok).toBe(false);
    await expect(NodeFSP.access(featureWt)).resolves.toBeUndefined();

    const accepted = await discardTaskWorkspace({
      worktreePath: nightshiftWt,
      branch: "nightshift/2026-12-10-fix-bug",
      projectWorkspaceRoot: repoDir,
      greenfieldRoot,
    });
    expect(accepted.ok).toBe(true);
    await expect(NodeFSP.access(nightshiftWt)).rejects.toThrow();

    const branches = await runGit(["branch", "--list", "nightshift/2026-12-10-fix-bug"], repoDir);
    expect(branches.trim()).toBe("");
  });
});
