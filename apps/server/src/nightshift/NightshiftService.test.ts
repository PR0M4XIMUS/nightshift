// @effect-diagnostics nodeBuiltinImport:off -- integration tests create temp git workspaces and verify files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type NightshiftConfig,
  type NightshiftRun,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layer as IdeaMinerLayer } from "./IdeaMiner.ts";
import {
  NightExecutionPort,
  NightRunnerRuntimeOptions,
  buildAutonomousRuntimeRequestResponse,
  layer as NightRunnerServiceLayer,
  type NightExecutionPortShape,
  type NightProjectSummary,
  type NightTurnSnapshot,
} from "./NightRunnerService.ts";
import { computeNextScheduledAt, evaluateScheduledTick } from "./NightScheduler.ts";
import { DEFAULT_NIGHTSHIFT_CONFIG } from "./NightshiftConfig.ts";
import {
  NightshiftRepository,
  layer as NightshiftRepositoryLayer,
} from "./NightshiftRepository.ts";
import {
  NightshiftService,
  NightshiftServiceOptions,
  layer as NightshiftServiceLayer,
} from "./NightshiftService.ts";

const BASE_NOW_ISO = "2026-12-10T23:00:00.000Z";
const BASE_NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe(BASE_NOW_ISO));

const isoAt = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const isSettledRun = (run: NightshiftRun): boolean =>
  run.status !== "running" && run.status !== "waiting_reset";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function gitLogCount(repoDir: string): number {
  const out = NodeChildProcess.execFileSync("git", ["rev-list", "--count", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  return Number.parseInt(out.trim(), 10);
}

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: "antigravity" | "codex";
  readonly checkedAt: string;
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: input.checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: input.checkedAt,
      windows: input.windows,
    },
  };
}

function makeTestConfig(
  greenfieldRoot: string,
  overrides: Partial<NightshiftConfig> = {},
): NightshiftConfig {
  return {
    ...DEFAULT_NIGHTSHIFT_CONFIG,
    greenfieldRoot,
    sources: {
      ...DEFAULT_NIGHTSHIFT_CONFIG.sources,
      t3Threads: false,
      opencodeDb: false,
      repoTodos: false,
      issues: false,
      markdownNotes: false,
    },
    ...overrides,
  };
}

function makeHarnessLayer(input: {
  readonly port: NightExecutionPortShape;
  readonly wakeAtMsOverride?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly quotaPollIntervalMs?: number | undefined;
}) {
  const portLayer = Layer.succeed(NightExecutionPort, input.port);
  const spawnerMockLayer = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({});
  const runnerOptionsLayer = Layer.succeed(NightRunnerRuntimeOptions, {
    pollIntervalMs: input.pollIntervalMs ?? 10,
    quotaPollIntervalMs: input.quotaPollIntervalMs ?? 10,
    enableSleepInhibitor: false,
    ...(input.wakeAtMsOverride !== undefined ? { wakeAtMsOverride: input.wakeAtMsOverride } : {}),
  });
  const serviceOptionsLayer = Layer.succeed(NightshiftServiceOptions, {
    enableScheduler: false,
    schedulerPollIntervalMs: 60_000,
  });

  const runnerLayer = NightRunnerServiceLayer.pipe(
    Layer.provide(Layer.mergeAll(portLayer, spawnerMockLayer, NodeCrypto.layer)),
  );

  return NightshiftServiceLayer.pipe(
    Layer.provideMerge(runnerLayer),
    Layer.provideMerge(NightshiftRepositoryLayer),
    Layer.provideMerge(IdeaMinerLayer),
    Layer.provide(
      Layer.mergeAll(portLayer, runnerOptionsLayer, serviceOptionsLayer, NodeCrypto.layer),
    ),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  );
}

const awaitRunMatching = Effect.fn("NightshiftServiceTest.awaitRunMatching")(function* (
  service: NightshiftService["Service"],
  runId: string,
  predicate: (run: NightshiftRun) => boolean,
) {
  const matched = yield* service.subscribe.pipe(
    Stream.map((state) =>
      state.activeRun?.id === runId
        ? state.activeRun
        : state.recentRuns.find((run) => run.id === runId),
    ),
    Stream.filter((run): run is NightshiftRun => run !== undefined && predicate(run)),
    Stream.runHead,
    Effect.orDie,
  );
  if (Option.isNone(matched)) {
    return yield* Effect.die(new Error(`Subscription ended before run ${runId} matched predicate`));
  }
  return matched.value;
});

