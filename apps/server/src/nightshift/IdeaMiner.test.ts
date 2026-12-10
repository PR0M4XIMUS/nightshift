// @effect-diagnostics nodeBuiltinImport:off -- tests create temporary SQLite databases, git repos, and fixture directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { IdeaMiner, layer as IdeaMinerLayer } from "./IdeaMiner.ts";
import {
  fingerprintIdea,
  markerWeight,
  rankIdeaSnippets,
  tokenJaccard,
  type RawIdeaSnippet,
} from "./IdeaRanker.ts";
import { collectMarkdownSnippets } from "./MarkdownSource.ts";
import { DEFAULT_NIGHTSHIFT_CONFIG } from "./NightshiftConfig.ts";
import { collectOpenCodeSnippets } from "./OpenCodeSource.ts";
import { collectRepoAndIssueSnippets } from "./RepoSource.ts";
import { redactSecrets } from "./SecretRedactor.ts";
import { collectT3ThreadSnippets } from "./T3ThreadSource.ts";

const MS_PER_DAY = 86_400_000;
const FIXED_NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function setMtimeMs(filePath: string, ms: number): void {
  const sec = Math.floor(ms / 1000);
  NodeFS.utimesSync(filePath, sec, sec);
}

describe("SecretRedactor", () => {
  it("redacts keys, emails, bearer tokens, PEM blocks, and key-value passwords", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhgw",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const samples = [
      { label: "PEM", value: pem, leak: "MIIEowIBAAKCAQEA" },
      { label: "OpenAI key", value: "sk-proj_1234567890abcdef1234", leak: "sk-proj_1234" },
      { label: "GitHub PAT", value: "ghp_1234567890abcdefghij123456", leak: "ghp_1234" },
      { label: "GitHub OAuth", value: "gho_abcdefghijklmnopqrstuvwxyz12", leak: "gho_abcd" },
      { label: "Google API key", value: "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqe", leak: "AIzaSyDa" },
      { label: "Slack token", value: "xoxb-1234567890-abcdef", leak: "xoxb-1234" },
      { label: "AWS key", value: "AKIAIOSFODNN7EXAMPLE", leak: "AKIAIOSF" },
      { label: "Bearer", value: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", leak: "eyJhbGci" },
      { label: "password=", value: "password=super-secret-pass", leak: "super-secret-pass" },
      { label: "secret=", value: 'secret="top secret phrase"', leak: "top secret phrase" },
      { label: "api_key=", value: "api_key=live_99887766", leak: "live_99887766" },
      { label: "token=", value: "token=tok_abcdef12345", leak: "tok_abcdef12345" },
      { label: "email", value: "alice.dev@example.com", leak: "alice.dev@example.com" },
    ];

    for (const sample of samples) {
      const redacted = redactSecrets(`prefix ${sample.value} suffix`);
      expect(redacted, sample.label).not.toContain(sample.leak);
      expect(redacted, sample.label).toContain("[redacted]");
    }

    const benign = "Build a local SQLite reader at /home/user/projects/app/index.ts";
    expect(redactSecrets(benign)).toBe(benign);
  });
});

const isoFromMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("IdeaRanker", () => {
  const snippet = (
    overrides: Partial<RawIdeaSnippet> & { readonly text: string },
  ): RawIdeaSnippet => ({
    source: "markdown",
    location: "/notes/ideas.md:1",
    whenIso: isoFromMs(FIXED_NOW_MS - MS_PER_DAY),
    weight: 2.0,
    ...overrides,
  });

  it("computes marker weights, deterministic fingerprints, and token Jaccard", () => {
    expect(markerWeight("Idea: build a menu bar monitor")).toBeGreaterThanOrEqual(2.0);
    expect(markerWeight("we should build a grok adapter later")).toBe(4.0);
    expect(markerWeight("compile the release binary")).toBe(0);

    const fp1 = fingerprintIdea("Build a Dark Mode Toggle!");
    const fp2 = fingerprintIdea("toggle dark mode build");
    expect(fp1).toHaveLength(16);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp1).toBe(fp2);

    expect(
      tokenJaccard("build grok adapter overnight runner", "grok adapter overnight runner"),
    ).toBeGreaterThanOrEqual(0.6);
    expect(tokenJaccard("build grok adapter", "refactor postgres pool")).toBe(0);
  });

  it("ranks recent ideas higher, merges cross-source overlaps, redacts secrets, and infers kindHint", () => {
    const ranked = rankIdeaSnippets({
      nowMs: FIXED_NOW_MS,
      limit: 10,
      dismissedFingerprints: new Set(),
      historyTitlesAndBriefs: [],
      snippets: [
        snippet({
          source: "opencode",
          location: "opencode:ses_1",
          text: "Build a webhook replay queue for Stripe events with token=secret_abc123",
          endedWith: "Contact ops@example.com once deployed",
          whenIso: isoFromMs(FIXED_NOW_MS - 2 * MS_PER_DAY),
          weight: 2.0,
        }),
        snippet({
          source: "markdown",
          location: "/notes/backlog.md:12",
          text: "Idea: webhook replay queue for Stripe events",
          whenIso: isoFromMs(FIXED_NOW_MS - 1 * MS_PER_DAY),
          weight: 2.0,
        }),
        snippet({
          source: "markdown",
          location: "/notes/old.md:4",
          text: "Build a pottery inventory catalog someday",
          whenIso: isoFromMs(FIXED_NOW_MS - 90 * MS_PER_DAY),
          weight: 2.0,
        }),
        snippet({
          source: "opencode",
          location: "opencode:ses_2",
          text: "Research comparing SQLite WAL checkpoints across Linux filesystems",
          whenIso: isoFromMs(FIXED_NOW_MS - 1 * MS_PER_DAY),
          weight: 2.0,
        }),
        snippet({
          source: "repo-todo",
          location: "/repo/app/src/sync.ts:44",
          text: "TODO: handle reconnect backoff in websocket client",
          repoPath: "/repo/app",
          whenIso: isoFromMs(FIXED_NOW_MS - 3 * MS_PER_DAY),
          weight: 1.5,
        }),
      ],
    });

    expect(ranked).toHaveLength(4);

    const top = ranked[0]!;
    expect(top.title.toLowerCase()).toContain("webhook replay queue");
    expect(top.mentions).toBe(2);
    expect(top.sources).toEqual(["opencode", "markdown"]);
    expect(top.locations).toEqual(["opencode:ses_1", "/notes/backlog.md:12"]);
    expect(top.summary).not.toContain("secret_abc123");
    expect(top.endedWith).toContain("[redacted]");
    expect(top.endedWith).not.toContain("ops@example.com");

    const research = ranked.find((item) => item.title.toLowerCase().includes("sqlite wal"));
    expect(research?.kindHint).toBe("research");

    const todo = ranked.find((item) => item.title.toLowerCase().includes("reconnect backoff"));
    expect(todo?.kindHint).toBe("fix");

    const old = ranked[ranked.length - 1]!;
    expect(old.title.toLowerCase()).toContain("pottery");
    expect(old.kindHint).toBe("build");
  });

  it("filters dismissed fingerprints and near-duplicate history items", () => {
    const dismissedText = "Build a retro terminal clock widget";
    const dismissedFp = fingerprintIdea(dismissedText);

    const ranked = rankIdeaSnippets({
      nowMs: FIXED_NOW_MS,
      limit: 10,
      dismissedFingerprints: new Set([dismissedFp]),
      historyTitlesAndBriefs: ["Add dark mode theme switcher for settings page"],
      snippets: [
        snippet({ text: dismissedText }),
        snippet({ text: "Idea: dark mode theme switcher for settings page" }),
        snippet({ text: "Investigate memory usage in background indexer" }),
      ],
    });

    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.title).toContain("memory usage");
    expect(ranked[0]?.kindHint).toBe("research");
  });
});

