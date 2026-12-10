import {
  NightshiftError,
  type NightshiftConfig,
  type NightshiftDeletePinInput,
  type NightshiftDeletePinResult,
  type NightshiftDismissIdeaInput,
  type NightshiftDismissIdeaResult,
  type NightshiftIdeaCandidate,
  type NightshiftPin,
  type NightshiftPinIdeaInput,
  type NightshiftRefreshIdeasResult,
  type NightshiftSnapshot,
  type NightshiftStartRunInput,
  type NightshiftStartRunResult,
  type NightshiftStopRunInput,
  type NightshiftStopRunResult,
  type NightshiftTaskActionInput,
  type NightshiftTaskActionResult,
  type NightshiftTriggerKind,
  type NightshiftUpdateConfigInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerActivation from "../serverActivation.ts";
import { IdeaMiner } from "./IdeaMiner.ts";
import {
  NightExecutionPort,
  NightRunnerRuntimeOptions,
  NightRunnerService,
  makeNightRunStopSignal,
  type NightRunStopSignal,
} from "./NightRunnerService.ts";
import {
  computeNextScheduledAt,
  computeNextTimeOfDayMs,
  runNightSchedulerLoop,
} from "./NightScheduler.ts";
import { NightshiftRepository } from "./NightshiftRepository.ts";
import { evaluateAllProviderQuotas } from "./QuotaPolicy.ts";
import { buildMorningReportMarkdown } from "./ReportBuilder.ts";
import { discardTaskWorkspace } from "./WorktreeTaskHelper.ts";

export interface NightshiftServiceOptionsValue {
  readonly enableScheduler: boolean;
  readonly schedulerPollIntervalMs: number;
}

export class NightshiftServiceOptions extends Context.Reference<NightshiftServiceOptionsValue>(
  "t3/nightshift/NightshiftService/NightshiftServiceOptions",
  {
    defaultValue: () => ({
      enableScheduler: true,
      schedulerPollIntervalMs: 60_000,
    }),
  },
) {}

export interface NightshiftServiceShape {
  readonly subscribe: Stream.Stream<NightshiftSnapshot, NightshiftError>;
  readonly getState: Effect.Effect<NightshiftSnapshot, NightshiftError>;
  readonly updateConfig: (
    input: NightshiftUpdateConfigInput,
  ) => Effect.Effect<NightshiftConfig, NightshiftError>;
  readonly refreshIdeas: Effect.Effect<NightshiftRefreshIdeasResult, NightshiftError>;
  readonly pinIdea: (
    input: NightshiftPinIdeaInput,
  ) => Effect.Effect<NightshiftPin, NightshiftError>;
  readonly deletePin: (
    input: NightshiftDeletePinInput,
  ) => Effect.Effect<NightshiftDeletePinResult, NightshiftError>;
  readonly dismissIdea: (
    input: NightshiftDismissIdeaInput,
  ) => Effect.Effect<NightshiftDismissIdeaResult, NightshiftError>;
  readonly startRun: (
    input: NightshiftStartRunInput,
  ) => Effect.Effect<NightshiftStartRunResult, NightshiftError>;
  readonly stopRun: (
    input: NightshiftStopRunInput,
  ) => Effect.Effect<NightshiftStopRunResult, NightshiftError>;
  readonly taskAction: (
    input: NightshiftTaskActionInput,
  ) => Effect.Effect<NightshiftTaskActionResult, NightshiftError>;
}

export class NightshiftService extends Context.Service<NightshiftService, NightshiftServiceShape>()(
  "t3/nightshift/NightshiftService",
) {}

const isNightshiftError = Schema.is(NightshiftError);

interface ActiveRunHandle {
  readonly runId: string;
  readonly fiber: Fiber.Fiber<void, never>;
  readonly stopSignal: NightRunStopSignal;
}

interface IdeasCacheState {
  readonly ideas: ReadonlyArray<NightshiftIdeaCandidate>;
  readonly scannedAt: string | null;
}

function parseIsoMs(iso: string): number | undefined {
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
}

function formatIsoMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function toNightshiftError(prefix: string) {
  return (cause: unknown): NightshiftError =>
    isNightshiftError(cause)
      ? cause
      : new NightshiftError({
          detail: `${prefix}: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
}

export const layer: Layer.Layer<
  NightshiftService,
  never,
  | NightshiftRepository
  | IdeaMiner
  | NightRunnerService
  | NightExecutionPort
  | SqlClient.SqlClient
  | SecureRandom.SecureRandom
> = Layer.effect(
  NightshiftService,
  Effect.gen(function* () {
    const repo = yield* NightshiftRepository;
    const ideaMiner = yield* IdeaMiner;
    const runner = yield* NightRunnerService;
    const executionPort = yield* NightExecutionPort;
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const serviceScope = yield* Effect.scope;
    const options = yield* NightshiftServiceOptions;
    const runtimeOptions = yield* NightRunnerRuntimeOptions;

    const nextUuid = random.uuidV4().pipe(Effect.orDie);
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const changesPubSub = yield* PubSub.sliding<void>(1);
    const activeRunRef = yield* Ref.make<ActiveRunHandle | null>(null);
    const ideasCacheRef = yield* Ref.make<IdeasCacheState>({ ideas: [], scannedAt: null });
    const runLifecycleSemaphore = yield* Semaphore.make(1);

    const notifyChanged: Effect.Effect<void> = PubSub.publish(changesPubSub, undefined).pipe(
      Effect.asVoid,
    );

    // Recover any crash-left active runs from a previous server lifetime so Night Mode stays unblocked.
    yield* Effect.gen(function* () {
      const staleRun = yield* repo.getActiveRun;
      if (staleRun === null) return;
      const recoveredAt = yield* nowIso;
      yield* repo.appendEvent({
        runId: staleRun.id,
        ts: recoveredAt,
        kind: "run_stopped",
        message: "Run interrupted by server restart",
      });
      const hydrated = (yield* repo.getRun(staleRun.id)) ?? staleRun;
      const reportMarkdown = buildMorningReportMarkdown({
        ...hydrated,
        status: "stopped",
        endedAt: recoveredAt,
      });
      yield* repo.updateRun({
        id: staleRun.id,
        status: "stopped",
        endedAt: recoveredAt,
        reportMarkdown,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to recover stale Nightshift run on startup", { cause }),
      ),
    );

    const getState: NightshiftServiceShape["getState"] = Effect.gen(function* () {
      const [config, nowMs, providers, activeRun, recentRuns, pins, ideasCache, runtimeBlocks] =
        yield* Effect.all([
          repo.getConfig,
          Clock.currentTimeMillis,
          executionPort.listProviders,
          repo.getActiveRun,
          repo.listRecentRuns(10),
          repo.listPins(false),
          Ref.get(ideasCacheRef),
          runner.getRuntimeBlocks,
        ]);

      const wakeAtMs =
        (activeRun !== null ? parseIsoMs(activeRun.wakeAt) : undefined) ??
        runtimeOptions.wakeAtMsOverride ??
        computeNextTimeOfDayMs(config.wakeTime, nowMs);

      const providerQuotas = evaluateAllProviderQuotas({
        config,
        providers,
        nowMs,
        wakeAtMs,
        runtimeBlocks,
      });

      const nextScheduledAt = computeNextScheduledAt(config, nowMs);

      return {
        config,
        providerQuotas: [...providerQuotas],
        activeRun,
        recentRuns: [...recentRuns],
        pins: [...pins],
        ideas: [...ideasCache.ideas],
        ideasScannedAt: ideasCache.scannedAt,
        nextScheduledAt,
      };
    }).pipe(Effect.mapError(toNightshiftError("Failed to load Nightshift state")));

    const subscribe: NightshiftServiceShape["subscribe"] = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changesPubSub);
        return Stream.concat(
          Stream.fromEffect(getState),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => getState)),
        );
      }),
    );

    const updateConfig: NightshiftServiceShape["updateConfig"] = Effect.fn(
      "NightshiftService.updateConfig",
    )(function* (input) {
      const saved = yield* repo
        .saveConfig(input.config)
        .pipe(Effect.mapError(toNightshiftError("Failed to save Nightshift configuration")));
      yield* notifyChanged;
      return saved;
    });

    const refreshIdeas: NightshiftServiceShape["refreshIdeas"] = Effect.gen(function* () {
      const [config, projects, dismissedFingerprints, history] = yield* Effect.all([
        repo.getConfig,
        executionPort.listProjects,
        repo.listDismissedFingerprints,
        repo.listHistory(200),
      ]);
      const historyTexts = history.map((entry) => `${entry.title} ${entry.brief}`);
      const mined = yield* ideaMiner.mine({
        config,
        projects: projects.map((project) => ({
          id: project.id,
          workspaceRoot: project.workspaceRoot,
        })),
        dismissedFingerprints,
        historyTexts,
      });
      const scannedAt = yield* nowIso;
      yield* Ref.set(ideasCacheRef, { ideas: mined.ideas, scannedAt });
      yield* notifyChanged;
      return {
        ideas: [...mined.ideas],
        scannedAt,
      };
    }).pipe(Effect.mapError(toNightshiftError("Failed to refresh Nightshift ideas")));

    const pinIdea: NightshiftServiceShape["pinIdea"] = Effect.fn("NightshiftService.pinIdea")(
      function* (input) {
        const createdAt = yield* nowIso;
        const uuid = yield* nextUuid;
        const pin = yield* repo
          .createPin({
            id: `pin:${uuid}`,
            prompt: input.prompt,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            kind: input.kind ?? "build",
            priority: input.priority ?? 0,
            skipGrill: input.skipGrill ?? false,
            createdAt,
          })
          .pipe(Effect.mapError(toNightshiftError("Failed to pin idea")));
        yield* notifyChanged;
        return pin;
      },
    );

    const deletePin: NightshiftServiceShape["deletePin"] = Effect.fn("NightshiftService.deletePin")(
      function* (input) {
        const deleted = yield* repo
          .deletePin(input.id)
          .pipe(Effect.mapError(toNightshiftError("Failed to delete pin")));
        yield* notifyChanged;
        return { deleted };
      },
    );

    const dismissIdea: NightshiftServiceShape["dismissIdea"] = Effect.fn(
      "NightshiftService.dismissIdea",
    )(function* (input) {
      const dismissedAt = yield* nowIso;
      yield* repo
        .dismissIdea({
          fingerprint: input.fingerprint,
          title: input.title,
          dismissedAt,
        })
        .pipe(Effect.mapError(toNightshiftError("Failed to dismiss idea")));
      yield* Ref.update(ideasCacheRef, (current) => ({
        ...current,
        ideas: current.ideas.filter((idea) => idea.fingerprint !== input.fingerprint),
      }));
      yield* notifyChanged;
      return { dismissed: true };
    });

    const startRunInternal = (
      input: NightshiftStartRunInput,
      triggerKind: NightshiftTriggerKind,
    ): Effect.Effect<NightshiftStartRunResult, NightshiftError> =>
      runLifecycleSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const existingHandle = yield* Ref.get(activeRunRef);
          const existingDbRun = yield* repo.getActiveRun;
          if (existingHandle !== null || existingDbRun !== null) {
            return yield* new NightshiftError({
              detail: "A Nightshift run is already active.",
            });
          }

          const config = yield* repo.getConfig;
          const nowMs = yield* Clock.currentTimeMillis;
          const startedAt = formatIsoMs(nowMs);
          const wakeAtMs =
            runtimeOptions.wakeAtMsOverride ??
            computeNextTimeOfDayMs(input.wakeTime ?? config.wakeTime, nowMs);
          const wakeAt = formatIsoMs(wakeAtMs);
          const runUuid = yield* nextUuid;
          const runId = `night:${runUuid}`;

          const createdRun = yield* repo.createRun({
            id: runId,
            status: "running",
            triggerKind,
            startedAt,
            wakeAt,
          });

          yield* repo.appendEvent({
            runId,
            ts: startedAt,
            kind: "run_started",
            message: input.dryRun
              ? `Started Nightshift dry run (${triggerKind})`
              : `Started Nightshift ${triggerKind} run (wake target ${wakeAt})`,
          });

          const initialRun = (yield* repo.getRun(runId)) ?? createdRun;
          const stopSignal = yield* makeNightRunStopSignal;

          const runEffect = runner
            .executeRun({
              run: initialRun,
              config,
              startInput: input,
              stopSignal,
              notifyChanged,
            })
            .pipe(
              Effect.provideService(NightRunnerRuntimeOptions, runtimeOptions),
              Effect.catchCause((cause) =>
                Effect.logError("Nightshift runner terminated with error", { runId, cause }),
              ),
              Effect.ensuring(
                Ref.update(activeRunRef, (current) =>
                  current?.runId === runId ? null : current,
                ).pipe(Effect.andThen(notifyChanged)),
              ),
            );

          const fiber = yield* Effect.forkIn(runEffect, serviceScope);
          yield* Ref.set(activeRunRef, { runId, fiber, stopSignal });
          yield* notifyChanged;

          return { run: initialRun };
        }).pipe(Effect.mapError(toNightshiftError("Failed to start Nightshift run"))),
      );

    const startRun: NightshiftServiceShape["startRun"] = (input) =>
      startRunInternal(input, "manual");

    const stopRun: NightshiftServiceShape["stopRun"] = (input) =>
      runLifecycleSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const active = yield* Ref.get(activeRunRef);
          if (active !== null && (input.runId === undefined || input.runId === active.runId)) {
            yield* active.stopSignal.triggerStop;
            const awaited = yield* Fiber.await(active.fiber).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            if (Option.isNone(awaited)) {
              yield* Fiber.interrupt(active.fiber);
            }
            yield* Ref.update(activeRunRef, (current) =>
              current?.runId === active.runId ? null : current,
            );
            yield* notifyChanged;
            return { stopped: true };
          }

          const dbActive = yield* repo.getActiveRun;
          if (dbActive !== null && (input.runId === undefined || input.runId === dbActive.id)) {
            const endedAt = yield* nowIso;
            yield* repo.appendEvent({
              runId: dbActive.id,
              ts: endedAt,
              kind: "run_stopped",
              message: "Nightshift run stopped",
            });
            const hydrated = (yield* repo.getRun(dbActive.id)) ?? dbActive;
            const reportMarkdown = buildMorningReportMarkdown({
              ...hydrated,
              status: "stopped",
              endedAt,
            });
            yield* repo.updateRun({
              id: dbActive.id,
              status: "stopped",
              endedAt,
              reportMarkdown,
            });
            yield* notifyChanged;
            return { stopped: true };
          }

          return { stopped: false };
        }).pipe(Effect.mapError(toNightshiftError("Failed to stop Nightshift run"))),
      );

    const taskAction: NightshiftServiceShape["taskAction"] = Effect.fn(
      "NightshiftService.taskAction",
    )(function* (input) {
      const task = yield* repo.getTask(input.taskId);
      if (task === null) {
        return yield* new NightshiftError({
          detail: `Nightshift task not found: ${input.taskId}`,
        });
      }

      if (input.action === "continue") {
        const targetRef = task.worktreePath ?? task.slug;
        const createdAt = yield* nowIso;
        const pinUuid = yield* nextUuid;
        yield* repo.createPin({
          id: `pin:${pinUuid}`,
          prompt: `Continue previous Nightshift task "${task.title}" in ${targetRef} from NOTES.md and SPEC.md.`,
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          kind: task.kind,
          priority: 100,
          skipGrill: true,
          createdAt,
        });
        yield* notifyChanged;
        return {
          ok: true,
          message: `Pinned continuation for "${task.title}" for the next Nightshift run.`,
        };
      }

      if (!task.worktreePath) {
        return {
          ok: false,
          message: `Task "${task.title}" does not have a workspace folder to discard.`,
        };
      }

      const config = yield* repo.getConfig;
      let projectWorkspaceRoot: string | undefined;
      if (task.kind === "fix" && task.projectId !== undefined) {
        const projects = yield* executionPort.listProjects;
        projectWorkspaceRoot = projects.find((p) => p.id === task.projectId)?.workspaceRoot;
      }

      const discardResult = yield* Effect.tryPromise({
        try: () =>
          discardTaskWorkspace({
            worktreePath: task.worktreePath!,
            ...(task.branch !== undefined ? { branch: task.branch } : {}),
            ...(projectWorkspaceRoot !== undefined ? { projectWorkspaceRoot } : {}),
            greenfieldRoot: config.greenfieldRoot,
          }),
        catch: toNightshiftError("Failed to discard Nightshift workspace"),
      });

      if (discardResult.ok) {
        const updatedAt = yield* nowIso;
        yield* repo.updateTask({
          id: task.id,
          statusMessage: `Discarded: ${discardResult.message}`,
          updatedAt,
        });
        const parentRun = yield* repo.getRun(task.runId);
        if (parentRun !== null) {
          yield* repo.updateRun({
            id: parentRun.id,
            reportMarkdown: buildMorningReportMarkdown(parentRun),
          });
        }
        yield* notifyChanged;
      }

      return discardResult;
    });

    // Forward live provider quota updates into Nightshift UI subscribers.
    if (executionPort.streamProviderChanges !== undefined) {
      yield* ServerActivation.forkParked(
        executionPort.streamProviderChanges.pipe(
          Stream.runForEach(() => notifyChanged),
          Effect.catchCause((cause) =>
            Effect.logWarning("Nightshift provider update subscription stopped", { cause }),
          ),
        ),
      );
    }

    // Idle-gated background scheduler for overnight automatic runs.
    if (options.enableScheduler) {
      yield* ServerActivation.forkParked(
        runNightSchedulerLoop({
          getConfig: repo.getConfig,
          hasActiveRun: Ref.get(activeRunRef).pipe(
            Effect.flatMap((active) =>
              active !== null
                ? Effect.succeed(true)
                : repo.getActiveRun.pipe(Effect.map((run) => run !== null)),
            ),
          ),
          startScheduledRun: startRunInternal({}, "scheduled").pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("Nightshift scheduled run could not start", { cause }),
            ),
          ),
          pollIntervalMs: options.schedulerPollIntervalMs,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      );
    }

    return NightshiftService.of({
      subscribe,
      getState,
      updateConfig,
      refreshIdeas,
      pinIdea,
      deletePin,
      dismissIdea,
      startRun,
      stopRun,
      taskAction,
    });
  }),
);