describe("NightshiftService integration", () => {
  it.effect(
    "runs waterfall Grill -> Build -> Antigravity limit handoff -> Codex completion on same threadId, updates report/history, and supports continue/discard actions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE_NOW_MS);
        const greenfieldRoot = makeTempDir("nightshift-failover-");
        const wakeAtMs = BASE_NOW_MS + 6 * 60 * 60_000;
        const resetBeforeWakeIso = isoAt(BASE_NOW_MS + 2 * 60 * 60_000);
        const weeklyAfterWakeIso = isoAt(BASE_NOW_MS + 5 * 24 * 60 * 60_000);

        let antigravityUsedPercent = 70; // 30% remaining (> 2% burn floor)
        const codexUsedPercent = 20; // 80% remaining

        const projectsByPath = new Map<string, NightProjectSummary>();
        const launchCalls: Array<{
          readonly threadId: ThreadId;
          readonly modelSelection: ModelSelection;
          readonly runtimeMode: string;
          readonly prompt: string;
        }> = [];
        const continuationCalls: Array<{
          readonly threadId: ThreadId;
          readonly modelSelection: ModelSelection;
          readonly prompt: string;
        }> = [];
        const interruptCalls: Array<{ readonly threadId: ThreadId; readonly reason: string }> = [];

        const antigravityBuildPolled = yield* Deferred.make<void>();

        let threadCounter = 0;
        let runCounter = 0;
        let taskRepoDir = "";
        let antigravityBuildRunId: string | undefined;

        const turnStates = new Map<string, NightTurnSnapshot>();

        const buildProviders = Effect.map(
          Clock.currentTimeMillis,
          (nowMs): ReadonlyArray<ServerProvider> => {
            const checkedAt = isoAt(nowMs);
            return [
              makeProvider({
                instanceId: "antigravity",
                driver: "antigravity",
                checkedAt,
                windows: [
                  {
                    id: "gemini-session",
                    kind: "session",
                    label: "Gemini 5h",
                    usedPercent: antigravityUsedPercent,
                    resetsAt: resetBeforeWakeIso,
                  },
                  {
                    id: "gemini-weekly",
                    kind: "weekly",
                    label: "Gemini Weekly",
                    usedPercent: 10,
                    resetsAt: weeklyAfterWakeIso,
                  },
                ],
              }),
              makeProvider({
                instanceId: "codex",
                driver: "codex",
                checkedAt,
                windows: [
                  {
                    id: "codex-session",
                    kind: "session",
                    label: "Codex 5h",
                    usedPercent: codexUsedPercent,
                    resetsAt: resetBeforeWakeIso,
                  },
                  {
                    id: "codex-weekly",
                    kind: "weekly",
                    label: "Codex Weekly",
                    usedPercent: 15,
                    resetsAt: weeklyAfterWakeIso,
                  },
                ],
              }),
            ];
          },
        );

        const port: NightExecutionPortShape = {
          listProviders: buildProviders,
          refreshProvider: () => buildProviders,
          listProjects: Effect.sync(() => [...projectsByPath.values()]),
          ensureProjectForPath: (dirPath, title) =>
            Effect.sync(() => {
              const existing = projectsByPath.get(dirPath);
              if (existing) return existing;
              const created: NightProjectSummary = {
                id: ProjectId.make(`proj:${projectsByPath.size + 1}`),
                title,
                workspaceRoot: dirPath,
              };
              projectsByPath.set(dirPath, created);
              taskRepoDir = dirPath;
              return created;
            }),
          launchTaskThread: (input) =>
            Effect.sync(() => {
              threadCounter += 1;
              runCounter += 1;
              const threadId = ThreadId.make(`thread-${threadCounter}`);
              const runId = `run-${runCounter}`;
              launchCalls.push({
                threadId,
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                prompt: input.prompt,
              });

              // Turn 1: Grill on Antigravity writes GRILL.md and SPEC.md then completes.
              NodeFS.writeFileSync(
                NodePath.join(taskRepoDir, "GRILL.md"),
                "# Grill\n\nQ1: Output format?\nA1: CLI + JSON.\n",
                "utf8",
              );
              NodeFS.writeFileSync(
                NodePath.join(taskRepoDir, "SPEC.md"),
                "# Spec\n\nBuild a fast local CLI log parser with tests.\n",
                "utf8",
              );

              turnStates.set(runId, {
                threadId,
                runId,
                worktreePath: taskRepoDir,
                branch: null,
                status: "completed",
                latestAssistantText: "Wrote GRILL.md and SPEC.md.",
              });

              return {
                threadId,
                runId,
                worktreePath: taskRepoDir,
                branch: null,
              };
            }),
          dispatchContinuationTurn: (input) =>
            Effect.sync(() => {
              runCounter += 1;
              const runId = `run-${runCounter}`;
              continuationCalls.push({
                threadId: input.threadId,
                modelSelection: input.modelSelection,
                prompt: input.prompt,
              });

              if (input.modelSelection.instanceId === ProviderInstanceId.make("antigravity")) {
                // Turn 2: Build on Antigravity writes WIP then hits the 2% reserve floor.
                NodeFS.mkdirSync(NodePath.join(taskRepoDir, "src"), { recursive: true });
                NodeFS.writeFileSync(
                  NodePath.join(taskRepoDir, "src/index.ts"),
                  "export const parser = () => 'wip';\n",
                  "utf8",
                );
                antigravityUsedPercent = 98; // 2% remaining == 2% burn floor -> reserved
                antigravityBuildRunId = runId;
                turnStates.set(runId, {
                  threadId: input.threadId,
                  runId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "running",
                });
              } else {
                // Turn 3: Continuation on Codex completes the build and writes DONE.md.
                NodeFS.writeFileSync(
                  NodePath.join(taskRepoDir, "src/index.ts"),
                  "export const parser = (line: string) => line.trim();\n",
                  "utf8",
                );
                NodeFS.writeFileSync(
                  NodePath.join(taskRepoDir, "DONE.md"),
                  "# Done\n\nImplemented parser and verified tests.\n",
                  "utf8",
                );
                turnStates.set(runId, {
                  threadId: input.threadId,
                  runId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "completed",
                  latestAssistantText: "Completed build and wrote DONE.md.",
                });
              }

              return { runId };
            }),
          getThreadTurnSnapshot: (threadId, runId) =>
            Effect.gen(function* () {
              if (runId !== undefined && runId === antigravityBuildRunId) {
                yield* Deferred.succeed(antigravityBuildPolled, undefined);
              }
              return (
                (runId ? turnStates.get(runId) : undefined) ?? {
                  threadId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "completed",
                }
              );
            }),
          interruptThread: (threadId, reason) =>
            Effect.sync(() => {
              interruptCalls.push({ threadId, reason });
            }),
        };

        const layer = makeHarnessLayer({
          port,
          wakeAtMsOverride: wakeAtMs,
          pollIntervalMs: 10,
          quotaPollIntervalMs: 10,
        });

        yield* Effect.gen(function* () {
          const service = yield* NightshiftService;
          const repo = yield* NightshiftRepository;

          yield* service.updateConfig({
            config: makeTestConfig(greenfieldRoot, { dispatchMode: "waterfall" }),
          });

          const pin = yield* service.pinIdea({
            prompt: "Build a fast local CLI log parser",
            kind: "build",
            priority: 10,
            skipGrill: false,
          });
          expect(pin.kind).toBe("build");

          const started = yield* service.startRun({});
          expect(started.run.status).toBe("running");

          const settledFiber = yield* Effect.forkChild(
            awaitRunMatching(service, started.run.id, isSettledRun),
          );

          // Wait until Turn 2 (Antigravity Build) is polling, then advance TestClock past quota poll interval.
          yield* Deferred.await(antigravityBuildPolled);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("10 millis");

          const finished = yield* Fiber.join(settledFiber);
          expect(finished.status).toBe("completed");
          expect(finished.endedAt).toBeDefined();
          expect(finished.tasks).toHaveLength(1);

          const task = finished.tasks[0]!;
          expect(task.phase).toBe("done");
          expect(task.handoffCount).toBe(1);
          expect(task.currentProviderInstanceId).toBe(ProviderInstanceId.make("codex"));
          expect(task.currentModel).toBe("gpt-6-luna");
          expect(task.specMarkdown).toContain("Build a fast local CLI log parser");
          expect(task.doneMarkdown).toContain("Implemented parser");
          expect(task.filesChanged).toBeGreaterThan(0);
          expect(task.insertions).toBeGreaterThan(0);
          expect(task.worktreePath).toBe(taskRepoDir);

          // Verify single thread launched with auto-accept-edits, and Codex continued on the exact same threadId.
          expect(launchCalls).toHaveLength(1);
          expect(launchCalls[0]!.runtimeMode).toBe("auto-accept-edits");
          expect(launchCalls[0]!.modelSelection.instanceId).toBe(
            ProviderInstanceId.make("antigravity"),
          );

          expect(continuationCalls).toHaveLength(2);
          expect(continuationCalls[0]!.threadId).toBe(launchCalls[0]!.threadId);
          expect(continuationCalls[0]!.modelSelection.instanceId).toBe(
            ProviderInstanceId.make("antigravity"),
          );
          expect(continuationCalls[1]!.threadId).toBe(launchCalls[0]!.threadId);
          expect(continuationCalls[1]!.modelSelection.instanceId).toBe(
            ProviderInstanceId.make("codex"),
          );
          expect(continuationCalls[1]!.prompt).toContain("handed off from antigravity");
          expect(interruptCalls.length).toBeGreaterThanOrEqual(1);

          // Verify checkpoint commits and NOTES.md handoff entry on disk.
          expect(gitLogCount(taskRepoDir)).toBeGreaterThanOrEqual(3);
          const notesContent = NodeFS.readFileSync(NodePath.join(taskRepoDir, "NOTES.md"), "utf8");
          expect(notesContent).toContain("antigravity");

          // Verify timeline events and Morning Report.
          const eventKinds = finished.events.map((event) => event.kind);
          expect(eventKinds).toContain("mined");
          expect(eventKinds).toContain("picked");
          expect(eventKinds).toContain("checkpoint");
          expect(eventKinds).toContain("limit_hit");
          expect(eventKinds).toContain("handoff");
          expect(eventKinds).toContain("task_done");
          expect(eventKinds).toContain("run_completed");

          expect(finished.reportMarkdown).toContain("[DONE]");
          expect(finished.reportMarkdown).toContain("antigravity -> codex");
          expect(finished.reportMarkdown).toContain("Implemented parser");

          // Verify history recorded.
          const history = yield* repo.listHistory(10);
          expect(history).toHaveLength(1);
          expect(history[0]!.runId).toBe(finished.id);

          // Verify taskAction("continue") pins a high-priority continuation referencing NOTES.md and SPEC.md.
          const continueRes = yield* service.taskAction({
            taskId: task.id,
            action: "continue",
          });
          expect(continueRes.ok).toBe(true);
          const pinsAfterContinue = yield* repo.listPins(false);
          expect(pinsAfterContinue).toHaveLength(1);
          expect(pinsAfterContinue[0]!.priority).toBe(100);
          expect(pinsAfterContinue[0]!.skipGrill).toBe(true);
          expect(pinsAfterContinue[0]!.prompt).toContain(taskRepoDir);
          expect(pinsAfterContinue[0]!.prompt).toContain("NOTES.md");

          // Verify taskAction("discard") safely removes the greenfield folder.
          expect(NodeFS.existsSync(taskRepoDir)).toBe(true);
          const discardRes = yield* service.taskAction({
            taskId: task.id,
            action: "discard",
          });
          expect(discardRes.ok).toBe(true);
          expect(NodeFS.existsSync(taskRepoDir)).toBe(false);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "reclaims higher-priority Antigravity slot in waterfall mode when its window resets during Codex turn",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE_NOW_MS);
        const greenfieldRoot = makeTempDir("nightshift-reclaim-");
        const wakeAtMs = BASE_NOW_MS + 6 * 60 * 60_000;
        const longResetIso = isoAt(BASE_NOW_MS + 5 * 24 * 60 * 60_000);

        let antigravityUsedPercent = 70;
        let antigravityResetAtMs = BASE_NOW_MS + 60_000;
        let antigravityHitLimit = false;
        let antigravityReclaimed = false;

        let runCounter = 0;
        let taskRepoDir = "";
        let antigravityRunId: string | undefined;
        let codexRunId: string | undefined;

        const antigravityPolled = yield* Deferred.make<void>();
        const codexPolled = yield* Deferred.make<void>();

        const providersVisited: Array<string> = [];
        const threadIdsUsed = new Set<string>();
        const turnStates = new Map<string, NightTurnSnapshot>();

        const buildProviders = Effect.map(
          Clock.currentTimeMillis,
          (currentNow): ReadonlyArray<ServerProvider> => {
            if (
              antigravityHitLimit &&
              currentNow >= antigravityResetAtMs &&
              !antigravityReclaimed
            ) {
              antigravityUsedPercent = 0;
              antigravityResetAtMs = currentNow + 5 * 60 * 60_000;
              antigravityReclaimed = true;
            }
            const checkedAt = isoAt(currentNow);
            return [
              makeProvider({
                instanceId: "antigravity",
                driver: "antigravity",
                checkedAt,
                windows: [
                  {
                    id: "gemini-session",
                    kind: "session",
                    label: "Gemini 5h",
                    usedPercent: antigravityUsedPercent,
                    resetsAt: isoAt(antigravityResetAtMs),
                  },
                ],
              }),
              makeProvider({
                instanceId: "codex",
                driver: "codex",
                checkedAt,
                windows: [
                  {
                    id: "codex-session",
                    kind: "session",
                    label: "Codex 5h",
                    usedPercent: 10,
                    resetsAt: longResetIso,
                  },
                ],
              }),
            ];
          },
        );

        const port: NightExecutionPortShape = {
          listProviders: buildProviders,
          refreshProvider: () => buildProviders,
          listProjects: Effect.succeed([]),
          ensureProjectForPath: (dirPath, title) =>
            Effect.sync(() => {
              taskRepoDir = dirPath;
              return { id: ProjectId.make("proj-reclaim"), title, workspaceRoot: dirPath };
            }),
          launchTaskThread: (input) =>
            Effect.sync(() => {
              runCounter += 1;
              const threadId = ThreadId.make("thread-reclaim-1");
              const runId = `run-${runCounter}`;
              antigravityRunId = runId;
              threadIdsUsed.add(threadId);
              providersVisited.push(input.modelSelection.instanceId);

              // Antigravity hits 2% reserve floor; window resets 60s after BASE_NOW_MS.
              antigravityUsedPercent = 98;
              antigravityResetAtMs = BASE_NOW_MS + 60_000;
              antigravityHitLimit = true;
              turnStates.set(runId, {
                threadId,
                runId,
                worktreePath: taskRepoDir,
                branch: null,
                status: "running",
              });
              return { threadId, runId, worktreePath: taskRepoDir, branch: null };
            }),
          dispatchContinuationTurn: (input) =>
            Effect.sync(() => {
              runCounter += 1;
              const runId = `run-${runCounter}`;
              threadIdsUsed.add(input.threadId);
              providersVisited.push(input.modelSelection.instanceId);

              if (input.modelSelection.instanceId === ProviderInstanceId.make("codex")) {
                codexRunId = runId;
                NodeFS.writeFileSync(
                  NodePath.join(taskRepoDir, "codex-wip.txt"),
                  "partial work by codex\n",
                  "utf8",
                );
                turnStates.set(runId, {
                  threadId: input.threadId,
                  runId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "running",
                });
              } else {
                // Reclaimed Antigravity completes the task.
                NodeFS.writeFileSync(
                  NodePath.join(taskRepoDir, "DONE.md"),
                  "# Done\n\nFinished after reclaiming Antigravity.\n",
                  "utf8",
                );
                turnStates.set(runId, {
                  threadId: input.threadId,
                  runId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "completed",
                });
              }
              return { runId };
            }),
          getThreadTurnSnapshot: (threadId, runId) =>
            Effect.gen(function* () {
              if (runId === antigravityRunId) {
                yield* Deferred.succeed(antigravityPolled, undefined);
              }
              if (runId === codexRunId) {
                yield* Deferred.succeed(codexPolled, undefined);
              }
              return (
                (runId ? turnStates.get(runId) : undefined) ?? {
                  threadId,
                  worktreePath: taskRepoDir,
                  branch: null,
                  status: "running",
                }
              );
            }),
          interruptThread: () => Effect.void,
        };

        const layer = makeHarnessLayer({
          port,
          wakeAtMsOverride: wakeAtMs,
          pollIntervalMs: 10,
          quotaPollIntervalMs: 10,
        });

        yield* Effect.gen(function* () {
          const service = yield* NightshiftService;
          yield* service.updateConfig({
            config: makeTestConfig(greenfieldRoot, { dispatchMode: "waterfall" }),
          });
          yield* service.pinIdea({
            prompt: "Build a terminal sparkline visualizer",
            kind: "build",
            skipGrill: true,
          });

          const started = yield* service.startRun({});
          const settledFiber = yield* Effect.forkChild(
            awaitRunMatching(service, started.run.id, isSettledRun),
          );

          // Step 1: Antigravity hits 2% reserve floor and hands off to Codex.
          yield* Deferred.await(antigravityPolled);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("10 millis");

          // Step 2: While Codex is running, advance clock past Antigravity's 60s reset window -> reclaim!
          yield* Deferred.await(codexPolled);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("65 seconds");

          const finished = yield* Fiber.join(settledFiber);
          expect(finished.status).toBe("completed");
          expect(antigravityReclaimed).toBe(true);
          expect(providersVisited).toEqual(["antigravity", "codex", "antigravity"]);
          expect(threadIdsUsed.size).toBe(1);

          const task = finished.tasks[0]!;
          expect(task.phase).toBe("done");
          expect(task.handoffCount).toBe(2);
          expect(task.currentProviderInstanceId).toBe(ProviderInstanceId.make("antigravity"));

          const eventKinds = finished.events.map((event) => event.kind);
          expect(eventKinds).toContain("handoff");
          expect(eventKinds).toContain("reclaimed");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "blocks fix tasks targeting non-allowlisted projects with safety_blocked and never touches the repo",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE_NOW_MS);
        const greenfieldRoot = makeTempDir("nightshift-safety-gf-");
        const unlistedRepoDir = makeTempDir("nightshift-unlisted-repo-");
        const allowedRepoDir = makeTempDir("nightshift-allowed-repo-");

        const allowedProjectId = ProjectId.make("proj-allowed");
        const unlistedProjectId = ProjectId.make("proj-unlisted");

        let launchCount = 0;

        const port: NightExecutionPortShape = {
          listProviders: Effect.succeed([
            makeProvider({
              instanceId: "antigravity",
              driver: "antigravity",
              checkedAt: BASE_NOW_ISO,
              windows: [],
            }),
          ]),
          refreshProvider: () => Effect.succeed([]),
          listProjects: Effect.succeed([
            { id: allowedProjectId, title: "Allowed", workspaceRoot: allowedRepoDir },
            { id: unlistedProjectId, title: "Unlisted", workspaceRoot: unlistedRepoDir },
          ]),
          ensureProjectForPath: () =>
            Effect.die(new Error("Should not create a project for a blocked fix task")),
          launchTaskThread: () =>
            Effect.sync(() => {
              launchCount += 1;
              return {
                threadId: ThreadId.make("should-not-happen"),
                worktreePath: null,
                branch: null,
              };
            }),
          dispatchContinuationTurn: () =>
            Effect.die(new Error("Should not dispatch continuation for a blocked fix task")),
          getThreadTurnSnapshot: () =>
            Effect.die(new Error("Should not poll thread for a blocked fix task")),
          interruptThread: () => Effect.void,
        };

        const layer = makeHarnessLayer({
          port,
          wakeAtMsOverride: BASE_NOW_MS + 60 * 60_000,
        });

        yield* Effect.gen(function* () {
          const service = yield* NightshiftService;
          yield* service.updateConfig({
            config: makeTestConfig(greenfieldRoot, {
              allowedProjectIds: [allowedProjectId],
            }),
          });

          yield* service.pinIdea({
            prompt: "Refactor authentication flow in unlisted repo",
            kind: "fix",
            projectId: unlistedProjectId,
            skipGrill: true,
          });

          const started = yield* service.startRun({});
          const finished = yield* awaitRunMatching(service, started.run.id, isSettledRun);

          expect(finished.status).toBe("completed");
          expect(launchCount).toBe(0);
          expect(finished.tasks).toHaveLength(0);

          const safetyEvents = finished.events.filter((event) => event.kind === "safety_blocked");
          expect(safetyEvents).toHaveLength(1);
          expect(safetyEvents[0]!.message).toContain(unlistedProjectId);
          expect(NodeFS.readdirSync(unlistedRepoDir)).toHaveLength(0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "transitions to waiting_reset when all providers are exhausted or reserved, then wakes after reset and completes task",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE_NOW_MS);
        const greenfieldRoot = makeTempDir("nightshift-waitreset-");
        const wakeAtMs = BASE_NOW_MS + 6 * 60 * 60_000;
        const antigravityResetAtMs = BASE_NOW_MS + 2 * 60 * 60_000; // resets 2h from start
        const weeklyAfterWakeIso = isoAt(BASE_NOW_MS + 5 * 24 * 60 * 60_000);

        let refreshCalls = 0;
        let taskRepoDir = "";

        const buildProviders = Effect.map(
          Clock.currentTimeMillis,
          (currentNow): ReadonlyArray<ServerProvider> => {
            const hasReset = currentNow >= antigravityResetAtMs;
            const checkedAt = isoAt(currentNow);
            return [
              makeProvider({
                instanceId: "antigravity",
                driver: "antigravity",
                checkedAt,
                windows: [
                  {
                    id: "gemini-session",
                    kind: "session",
                    label: "Gemini 5h",
                    usedPercent: hasReset ? 0 : 100, // 0% remaining until reset, 100% after reset
                    resetsAt: hasReset
                      ? isoAt(currentNow + 5 * 60 * 60_000)
                      : isoAt(antigravityResetAtMs),
                  },
                ],
              }),
              makeProvider({
                instanceId: "codex",
                driver: "codex",
                checkedAt,
                windows: [
                  {
                    id: "codex-weekly",
                    kind: "weekly",
                    label: "Codex Weekly",
                    usedPercent: 82, // 18% remaining <= 20% weekly floor -> reserved until after wake
                    resetsAt: weeklyAfterWakeIso,
                  },
                ],
              }),
            ];
          },
        );

        const port: NightExecutionPortShape = {
          listProviders: buildProviders,
          refreshProvider: () =>
            Effect.tap(buildProviders, () =>
              Effect.sync(() => {
                refreshCalls += 1;
              }),
            ),
          listProjects: Effect.succeed([]),
          ensureProjectForPath: (dirPath, title) =>
            Effect.sync(() => {
              taskRepoDir = dirPath;
              return { id: ProjectId.make("proj-wait"), title, workspaceRoot: dirPath };
            }),
          launchTaskThread: () =>
            Effect.sync(() => {
              NodeFS.writeFileSync(
                NodePath.join(taskRepoDir, "DONE.md"),
                "# Done\n\nCompleted after quota reset wake.\n",
                "utf8",
              );
              return {
                threadId: ThreadId.make("thread-after-reset"),
                runId: "run-after-reset",
                worktreePath: taskRepoDir,
                branch: null,
              };
            }),
          dispatchContinuationTurn: () => Effect.succeed({ runId: "run-cont" }),
          getThreadTurnSnapshot: (threadId) =>
            Effect.succeed({
              threadId,
              worktreePath: taskRepoDir,
              branch: null,
              status: "completed",
            }),
          interruptThread: () => Effect.void,
        };

        const layer = makeHarnessLayer({
          port,
          wakeAtMsOverride: wakeAtMs,
          pollIntervalMs: 10,
          quotaPollIntervalMs: 10,
        });

        yield* Effect.gen(function* () {
          const service = yield* NightshiftService;
          yield* service.updateConfig({ config: makeTestConfig(greenfieldRoot) });
          yield* service.pinIdea({
            prompt: "Build a markdown link checker",
            kind: "build",
            skipGrill: true,
          });

          const started = yield* service.startRun({});
          const waitingFiber = yield* Effect.forkChild(
            awaitRunMatching(service, started.run.id, (run) => run.status === "waiting_reset"),
          );
          const settledFiber = yield* Effect.forkChild(
            awaitRunMatching(service, started.run.id, isSettledRun),
          );

          // Confirm the run enters waiting_reset, then advance virtual clock past the 2-hour reset.
          const waitingRun = yield* Fiber.join(waitingFiber);
          expect(waitingRun.status).toBe("waiting_reset");
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 hours");

          const finished = yield* Fiber.join(settledFiber);
          expect(finished.status).toBe("completed");
          expect(refreshCalls).toBeGreaterThanOrEqual(1);
          expect(finished.tasks).toHaveLength(1);
          expect(finished.tasks[0]!.phase).toBe("done");
          expect(finished.tasks[0]!.currentProviderInstanceId).toBe(
            ProviderInstanceId.make("antigravity"),
          );

          const waitingEvents = finished.events.filter((event) => event.kind === "waiting_reset");
          expect(waitingEvents).toHaveLength(1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("supports dryRun without consuming pins and emits snapshots on subscribe", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_NOW_MS);
      const greenfieldRoot = makeTempDir("nightshift-dryrun-");
      let launchCount = 0;

      const port: NightExecutionPortShape = {
        listProviders: Effect.succeed([]),
        refreshProvider: () => Effect.succeed([]),
        listProjects: Effect.succeed([]),
        ensureProjectForPath: () => Effect.die(new Error("dryRun must not create projects")),
        launchTaskThread: () =>
          Effect.sync(() => {
            launchCount += 1;
            return { threadId: ThreadId.make("x"), worktreePath: null, branch: null };
          }),
        dispatchContinuationTurn: () => Effect.succeed({}),
        getThreadTurnSnapshot: (threadId) =>
          Effect.succeed({ threadId, worktreePath: null, branch: null, status: "completed" }),
        interruptThread: () => Effect.void,
      };

      const layer = makeHarnessLayer({
        port,
        wakeAtMsOverride: BASE_NOW_MS + 60 * 60_000,
      });

      yield* Effect.gen(function* () {
        const service = yield* NightshiftService;
        yield* service.updateConfig({ config: makeTestConfig(greenfieldRoot) });

        const initialSnapshot = yield* service.subscribe.pipe(Stream.take(1), Stream.runCollect);
        expect(initialSnapshot.length).toBe(1);

        const pin = yield* service.pinIdea({
          prompt: "Prototype a keyboard shortcut cheatsheet overlay",
          kind: "build",
        });

        const started = yield* service.startRun({ dryRun: true });
        const finished = yield* awaitRunMatching(service, started.run.id, isSettledRun);

        expect(finished.status).toBe("completed");
        expect(launchCount).toBe(0);
        expect(finished.reportMarkdown).toContain("Dry Run Preview");
        expect(finished.reportMarkdown).toContain("keyboard shortcut cheatsheet");

        // Pin must still be pending after dryRun.
        const stateAfter = yield* service.getState;
        expect(stateAfter.pins.some((entry) => entry.id === pin.id)).toBe(true);

        const deleted = yield* service.deletePin({ id: pin.id });
        expect(deleted.deleted).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "NightScheduler computes nextScheduledAt and defers scheduled runs when session is active",
    () =>
      Effect.gen(function* () {
        const greenfieldRoot = makeTempDir("nightshift-sched-");
        const utcZone = DateTime.zoneMakeNamedUnsafe("UTC");
        const tickNowIso = "2026-12-10T00:45:00.000Z";
        const tickNowMs = DateTime.toEpochMillis(DateTime.makeUnsafe(tickNowIso));
        yield* TestClock.setTime(tickNowMs);

        const disabledCfg = makeTestConfig(greenfieldRoot, {
          schedule: {
            enabled: false,
            timeOfDay: "00:30",
            weekdays: [0, 1, 2, 3, 4, 5, 6],
            idleGateMinutes: 30,
          },
        });
        expect(computeNextScheduledAt(disabledCfg, tickNowMs, utcZone)).toBeNull();

        const enabledCfg = makeTestConfig(greenfieldRoot, {
          wakeTime: "07:30",
          schedule: {
            enabled: true,
            timeOfDay: "00:30",
            weekdays: [0, 1, 2, 3, 4, 5, 6],
            idleGateMinutes: 30,
          },
        });
        expect(computeNextScheduledAt(enabledCfg, tickNowMs, utcZone)).toBe(
          "2026-12-11T00:30:00.000Z",
        );

        const dbLayer = Layer.fresh(SqlitePersistence.layerMemory);

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const lastTriggeredSlotRef = yield* Ref.make<number | null>(null);
          let triggeredCount = 0;

          // Seed an active orchestration run -> must defer.
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
            ) VALUES (
              'run-active-1', 'thread-user-1', 1, 'antigravity', NULL, 'running', ${tickNowIso}, NULL, '{}'
            )
          `;

          const callbacks = {
            getConfig: Effect.succeed(enabledCfg),
            hasActiveRun: Effect.succeed(false),
            startScheduledRun: Effect.sync(() => {
              triggeredCount += 1;
            }),
            timeZone: utcZone,
          };

          const firstTick = yield* evaluateScheduledTick(callbacks, lastTriggeredSlotRef);
          expect(firstTick).toBe("deferred_active_session");
          expect(triggeredCount).toBe(0);

          // Mark run completed, add recent non-nightshift user message (5m ago < 30m idle gate) -> still defer.
          yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-active-1'`;
          const fiveMinAgoIso = isoAt(tickNowMs - 5 * 60_000);
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES (
              'msg-user-1', 'thread-user-1', 'run-active-1', NULL, 'user', 0, ${fiveMinAgoIso}, ${fiveMinAgoIso}, '{"text":"hello"}'
            )
          `;

          const secondTick = yield* evaluateScheduledTick(callbacks, lastTriggeredSlotRef);
          expect(secondTick).toBe("deferred_active_session");
          expect(triggeredCount).toBe(0);

          // Move user message to 45m ago (past 30m idle gate) -> now triggers.
          const fortyFiveMinAgoIso = isoAt(tickNowMs - 45 * 60_000);
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET created_at = ${fortyFiveMinAgoIso}, updated_at = ${fortyFiveMinAgoIso}
            WHERE message_id = 'msg-user-1'
          `;

          const thirdTick = yield* evaluateScheduledTick(callbacks, lastTriggeredSlotRef);
          expect(thirdTick).toBe("triggered");
          expect(triggeredCount).toBe(1);

          // Same slot must not fire twice.
          const fourthTick = yield* evaluateScheduledTick(callbacks, lastTriggeredSlotRef);
          expect(fourthTick).toBe("already_triggered");
          expect(triggeredCount).toBe(1);
        }).pipe(Effect.provide(dbLayer));
      }),
  );

  it("auto-answers pending user_input questions and handles approval overrides unattended", () => {
    const nowUtc = DateTime.makeUnsafe(BASE_NOW_ISO);
    const makeBaseRequest = (
      overrides: Partial<OrchestrationV2RuntimeRequest>,
    ): OrchestrationV2RuntimeRequest => ({
      id: RuntimeRequestId.make("req-1"),
      nodeId: NodeId.make("node-1"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("sess-1"),
        supportsFeedback: true,
      },
      createdAt: nowUtc,
      resolvedAt: null,
      ...overrides,
    });

    const baseItemFields = {
      threadId: ThreadId.make("thread-1"),
      runId: null,
      nodeId: NodeId.make("node-1"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "pending" as const,
      title: null,
      startedAt: nowUtc,
      completedAt: null,
      updatedAt: nowUtc,
    };

    const userInputItem: OrchestrationV2TurnItem = {
      ...baseItemFields,
      id: TurnItemId.make("item-ui-1"),
      ordinal: 1,
      type: "user_input_request",
      requestId: RuntimeRequestId.make("req-1"),
      questions: [
        {
          id: "q_choice",
          header: "Strategy",
          question: "Pick a strategy",
          options: [
            { label: "Fast", description: "Fast option", value: "fast" },
            { label: "(Recommended) Safe", description: "Safe option", value: "safe" },
          ],
        },
        {
          id: "q_multi",
          header: "Checks",
          question: "Which checks?",
          multiSelect: true,
          options: [{ label: "Unit tests", description: "Run unit tests" }],
        },
        {
          id: "q_free",
          header: "Notes",
          question: "Any preference?",
          options: [],
        },
      ],
    };

    const uiResponse = buildAutonomousRuntimeRequestResponse(makeBaseRequest({}), [userInputItem]);
    expect(uiResponse).toEqual({
      kind: "user_input",
      answers: {
        q_choice: "safe",
        q_multi: ["Unit tests"],
        q_free:
          "User is asleep. Choose the safest, most pragmatic autonomous default and document the choice in NOTES.md.",
      },
    });

    // Push hooks approval must always be declined even under full-access.
    const pushApprovalItem: Extract<
      OrchestrationV2TurnItem,
      { readonly type: "approval_request" }
    > = {
      ...baseItemFields,
      id: TurnItemId.make("item-push-1"),
      ordinal: 2,
      type: "approval_request",
      requestId: RuntimeRequestId.make("req-push"),
      requestKind: "command",
      prompt: "Run pre-push hooks for main?",
      pushHooks: { branch: "main", files: [".git/hooks/pre-push"], commands: [] },
    };
    expect(
      buildAutonomousRuntimeRequestResponse(
        makeBaseRequest({ id: RuntimeRequestId.make("req-push"), kind: "command" }),
        [pushApprovalItem],
      ),
    ).toEqual({
      kind: "approval",
      decision: "decline",
      feedback: "Nightshift runs unattended and never pushes to git remotes.",
    });

    // Forbidden command approval must be declined; omits feedback if capability doesn't support it.
    const { pushHooks: _ignoredPushHooks, ...baseApprovalItem } = pushApprovalItem;
    const forbiddenCmdItem: Extract<
      OrchestrationV2TurnItem,
      { readonly type: "approval_request" }
    > = {
      ...baseApprovalItem,
      id: TurnItemId.make("item-cmd-bad"),
      requestId: RuntimeRequestId.make("req-cmd-bad"),
      prompt: "git push origin main",
    };
    const forbiddenResp = buildAutonomousRuntimeRequestResponse(
      makeBaseRequest({
        id: RuntimeRequestId.make("req-cmd-bad"),
        kind: "command",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("sess-1"),
          supportsFeedback: false,
        },
      }),
      [forbiddenCmdItem],
    );
    expect(forbiddenResp?.kind).toBe("approval");
    if (forbiddenResp?.kind === "approval") {
      expect(forbiddenResp.decision).toBe("decline");
      expect(forbiddenResp.feedback).toBeUndefined();
    }

    // Safe command approval is auto-accepted.
    const safeCmdItem: Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> = {
      ...baseApprovalItem,
      id: TurnItemId.make("item-cmd-ok"),
      requestId: RuntimeRequestId.make("req-cmd-ok"),
      prompt: "pnpm test",
    };
    expect(
      buildAutonomousRuntimeRequestResponse(
        makeBaseRequest({ id: RuntimeRequestId.make("req-cmd-ok"), kind: "command" }),
        [safeCmdItem],
      ),
    ).toEqual({
      kind: "approval",
      decision: "accept",
    });

    // Already resolved or non-resumable requests are skipped.
    expect(
      buildAutonomousRuntimeRequestResponse(makeBaseRequest({ status: "resolved" }), [
        userInputItem,
      ]),
    ).toBeNull();
    expect(
      buildAutonomousRuntimeRequestResponse(
        makeBaseRequest({ responseCapability: { type: "not_resumable", reason: "closed" } }),
        [userInputItem],
      ),
    ).toBeNull();
  });
});