describe("OpenCodeSource", () => {
  it.effect(
    "opens strictly read-only, extracts prompt + endedWith, and skips archived/automated sessions",
    () =>
      Effect.gen(function* () {
        const tmp = makeTempDir("nightshift-opencode-");
        try {
          const repoDir = NodePath.join(tmp, "sample-repo");
          const nestedDir = NodePath.join(repoDir, "packages", "core");
          NodeFS.mkdirSync(NodePath.join(repoDir, ".git"), { recursive: true });
          NodeFS.mkdirSync(nestedDir, { recursive: true });

          const dbPath = NodePath.join(tmp, "opencode.db");
          const recentMs = FIXED_NOW_MS - 2 * MS_PER_DAY;
          const recentSec = Math.floor((FIXED_NOW_MS - 3 * MS_PER_DAY) / 1000);
          const staleMs = FIXED_NOW_MS - 40 * MS_PER_DAY;

          const db = new NodeSqlite.DatabaseSync(dbPath);
          db.exec(`
          CREATE TABLE session (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            parent_id TEXT,
            slug TEXT NOT NULL,
            directory TEXT NOT NULL,
            title TEXT NOT NULL,
            version TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            time_archived INTEGER
          );
          CREATE TABLE message (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            data TEXT NOT NULL
          );
          CREATE TABLE part (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            data TEXT NOT NULL
          );
        `);

          const insertSession = db.prepare(
            `INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived)
           VALUES (?, 'proj_1', NULL, 'slug', ?, ?, '1.0', ?, ?, ?)`,
          );
          const insertMessage = db.prepare(
            `INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`,
          );
          const insertPart = db.prepare(
            `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`,
          );

          // Active recent session (epoch ms) with user prompt, assistant reply, and follow-up idea.
          insertSession.run(
            "ses_active",
            nestedDir,
            "Build billing retry worker",
            recentMs,
            recentMs,
            null,
          );
          insertMessage.run(
            "msg_1",
            "ses_active",
            recentMs,
            recentMs,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_1",
            "msg_1",
            "ses_active",
            recentMs,
            recentMs,
            JSON.stringify({
              type: "text",
              text: "Idea: build an idempotent billing retry worker for failed invoices",
            }),
          );
          insertMessage.run(
            "msg_2",
            "ses_active",
            recentMs + 1000,
            recentMs + 1000,
            JSON.stringify({ role: "assistant" }),
          );
          insertPart.run(
            "prt_2a",
            "msg_2",
            "ses_active",
            recentMs + 1000,
            recentMs + 1000,
            JSON.stringify({ type: "reasoning", text: "internal thinking should be ignored" }),
          );
          insertPart.run(
            "prt_2b",
            "msg_2",
            "ses_active",
            recentMs + 1001,
            recentMs + 1001,
            JSON.stringify({
              type: "text",
              text: "Drafted the worker schema; next step is adding dead-letter alerts.",
            }),
          );
          insertMessage.run(
            "msg_3",
            "ses_active",
            recentMs + 2000,
            recentMs + 2000,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_3",
            "msg_3",
            "ses_active",
            recentMs + 2000,
            recentMs + 2000,
            JSON.stringify({
              type: "text",
              text: "Follow up later: add a CLI inspector for queued billing jobs",
            }),
          );

          // Session stored with epoch seconds (defensive handling).
          insertSession.run(
            "ses_seconds",
            repoDir,
            "Seconds timestamp session",
            recentSec,
            recentSec,
            null,
          );
          insertMessage.run(
            "msg_sec1",
            "ses_seconds",
            recentSec,
            recentSec,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_sec1",
            "msg_sec1",
            "ses_seconds",
            recentSec,
            recentSec,
            JSON.stringify({
              type: "text",
              text: "Research lightweight metrics exporters for local daemons",
            }),
          );

          // Archived session (must be skipped).
          insertSession.run(
            "ses_archived",
            repoDir,
            "Old archived task",
            recentMs,
            recentMs,
            recentMs,
          );
          insertMessage.run(
            "msg_a1",
            "ses_archived",
            recentMs,
            recentMs,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_a1",
            "msg_a1",
            "ses_archived",
            recentMs,
            recentMs,
            JSON.stringify({
              type: "text",
              text: "Idea: archived feature that should not appear",
            }),
          );

          // Stale session beyond lookback window (must be skipped).
          insertSession.run("ses_stale", repoDir, "Ancient task", staleMs, staleMs, null);
          insertMessage.run(
            "msg_s1",
            "ses_stale",
            staleMs,
            staleMs,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_s1",
            "msg_s1",
            "ses_stale",
            staleMs,
            staleMs,
            JSON.stringify({ type: "text", text: "Idea: stale feature beyond lookback days" }),
          );

          // Automated Nightshift session (must be skipped).
          insertSession.run(
            "ses_auto",
            repoDir,
            "[Nightshift] Overnight run",
            recentMs,
            recentMs,
            null,
          );
          insertMessage.run(
            "msg_n1",
            "ses_auto",
            recentMs,
            recentMs,
            JSON.stringify({ role: "user" }),
          );
          insertPart.run(
            "prt_n1",
            "msg_n1",
            "ses_auto",
            recentMs,
            recentMs,
            JSON.stringify({ type: "text", text: "Rules for this unattended run: build task" }),
          );

          db.close();

          // Mark DB file read-only to prove OpenCodeSource opens it strictly read-only.
          NodeFS.chmodSync(dbPath, 0o444);

          const snippets = yield* collectOpenCodeSnippets({
            dbPath,
            lookbackDays: 14,
            nowMs: FIXED_NOW_MS,
          });

          expect(snippets).toHaveLength(3);
          const first = snippets[0]!;
          expect(first.source).toBe("opencode");
          expect(first.location).toBe("opencode:ses_active");
          expect(first.text).toContain("idempotent billing retry worker");
          expect(first.endedWith).toContain("dead-letter alerts");
          expect(first.endedWith).not.toContain("internal thinking");
          expect(first.repoPath).toBe(repoDir);

          const followUp = snippets[1]!;
          expect(followUp.text).toContain("CLI inspector");
          expect(followUp.endedWith).toBeUndefined();

          const secondsSession = snippets[2]!;
          expect(secondsSession.location).toBe("opencode:ses_seconds");
          expect(secondsSession.whenIso).toBe(isoFromMs(recentSec * 1000));

          const missing = yield* collectOpenCodeSnippets({
            dbPath: NodePath.join(tmp, "does-not-exist.db"),
            lookbackDays: 14,
            nowMs: FIXED_NOW_MS,
          });
          expect(missing).toEqual([]);
        } finally {
          NodeFS.chmodSync(NodePath.join(tmp, "opencode.db"), 0o644);
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }),
  );
});

describe("MarkdownSource", () => {
  it.effect(
    "extracts unchecked items, Idea: lines, and heading lists while skipping code fences, stale files, and ignored dirs",
    () =>
      Effect.gen(function* () {
        const tmp = makeTempDir("nightshift-md-");
        try {
          const nestedDir = NodePath.join(tmp, "vault", "projects");
          const ignoredGit = NodePath.join(tmp, ".git");
          const ignoredModules = NodePath.join(tmp, "node_modules");
          NodeFS.mkdirSync(nestedDir, { recursive: true });
          NodeFS.mkdirSync(ignoredGit, { recursive: true });
          NodeFS.mkdirSync(ignoredModules, { recursive: true });

          const notesPath = NodePath.join(nestedDir, "notes.md");
          NodeFS.writeFileSync(
            notesPath,
            [
              "# Nightshift Plans",
              "- [ ] Build a keyboard shortcut cheatsheet modal",
              "- [x] Completed task that must be skipped",
              "Idea: visualize daily token burn per provider",
              "```md",
              "- [ ] Task inside fenced code block must be ignored",
              "Idea: code block example should be ignored",
              "```",
              "## Next steps",
              "- Benchmark sqlite WAL readers under concurrency",
              "",
            ].join("\n"),
            "utf8",
          );
          setMtimeMs(notesPath, FIXED_NOW_MS - 2 * MS_PER_DAY);

          const stalePath = NodePath.join(nestedDir, "ancient.md");
          NodeFS.writeFileSync(stalePath, "Idea: very old stale markdown note\n", "utf8");
          setMtimeMs(stalePath, FIXED_NOW_MS - 120 * MS_PER_DAY);

          const gitNote = NodePath.join(ignoredGit, "ignored.md");
          NodeFS.writeFileSync(gitNote, "Idea: hidden git note\n", "utf8");
          setMtimeMs(gitNote, FIXED_NOW_MS - MS_PER_DAY);

          const pkgNote = NodePath.join(ignoredModules, "pkg.md");
          NodeFS.writeFileSync(pkgNote, "Idea: dependency readme note\n", "utf8");
          setMtimeMs(pkgNote, FIXED_NOW_MS - MS_PER_DAY);

          const snippets = yield* collectMarkdownSnippets({
            dirs: [tmp],
            lookbackDays: 14,
            nowMs: FIXED_NOW_MS,
          });

          expect(snippets).toHaveLength(3);
          expect(snippets.map((s) => s.text)).toEqual([
            '(under "Nightshift Plans") Build a keyboard shortcut cheatsheet modal',
            '(under "Nightshift Plans") Idea: visualize daily token burn per provider',
            '(under "Next steps") Benchmark sqlite WAL readers under concurrency',
          ]);
          expect(snippets[0]?.location.endsWith("notes.md:2")).toBe(true);
          expect(snippets[0]?.source).toBe("markdown");
        } finally {
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }),
  );
});

describe("RepoSource", () => {
  it.effect(
    "collects TODO comments via git grep and repo markdown notes without duplicating lines",
    () =>
      Effect.gen(function* () {
        const tmp = makeTempDir("nightshift-repo-");
        try {
          NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: tmp });
          NodeFS.writeFileSync(
            NodePath.join(tmp, "TODO.md"),
            "- [ ] Add streaming progress bar for batch imports\nTODO: expose health check metrics endpoint\n",
            "utf8",
          );
          NodeFS.mkdirSync(NodePath.join(tmp, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(tmp, "src", "worker.ts"),
            "// TODO: retry transient SQLite busy errors with exponential backoff\nexport const ok = true;\n",
            "utf8",
          );
          NodeChildProcess.execFileSync("git", ["add", "TODO.md", "src/worker.ts"], { cwd: tmp });

          const snippets = yield* collectRepoAndIssueSnippets({
            projects: [{ id: "proj-repo" as ProjectId, workspaceRoot: tmp }],
            extraRoots: [],
            lookbackDays: 14,
            includeTodos: true,
            includeIssues: false,
            nowMs: FIXED_NOW_MS,
          });

          const sources = snippets.map((s) => s.source);
          expect(sources).toContain("repo-notes");
          expect(sources).toContain("repo-todo");
          expect(snippets.some((s) => s.text.includes("streaming progress bar"))).toBe(true);
          expect(snippets.some((s) => s.text.includes("exponential backoff"))).toBe(true);
          const todoMdLocations = snippets.filter((s) => s.location.endsWith("TODO.md:2"));
          expect(todoMdLocations).toHaveLength(1);
        } finally {
          NodeFS.rmSync(tmp, { recursive: true, force: true });
        }
      }),
  );
});

describe("T3ThreadSource and IdeaMiner service", () => {
  it.effect(
    "mines T3 threads and markdown notes in parallel and excludes Nightshift threads",
    () => {
      const tmp = makeTempDir("nightshift-miner-");
      const dbLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const testLayer = Layer.merge(dbLayer, IdeaMinerLayer.pipe(Layer.provide(dbLayer)));

      return Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW_MS);
        const sql = yield* SqlClient.SqlClient;
        const recentIso = isoFromMs(FIXED_NOW_MS - MS_PER_DAY);

        yield* sql`
        CREATE TABLE projection_projects (
          project_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          deleted_at TEXT
        )
      `;
        yield* sql`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          archived_at TEXT,
          deleted_at TEXT,
          payload_json TEXT NOT NULL
        )
      `;
        yield* sql`
        CREATE TABLE orchestration_v2_projection_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          role TEXT NOT NULL,
          streaming INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        )
      `;

        yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, deleted_at)
        VALUES ('proj-1', 'Nightshift', '/workspace/nightshift', NULL)
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES
          ('thr-1', 'proj-1', 'Add latency histograms', ${recentIso}, ${recentIso}, NULL, NULL, '{}'),
          ('thr-auto', 'proj-1', '[Nightshift] Automated run', ${recentIso}, ${recentIso}, NULL, NULL, '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          ('m-1', 'thr-1', 'user', 0, ${recentIso}, ${recentIso}, ${JSON.stringify({ text: "Idea: add p95 latency histograms to the server metrics endpoint" })}),
          ('m-2', 'thr-1', 'assistant', 0, ${recentIso}, ${recentIso}, ${JSON.stringify({ text: "Mapped out the histogram buckets; implementation pending." })}),
          ('m-3', 'thr-auto', 'user', 0, ${recentIso}, ${recentIso}, ${JSON.stringify({ text: "Automated overnight prompt should be skipped" })})
      `;

        const ideaFile = NodePath.join(tmp, "ideas.md");
        NodeFS.writeFileSync(
          ideaFile,
          "Idea: add p95 latency histograms to the server metrics endpoint\n",
          "utf8",
        );
        setMtimeMs(ideaFile, FIXED_NOW_MS - MS_PER_DAY);

        const t3Snippets = yield* collectT3ThreadSnippets({
          lookbackDays: 14,
          nowMs: FIXED_NOW_MS,
        });
        expect(t3Snippets).toHaveLength(1);
        expect(t3Snippets[0]?.projectId).toBe("proj-1");
        expect(t3Snippets[0]?.repoPath).toBe("/workspace/nightshift");
        expect(t3Snippets[0]?.endedWith).toContain("histogram buckets");

        const miner = yield* IdeaMiner;
        const result = yield* miner.mine({
          config: {
            ...DEFAULT_NIGHTSHIFT_CONFIG,
            sources: {
              t3Threads: true,
              opencodeDb: false,
              repoTodos: false,
              issues: false,
              markdownNotes: true,
              markdownDirs: [tmp],
              lookbackDays: 14,
            },
          },
          projects: [{ id: "proj-1" as ProjectId, workspaceRoot: "/workspace/nightshift" }],
          dismissedFingerprints: new Set(),
          historyTexts: [],
        });

        expect(result.sourceCounts["t3-thread"]).toBe(1);
        expect(result.sourceCounts["markdown"]).toBe(1);
        expect(result.ideas).toHaveLength(1);
        expect(result.ideas[0]?.mentions).toBe(2);
        expect(result.ideas[0]?.sources).toEqual(["t3-thread", "markdown"]);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmp, { recursive: true, force: true });
          }),
        ),
        Effect.provide(testLayer),
      );
    },
  );
});
