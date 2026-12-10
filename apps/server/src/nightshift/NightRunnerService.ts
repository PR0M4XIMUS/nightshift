import {
  CommandId,
  MessageId,
  NightshiftError,
  ProjectId,
  type ModelSelection,
  type NightshiftConfig,
  type NightshiftIdeaCandidate,
  type NightshiftProviderQuotaStatus,
  type NightshiftProviderSlot,
  type NightshiftRun,
  type NightshiftStartRunInput,
  type NightshiftTask,
  type NightshiftTaskKind,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ProviderUserInputAnswers,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { IdeaMiner } from "./IdeaMiner.ts";
import { fingerprintIdea } from "./IdeaRanker.ts";
import {
  computeNextResetWakeMs,
  findHigherPriorityReclaimSlot,
  selectNextProviderSlot,
  selectPickerProvider,
} from "./NightDispatcher.ts";
import { isCommandAllowedInNightshift, validateTaskWorkspace } from "./NightSafetyGuard.ts";
import { computeNextTimeOfDayMs } from "./NightScheduler.ts";
import { NightshiftRepository } from "./NightshiftRepository.ts";
import {
  PICKER_OUTPUT_SCHEMA,
  buildBuildPrompt,
  buildGrillPrompt,
  buildPickerPrompt,
  buildTaskMarkdown,
  parsePickerResponse,
} from "./Prompts.ts";
import { detectRateLimitMessage, evaluateAllProviderQuotas } from "./QuotaPolicy.ts";
import { buildMorningReportMarkdown, slugifyTaskTitle } from "./ReportBuilder.ts";
import { acquireNightSleepInhibitor } from "./SleepInhibitor.ts";
import {
  checkpointTaskRepo,
  expandTilde,
  initGreenfieldTaskDir,
  readTaskArtifacts,
} from "./WorktreeTaskHelper.ts";

export interface NightProjectSummary {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface NightTurnSnapshot {
  readonly threadId: ThreadId;
  readonly runId?: string | undefined;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  readonly latestAssistantText?: string | undefined;
  readonly structuredOutput?: unknown;
  readonly errorMessage?: string | undefined;
  readonly usageLimitResetAt?: string | undefined;
  readonly isUsageLimitError?: boolean | undefined;
}

export interface NightExecutionPortShape {
  readonly listProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly refreshProvider: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
  readonly streamProviderChanges?: Stream.Stream<ReadonlyArray<ServerProvider>> | undefined;
  readonly listProjects: Effect.Effect<ReadonlyArray<NightProjectSummary>>;
  readonly ensureProjectForPath: (
    dirPath: string,
    title: string,
  ) => Effect.Effect<NightProjectSummary, NightshiftError>;
  readonly launchTaskThread: (input: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: "auto-accept-edits";
    readonly workspaceStrategy: ThreadLaunchService.ThreadLaunchWorkspaceStrategy;
    readonly prompt: string;
    readonly outputSchema?: Readonly<Record<string, Schema.Json>> | undefined;
  }) => Effect.Effect<
    {
      readonly threadId: ThreadId;
      readonly runId?: string | undefined;
      readonly worktreePath: string | null;
      readonly branch: string | null;
    },
    NightshiftError
  >;
  readonly dispatchContinuationTurn: (input: {
    readonly threadId: ThreadId;
    readonly modelSelection: ModelSelection;
    readonly prompt: string;
  }) => Effect.Effect<{ readonly runId?: string | undefined }, NightshiftError>;
  readonly getThreadTurnSnapshot: (
    threadId: ThreadId,
    runId?: string,
  ) => Effect.Effect<NightTurnSnapshot, NightshiftError>;
  readonly interruptThread: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
}

export class NightExecutionPort extends Context.Service<
  NightExecutionPort,
  NightExecutionPortShape
>()("t3/nightshift/NightRunnerService/NightExecutionPort") {}

export interface NightRunnerRuntimeOptionsValue {
  readonly pollIntervalMs: number;
  readonly quotaPollIntervalMs: number;
  readonly checkpointIntervalMsOverride?: number | undefined;
  readonly enableSleepInhibitor: boolean;
  readonly wakeAtMsOverride?: number | undefined;
}

export class NightRunnerRuntimeOptions extends Context.Reference<NightRunnerRuntimeOptionsValue>(
  "t3/nightshift/NightRunnerService/NightRunnerRuntimeOptions",
  {
    defaultValue: () => ({
      pollIntervalMs: 3_000,
      quotaPollIntervalMs: 30_000,
      enableSleepInhibitor: true,
    }),
  },
) {}

export interface NightRunStopSignal {
  readonly isStopped: Effect.Effect<boolean>;
  readonly awaitStop: Effect.Effect<void>;
  readonly triggerStop: Effect.Effect<void>;
}

export const makeNightRunStopSignal: Effect.Effect<NightRunStopSignal> = Effect.gen(function* () {
  const stoppedRef = yield* Ref.make(false);
  const stopDeferred = yield* Deferred.make<void>();
  return {
    isStopped: Ref.get(stoppedRef),
    awaitStop: Deferred.await(stopDeferred),
    triggerStop: Ref.set(stoppedRef, true).pipe(
      Effect.andThen(Deferred.succeed(stopDeferred, undefined)),
      Effect.asVoid,
    ),
  };
});

export interface ExecuteNightRunInput {
  readonly run: NightshiftRun;
  readonly config: NightshiftConfig;
  readonly startInput: NightshiftStartRunInput;
  readonly stopSignal: NightRunStopSignal;
  readonly notifyChanged: Effect.Effect<void>;
}

export interface NightRunnerServiceShape {
  readonly executeRun: (input: ExecuteNightRunInput) => Effect.Effect<void>;
  readonly getRuntimeBlocks: Effect.Effect<ReadonlyMap<string, number>>;
}

export class NightRunnerService extends Context.Service<
  NightRunnerService,
  NightRunnerServiceShape
>()("t3/nightshift/NightRunnerService") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export function slotKey(
  slot: Pick<NightshiftProviderSlot, "providerInstanceId" | "model">,
): string {
  return `${slot.providerInstanceId}:${slot.model}`;
}

export function slotToModelSelection(slot: NightshiftProviderSlot): ModelSelection {
  const options: Array<ProviderOptionSelection> = [];
  if (slot.options !== undefined) {
    for (const [rawId, rawValue] of Object.entries(slot.options)) {
      const id = rawId.trim();
      if (id.length === 0) continue;
      if (typeof rawValue === "string") {
        const value = rawValue.trim();
        if (value.length > 0) {
          options.push({ id, value });
        }
      } else {
        options.push({ id, value: rawValue });
      }
    }
  }

  return {
    instanceId: slot.providerInstanceId,
    model: slot.model,
    ...(options.length > 0 ? { options } : {}),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
}

function formatIsoMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function deriveShortTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  const cleaned = firstLine.replace(/^#+\s*/u, "").trim();
  if (cleaned.length === 0) return "Nightshift task";
  if (cleaned.length <= 72) return cleaned;
  return `${cleaned.slice(0, 69).trimEnd()}...`;
}

function formatDateYmd(ms: number): string {
  return formatIsoMs(ms).slice(0, 10);
}

function sleepInterruptibly(ms: number, stopSignal: NightRunStopSignal): Effect.Effect<void> {
  if (ms <= 0) return Effect.void;
  return Effect.raceFirst(Effect.sleep(Duration.millis(ms)), stopSignal.awaitStop).pipe(
    Effect.asVoid,
  );
}

const AUTONOMOUS_USER_INPUT_FALLBACK =
  "User is asleep. Choose the safest, most pragmatic autonomous default and document the choice in NOTES.md.";

const APPROVAL_REQUEST_KINDS = new Set<string>([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

export type AutonomousRuntimeRequestResponse =
  | {
      readonly kind: "user_input";
      readonly answers: ProviderUserInputAnswers;
    }
  | {
      readonly kind: "approval";
      readonly decision: ProviderApprovalDecision;
      readonly feedback?: string | undefined;
    };

export function buildAutonomousRuntimeRequestResponse(
  request: OrchestrationV2RuntimeRequest,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): AutonomousRuntimeRequestResponse | null {
  if (request.status !== "pending" || request.responseCapability.type === "not_resumable") {
    return null;
  }

  if (request.kind === "user_input") {
    const item = turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === request.id,
    );
    const answers: Record<string, string | Array<string>> = {};
    if (item?.type === "user_input_request" && item.questions.length > 0) {
      for (const question of item.questions) {
        if (question.options.length > 0) {
          const preferred =
            question.options.find((option) => /\brecommended\b/iu.test(option.label)) ??
            question.options[0]!;
          const value = preferred.value ?? preferred.label;
          answers[question.id] = question.multiSelect ? [value] : value;
        } else {
          answers[question.id] = question.initialAnswer?.trim() || AUTONOMOUS_USER_INPUT_FALLBACK;
        }
      }
    } else {
      answers["default"] = AUTONOMOUS_USER_INPUT_FALLBACK;
    }
    return { kind: "user_input", answers };
  }

  if (!APPROVAL_REQUEST_KINDS.has(request.kind)) {
    return null;
  }

  const item = turnItems.find(
    (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
  );
  const approvalItem = item?.type === "approval_request" ? item : undefined;

  let declineReason: string | undefined;
  if (approvalItem?.pushHooks !== undefined) {
    declineReason = "Nightshift runs unattended and never pushes to git remotes.";
  } else if (request.kind === "command" && approvalItem?.prompt !== undefined) {
    const check = isCommandAllowedInNightshift(approvalItem.prompt);
    if (!check.allowed) {
      declineReason = check.reason;
    }
  }

  const supportsFeedback =
    request.responseCapability.type === "live" &&
    request.responseCapability.supportsFeedback === true;

  if (declineReason !== undefined) {
    return {
      kind: "approval",
      decision: "decline",
      ...(supportsFeedback ? { feedback: declineReason } : {}),
    };
  }

  const acceptDecision: ProviderApprovalDecision =
    approvalItem?.options !== undefined && approvalItem.options.length > 0
      ? (approvalItem.options.find((option) => option.decision === "accept")?.decision ??
        approvalItem.options.find((option) => option.decision.startsWith("accept"))?.decision ??
        "accept")
      : "accept";

  return {
    kind: "approval",
    decision: acceptDecision,
  };
}

export const liveExecutionPortLayer: Layer.Layer<
  NightExecutionPort,
  never,
  | ProviderRegistry.ProviderRegistry
  | ProjectService.ProjectService
  | ThreadLaunchService.ThreadLaunchService
  | Orchestrator.OrchestratorV2
  | SecureRandom.SecureRandom
> = Layer.effect(
  NightExecutionPort,
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const projectService = yield* ProjectService.ProjectService;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const random = yield* SecureRandom.SecureRandom;

    const nextUuid = random.uuidV4().pipe(Effect.orDie);

    const refreshProvider = Effect.fn("NightExecutionPort.refreshProvider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* providerRegistry
        .refreshUsageLimits(instanceId, { fresh: true })
        .pipe(Effect.ignoreCause);
      return yield* providerRegistry.getProviders;
    });

    const ensureProjectForPath = Effect.fn("NightExecutionPort.ensureProjectForPath")(function* (
      dirPath: string,
      title: string,
    ) {
      const existing = yield* projectService.getByWorkspaceRoot(dirPath).pipe(
        Effect.mapError(
          (cause) =>
            new NightshiftError({
              detail: `Could not resolve project for ${dirPath}: ${errorMessage(cause)}`,
            }),
        ),
      );
      if (Option.isSome(existing)) {
        return {
          id: existing.value.id,
          title: existing.value.title,
          workspaceRoot: existing.value.workspaceRoot,
        };
      }

      const uuid = yield* nextUuid;
      const { project } = yield* projectService
        .bootstrap({
          commandId: CommandId.make(`nightshift:project:${uuid}`),
          projectId: ProjectId.make(`nightshift-proj:${uuid}`),
          title: title.trim() || "Nightshift",
          workspaceRoot: dirPath,
          createWorkspaceRootIfMissing: true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new NightshiftError({
                detail: `Could not register project for ${dirPath}: ${errorMessage(cause)}`,
              }),
          ),
        );
      return {
        id: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
      };
    });

    const launchTaskThread: NightExecutionPortShape["launchTaskThread"] = Effect.fn(
      "NightExecutionPort.launchTaskThread",
    )(function* (input) {
      const uuid = yield* nextUuid;
      const messageId = MessageId.make(`nightshift:msg:${uuid}`);
      const launched = yield* threadLaunch
        .launch({
          commandId: CommandId.make(`nightshift:launch:${uuid}`),
          projectId: input.projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: input.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: input.workspaceStrategy,
          initialMessage: {
            messageId,
            text: input.prompt,
            attachments: [],
            ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
          },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new NightshiftError({
                detail: `Failed to launch Nightshift thread: ${errorMessage(cause)}`,
              }),
          ),
        );

      const matchingRun =
        launched.projection.runs.find((run) => run.userMessageId === messageId) ??
        launched.projection.runs.at(-1);

      return {
        threadId: launched.threadId,
        ...(matchingRun ? { runId: matchingRun.id } : {}),
        worktreePath: launched.projection.thread.worktreePath,
        branch: launched.projection.thread.branch,
      };
    });

    const dispatchContinuationTurn: NightExecutionPortShape["dispatchContinuationTurn"] = Effect.fn(
      "NightExecutionPort.dispatchContinuationTurn",
    )(function* (input) {
      const uuid = yield* nextUuid;
      const messageId = MessageId.make(`nightshift:msg:${uuid}`);
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`nightshift:continue:${uuid}`),
          threadId: input.threadId,
          messageId,
          text: input.prompt,
          attachments: [],
          modelSelection: input.modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new NightshiftError({
                detail: `Failed to dispatch Nightshift continuation turn: ${errorMessage(cause)}`,
              }),
          ),
        );

      const records = yield* orchestrator
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const matchingRun =
        records?.runs.find((run) => run.userMessageId === messageId) ?? records?.runs.at(-1);

      return matchingRun ? { runId: matchingRun.id } : {};
    });

    const getThreadTurnSnapshot = Effect.fn("NightExecutionPort.getThreadTurnSnapshot")(function* (
      threadId: ThreadId,
      runId?: string,
    ): Effect.fn.Return<NightTurnSnapshot, NightshiftError> {
      const projection = yield* orchestrator.getThreadProjection(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new NightshiftError({
              detail: `Failed to read thread projection ${threadId}: ${errorMessage(cause)}`,
            }),
        ),
      );

      for (const request of projection.runtimeRequests) {
        const response = buildAutonomousRuntimeRequestResponse(request, projection.turnItems);
        if (response === null) continue;
        const uuid = yield* nextUuid;
        yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`nightshift:respond:${uuid}`),
            threadId,
            requestId: request.id,
            ...(response.kind === "user_input"
              ? { answers: response.answers }
              : {
                  decision: response.decision,
                  ...(response.feedback !== undefined ? { feedback: response.feedback } : {}),
                }),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Nightshift auto-response to pending runtime request failed", {
                threadId,
                requestId: request.id,
                requestKind: request.kind,
                cause,
              }),
            ),
          );
      }

      const targetRun =
        (runId !== undefined
          ? projection.runs.find((candidate) => candidate.id === runId)
          : undefined) ??
        latestExecutedRun(projection.runs) ??
        projection.runs.at(-1);

      let status: NightTurnSnapshot["status"] = "running";
      if (targetRun !== undefined) {
        switch (targetRun.status) {
          case "completed":
            status = "completed";
            break;
          case "failed":
            status = "failed";
            break;
          case "interrupted":
            status = "interrupted";
            break;
          case "cancelled":
          case "rolled_back":
            status = "cancelled";
            break;
          default:
            status = "running";
            break;
        }
      }

      const failure =
        targetRun !== undefined ? latestRootProviderFailure(targetRun, projection.turnItems) : null;

      const assistantMessage =
        projection.messages.findLast(
          (message) =>
            message.role === "assistant" &&
            !message.streaming &&
            (targetRun === undefined || message.runId === targetRun.id),
        ) ??
        projection.messages.findLast(
          (message) => message.role === "assistant" && !message.streaming,
        );

      const isUsageLimitError = failure?.class === "usage_limit";
      const usageLimitResetAt =
        failure?.class === "usage_limit" && typeof failure.resetAt === "string"
          ? failure.resetAt
          : undefined;

      return {
        threadId,
        ...(targetRun !== undefined ? { runId: targetRun.id } : {}),
        worktreePath: projection.thread.worktreePath,
        branch: projection.thread.branch,
        status,
        ...(assistantMessage !== undefined ? { latestAssistantText: assistantMessage.text } : {}),
        ...(targetRun?.output !== undefined ? { structuredOutput: targetRun.output.value } : {}),
        ...(failure?.message !== undefined ? { errorMessage: failure.message } : {}),
        ...(usageLimitResetAt !== undefined ? { usageLimitResetAt } : {}),
        ...(isUsageLimitError ? { isUsageLimitError: true } : {}),
      };
    });

    const interruptThread = Effect.fn("NightExecutionPort.interruptThread")(function* (
      threadId: ThreadId,
      reason: string,
    ) {
      const uuid = yield* nextUuid;
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`nightshift:stop:${uuid}`),
          threadId,
          reason,
        })
        .pipe(Effect.ignore);
    });

    return NightExecutionPort.of({
      listProviders: providerRegistry.getProviders,
      refreshProvider,
      streamProviderChanges: providerRegistry.streamChanges,
      listProjects: projectService.listShells().pipe(
        Effect.map((shells) =>
          shells.map((shell) => ({
            id: shell.id,
            title: shell.title,
            workspaceRoot: shell.workspaceRoot,
          })),
        ),
        Effect.orElseSucceed((): ReadonlyArray<NightProjectSummary> => []),
      ),
      ensureProjectForPath,
      launchTaskThread,
      dispatchContinuationTurn,
      getThreadTurnSnapshot,
      interruptThread,
    });
  }),
);

interface PlannedTask {
  readonly title: string;
  readonly kind: NightshiftTaskKind;
  readonly projectId?: ProjectId | undefined;
  readonly why: string;
  readonly brief: string;
  readonly skipGrill: boolean;
  readonly sources?: ReadonlyArray<string> | undefined;
  readonly locations?: ReadonlyArray<string> | undefined;
  readonly repoPath?: string | undefined;
  readonly fingerprint: string;
}

interface MutableTaskRuntimeState {
  task: NightshiftTask;
  readonly skipGrill: boolean;
  grillDone: boolean;
  continuing: boolean;
  pausedForNight: boolean;
  lastProviderInstanceId?: ProviderInstanceId | undefined;
  nextPreferredSlot?: NightshiftProviderSlot | undefined;
  handoffLoggedForNextTurn: boolean;
  readonly fingerprint: string;
  readonly sources?: ReadonlyArray<string> | undefined;
  readonly locations?: ReadonlyArray<string> | undefined;
  readonly repoPath?: string | undefined;
}

type TurnMonitorOutcome =
  | {
      readonly outcome: "completed";
      readonly snapshot: NightTurnSnapshot;
    }
  | {
      readonly outcome: "limit_hit";
      readonly resetsAtMs?: number | undefined;
      readonly reason: string;
    }
  | {
      readonly outcome: "reserved";
      readonly resetsAtMs?: number | undefined;
      readonly reason: string;
    }
  | {
      readonly outcome: "reclaim";
      readonly reclaimSlot: NightshiftProviderSlot;
    }
  | {
      readonly outcome: "timeout";
      readonly reason: string;
    }
  | {
      readonly outcome: "wake_reached";
    }
  | {
      readonly outcome: "stopped";
    }
  | {
      readonly outcome: "failed";
      readonly message: string;
    };

function buildDryRunReport(input: {
  readonly run: NightshiftRun;
  readonly pins: ReadonlyArray<{ readonly prompt: string; readonly kind: NightshiftTaskKind }>;
  readonly ideas: ReadonlyArray<NightshiftIdeaCandidate>;
}): string {
  const base = buildMorningReportMarkdown(input.run);
  const lines: Array<string> = [base.trimEnd(), "", "## Dry Run Preview"];

  if (input.pins.length > 0) {
    lines.push("", "### Pending Pins", "");
    for (const [index, pin] of input.pins.entries()) {
      lines.push(`${index + 1}. [\`${pin.kind}\`] ${pin.prompt}`);
    }
  }

  lines.push("", "### Top Mined Candidates", "");
  if (input.ideas.length === 0) {
    lines.push("No candidate ideas were discovered from configured sources.");
  } else {
    for (const [index, idea] of input.ideas.slice(0, 10).entries()) {
      lines.push(
        `${index + 1}. **${idea.title}** (\`${idea.kindHint}\`, score: ${idea.score.toFixed(1)}, sources: ${idea.sources.join(", ")})`,
      );
      if (idea.summary.trim().length > 0) {
        lines.push(`   ${idea.summary.trim()}`);
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function getHigherPrioritySlotsToRefresh(
  config: NightshiftConfig,
  currentSlot: NightshiftProviderSlot,
  runtimeBlocks: ReadonlyMap<string, number>,
  nowMs: number,
): ReadonlyArray<NightshiftProviderSlot> {
  if (config.dispatchMode !== "waterfall") return [];
  const currentIndex = config.providerPool.findIndex(
    (entry) =>
      entry.providerInstanceId === currentSlot.providerInstanceId &&
      entry.model === currentSlot.model,
  );
  if (currentIndex <= 0) return [];

  const result: Array<NightshiftProviderSlot> = [];
  for (let i = 0; i < currentIndex; i += 1) {
    const candidate = config.providerPool[i];
    if (!candidate || !candidate.enabled) continue;
    const blockUntil = runtimeBlocks.get(slotKey(candidate));
    if (blockUntil !== undefined && blockUntil > nowMs) continue;
    result.push(candidate);
  }
  return result;
}

export const layer: Layer.Layer<
  NightRunnerService,
  never,
  | NightshiftRepository
  | IdeaMiner
  | NightExecutionPort
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
> = Layer.effect(
  NightRunnerService,
  Effect.gen(function* () {
    const repo = yield* NightshiftRepository;
    const ideaMiner = yield* IdeaMiner;
    const port = yield* NightExecutionPort;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const nextUuid = random.uuidV4().pipe(Effect.orDie);

    const runtimeBlocksRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());

    const setRuntimeBlock = (key: string, untilMs: number) =>
      Ref.update(runtimeBlocksRef, (prev) => {
        const next = new Map(prev);
        next.set(key, untilMs);
        return next;
      });

    const pruneExpiredRuntimeBlocks = (nowMs: number) =>
      Ref.updateAndGet(runtimeBlocksRef, (prev) => {
        let changed = false;
        const next = new Map<string, number>();
        for (const [key, untilMs] of prev) {
          if (untilMs > nowMs) {
            next.set(key, untilMs);
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });

    const clearRuntimeBlocks = Ref.set(runtimeBlocksRef, new Map());

    const executeRun: NightRunnerServiceShape["executeRun"] = (input) =>
      Effect.scoped(
        Effect.gen(function* () {
          const runtimeOptions = yield* NightRunnerRuntimeOptions;
          const { run, config, startInput, stopSignal, notifyChanged } = input;
          const runId = run.id;

          const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

          const refreshReport = Effect.gen(function* () {
            const hydrated = yield* repo.getRun(runId);
            if (!hydrated) return;
            const reportMarkdown = buildMorningReportMarkdown(hydrated);
            yield* repo.updateRun({ id: runId, reportMarkdown });
            yield* notifyChanged;
          });

          const recordEvent = Effect.fn("NightRunnerService.recordEvent")(function* (event: {
            readonly taskId?: string | undefined;
            readonly kind: Parameters<typeof repo.appendEvent>[0]["kind"];
            readonly providerInstanceId?: ProviderInstanceId | undefined;
            readonly message: string;
          }) {
            const ts = yield* nowIso;
            yield* repo.appendEvent({
              runId,
              ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
              ts,
              kind: event.kind,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              message: event.message,
            });
          });

          yield* clearRuntimeBlocks;

          if (runtimeOptions.enableSleepInhibitor) {
            yield* acquireNightSleepInhibitor("Nightshift overnight run").pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            );
          }

          const startedAtMs = parseIsoMs(run.startedAt) ?? (yield* Clock.currentTimeMillis);
          const wakeAtMs =
            runtimeOptions.wakeAtMsOverride ??
            parseIsoMs(run.wakeAt) ??
            computeNextTimeOfDayMs(startInput.wakeTime ?? config.wakeTime, startedAtMs);

          const dateStr = formatDateYmd(startedAtMs);
          const resolvedGreenfieldRoot = expandTilde(config.greenfieldRoot);

          const safeCheckpointTask = Effect.fn("NightRunnerService.safeCheckpointTask")(function* (
            taskState: MutableTaskRuntimeState,
            message: string,
            appendNote?: string,
          ) {
            const repoPath = taskState.task.worktreePath;
            if (!repoPath) return;

            const checkpointResult = yield* Effect.tryPromise({
              try: () =>
                checkpointTaskRepo({
                  repoPath,
                  message,
                  ...(appendNote !== undefined ? { appendNote } : {}),
                }),
              catch: (cause) =>
                new NightshiftError({ detail: `Checkpoint failed: ${errorMessage(cause)}` }),
            }).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Nightshift checkpoint failed", {
                  taskId: taskState.task.id,
                  repoPath,
                  cause,
                }),
              ),
              Effect.orElseSucceed(() => null),
            );

            const artifacts = yield* Effect.tryPromise({
              try: () => readTaskArtifacts(repoPath),
              catch: (cause) =>
                new NightshiftError({ detail: `Read artifacts failed: ${errorMessage(cause)}` }),
            }).pipe(Effect.orElseSucceed(() => ({})));

            const updatedAt = yield* nowIso;
            const filesChanged = checkpointResult?.filesChanged ?? taskState.task.filesChanged;
            const insertions = checkpointResult?.insertions ?? taskState.task.insertions;
            const deletions = checkpointResult?.deletions ?? taskState.task.deletions;
            const specMarkdown =
              "specMarkdown" in artifacts && artifacts.specMarkdown !== undefined
                ? artifacts.specMarkdown
                : taskState.task.specMarkdown;
            const doneMarkdown =
              "doneMarkdown" in artifacts && artifacts.doneMarkdown !== undefined
                ? artifacts.doneMarkdown
                : taskState.task.doneMarkdown;

            yield* repo.updateTask({
              id: taskState.task.id,
              filesChanged,
              insertions,
              deletions,
              ...(specMarkdown !== undefined ? { specMarkdown } : {}),
              ...(doneMarkdown !== undefined ? { doneMarkdown } : {}),
              updatedAt,
            });

            taskState.task = {
              ...taskState.task,
              filesChanged,
              insertions,
              deletions,
              ...(specMarkdown !== undefined ? { specMarkdown } : {}),
              ...(doneMarkdown !== undefined ? { doneMarkdown } : {}),
              updatedAt,
            };

            if (checkpointResult?.committed) {
              yield* recordEvent({
                taskId: taskState.task.id,
                kind: "checkpoint",
                providerInstanceId: taskState.task.currentProviderInstanceId,
                message: `${message} (${filesChanged} files, +${insertions} / -${deletions})`,
              });
            }
          });

          const waitForTurnOrMonitor = Effect.fn("NightRunnerService.waitForTurnOrMonitor")(
            function* (args: {
              readonly threadId: ThreadId;
              readonly runId?: string | undefined;
              readonly slot: NightshiftProviderSlot;
              readonly taskState?: MutableTaskRuntimeState | undefined;
            }): Effect.fn.Return<TurnMonitorOutcome> {
              const turnStartedAtMs = yield* Clock.currentTimeMillis;
              const maxRunMs = config.maxRunMinutes * 60_000;
              const checkpointIntervalMs =
                runtimeOptions.checkpointIntervalMsOverride ??
                config.checkpointIntervalMinutes * 60_000;
              const pollIntervalMs = Math.max(1, runtimeOptions.pollIntervalMs);
              const quotaPollIntervalMs = Math.max(1, runtimeOptions.quotaPollIntervalMs);

              let lastCheckpointMs = turnStartedAtMs;
              let lastQuotaPollMs = turnStartedAtMs;

              while (true) {
                if (yield* stopSignal.isStopped) {
                  yield* port.interruptThread(args.threadId, "Nightshift stopped by user");
                  if (args.taskState) {
                    yield* safeCheckpointTask(
                      args.taskState,
                      "nightshift: stop checkpoint",
                      "Paused because Nightshift was stopped by user.",
                    );
                  }
                  return { outcome: "stopped" } as const;
                }

                const nowMs = yield* Clock.currentTimeMillis;
                if (nowMs >= wakeAtMs) {
                  yield* port.interruptThread(args.threadId, "Nightshift wake time reached");
                  if (args.taskState) {
                    yield* safeCheckpointTask(
                      args.taskState,
                      "nightshift: wake checkpoint",
                      "Paused because Nightshift reached the configured wake time.",
                    );
                  }
                  return { outcome: "wake_reached" } as const;
                }

                if (nowMs - turnStartedAtMs >= maxRunMs) {
                  yield* port.interruptThread(args.threadId, "Nightshift maxRunMinutes reached");
                  if (args.taskState) {
                    yield* safeCheckpointTask(
                      args.taskState,
                      "nightshift: timeout checkpoint",
                      `Paused after reaching maxRunMinutes (${config.maxRunMinutes}m).`,
                    );
                  }
                  return {
                    outcome: "timeout",
                    reason: `Turn reached maxRunMinutes limit (${config.maxRunMinutes}m)`,
                  } as const;
                }

                const snapshotResult = yield* port
                  .getThreadTurnSnapshot(args.threadId, args.runId)
                  .pipe(Effect.result);

                if (Result.isFailure(snapshotResult)) {
                  return {
                    outcome: "failed",
                    message: errorMessage(snapshotResult.failure),
                  } as const;
                }

                const snapshot = snapshotResult.success;

                if (
                  args.taskState &&
                  snapshot.worktreePath !== null &&
                  snapshot.worktreePath !== args.taskState.task.worktreePath
                ) {
                  const updatedAt = yield* nowIso;
                  yield* repo.updateTask({
                    id: args.taskState.task.id,
                    worktreePath: snapshot.worktreePath,
                    ...(snapshot.branch !== null ? { branch: snapshot.branch } : {}),
                    updatedAt,
                  });
                  args.taskState.task = {
                    ...args.taskState.task,
                    worktreePath: snapshot.worktreePath,
                    ...(snapshot.branch !== null ? { branch: snapshot.branch } : {}),
                    updatedAt,
                  };
                }

                if (snapshot.status === "completed") {
                  if (args.taskState) {
                    yield* safeCheckpointTask(args.taskState, "nightshift: turn completed");
                  }
                  return { outcome: "completed", snapshot } as const;
                }

                if (snapshot.status === "failed") {
                  const errText = snapshot.errorMessage ?? "Provider turn failed";
                  const detected = detectRateLimitMessage(errText, nowMs);
                  if (snapshot.isUsageLimitError || detected.hit) {
                    const resetsAtMs =
                      parseIsoMs(snapshot.usageLimitResetAt) ?? detected.resetsAtMs;
                    if (args.taskState) {
                      yield* safeCheckpointTask(
                        args.taskState,
                        "nightshift: rate-limit checkpoint",
                        `Paused after ${args.slot.providerInstanceId} (${args.slot.model}) hit usage limit: ${errText}`,
                      );
                    }
                    return {
                      outcome: "limit_hit",
                      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
                      reason: errText,
                    } as const;
                  }

                  if (args.taskState) {
                    yield* safeCheckpointTask(
                      args.taskState,
                      "nightshift: failure checkpoint",
                      `Turn failed on ${args.slot.providerInstanceId}: ${errText}`,
                    );
                  }
                  return { outcome: "failed", message: errText } as const;
                }

                if (snapshot.status === "interrupted" || snapshot.status === "cancelled") {
                  if (yield* stopSignal.isStopped) {
                    return { outcome: "stopped" } as const;
                  }
                  if (args.taskState) {
                    yield* safeCheckpointTask(
                      args.taskState,
                      "nightshift: interrupted checkpoint",
                      "Turn was interrupted externally.",
                    );
                  }
                  return { outcome: "failed", message: `Turn ${snapshot.status}` } as const;
                }

                if (args.taskState && nowMs - lastCheckpointMs >= checkpointIntervalMs) {
                  lastCheckpointMs = nowMs;
                  yield* safeCheckpointTask(args.taskState, "nightshift: periodic checkpoint");
                  yield* refreshReport;
                }

                if (nowMs - lastQuotaPollMs >= quotaPollIntervalMs) {
                  lastQuotaPollMs = nowMs;
                  const runtimeBlocks = yield* pruneExpiredRuntimeBlocks(nowMs);

                  let providers = yield* port.refreshProvider(args.slot.providerInstanceId);
                  const higherSlots = getHigherPrioritySlotsToRefresh(
                    config,
                    args.slot,
                    runtimeBlocks,
                    nowMs,
                  );
                  const refreshedIds = new Set<string>([args.slot.providerInstanceId]);
                  for (const higher of higherSlots) {
                    if (refreshedIds.has(higher.providerInstanceId)) continue;
                    refreshedIds.add(higher.providerInstanceId);
                    providers = yield* port.refreshProvider(higher.providerInstanceId);
                  }

                  const statuses = evaluateAllProviderQuotas({
                    config,
                    providers,
                    nowMs,
                    wakeAtMs,
                    runtimeBlocks,
                  });

                  const currentStatus = statuses.find(
                    (status) =>
                      status.providerInstanceId === args.slot.providerInstanceId &&
                      status.model === args.slot.model,
                  );

                  if (currentStatus && currentStatus.eligibility !== "eligible") {
                    yield* port.interruptThread(
                      args.threadId,
                      `Nightshift quota guard: ${currentStatus.reason}`,
                    );
                    const resetsAtMs = parseIsoMs(currentStatus.nextEligibleAt);
                    if (args.taskState) {
                      yield* safeCheckpointTask(
                        args.taskState,
                        "nightshift: quota-guard checkpoint",
                        `Paused on ${args.slot.providerInstanceId} (${args.slot.model}): ${currentStatus.reason}`,
                      );
                    }
                    if (currentStatus.eligibility === "reserved") {
                      return {
                        outcome: "reserved",
                        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
                        reason: currentStatus.reason,
                      } as const;
                    }
                    return {
                      outcome: "limit_hit",
                      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
                      reason: currentStatus.reason,
                    } as const;
                  }

                  const reclaimSlot = findHigherPriorityReclaimSlot({
                    config,
                    statuses,
                    currentProviderInstanceId: args.slot.providerInstanceId,
                  });

                  if (reclaimSlot !== null) {
                    yield* port.interruptThread(
                      args.threadId,
                      `Nightshift reclaiming higher-priority provider ${reclaimSlot.providerInstanceId}`,
                    );
                    if (args.taskState) {
                      yield* safeCheckpointTask(
                        args.taskState,
                        "nightshift: waterfall reclaim checkpoint",
                        `Handing back from ${args.slot.providerInstanceId} to reclaimed higher-priority provider ${reclaimSlot.providerInstanceId} (${reclaimSlot.model}).`,
                      );
                    }
                    return { outcome: "reclaim", reclaimSlot } as const;
                  }
                }

                yield* sleepInterruptibly(pollIntervalMs, stopSignal);
              }
            },
          );

          // Phase 1: Mine candidate ideas and load pending pins.
          const projects = yield* port.listProjects;
          const dismissedFingerprints = yield* repo.listDismissedFingerprints;
          const historyEntries = yield* repo.listHistory(200);
          const historyTexts = historyEntries.map((entry) => `${entry.title} ${entry.brief}`);
          const historyTitles = historyEntries.map((entry) => entry.title);

          const mined = yield* ideaMiner.mine({
            config,
            projects: projects.map((project) => ({
              id: project.id,
              workspaceRoot: project.workspaceRoot,
            })),
            dismissedFingerprints,
            historyTexts,
          });
          const pendingPins = yield* repo.listPins(false);

          yield* recordEvent({
            kind: "mined",
            message: `Mined ${mined.ideas.length} candidate idea(s) and found ${pendingPins.length} pending pin(s)`,
          });
          yield* refreshReport;

          if (startInput.dryRun) {
            const endedAt = yield* nowIso;
            yield* recordEvent({
              kind: "run_completed",
              message: "Dry run completed without launching agents",
            });
            const hydrated = yield* repo.getRun(runId);
            const reportMarkdown = hydrated
              ? buildDryRunReport({
                  run: { ...hydrated, status: "completed", endedAt },
                  pins: pendingPins,
                  ideas: mined.ideas,
                })
              : "";
            yield* repo.updateRun({
              id: runId,
              status: "completed",
              endedAt,
              reportMarkdown,
            });
            yield* notifyChanged;
            return;
          }

          if (pendingPins.length > 0) {
            yield* repo.markPinsConsumed(
              pendingPins.map((pin) => pin.id),
              runId,
            );
          }

          // Phase 2: Pick tasks (start prompt -> pending pins -> AI picker / top ranked fallback).
          const planned: Array<PlannedTask> = [];

          if (startInput.prompt && startInput.prompt.trim().length > 0) {
            const promptText = startInput.prompt.trim();
            planned.push({
              title: deriveShortTitle(promptText),
              kind: "build",
              why: "Requested directly when starting Night Mode",
              brief: promptText,
              skipGrill: false,
              fingerprint: fingerprintIdea(promptText),
            });
          }

          for (const pin of pendingPins) {
            planned.push({
              title: deriveShortTitle(pin.prompt),
              kind: pin.kind,
              ...(pin.projectId !== undefined ? { projectId: pin.projectId } : {}),
              why: "Pinned by user for tonight",
              brief: pin.prompt,
              skipGrill: pin.skipGrill,
              fingerprint: fingerprintIdea(pin.prompt),
            });
          }

          const neededFromPicker = Math.min(
            Math.max(0, config.firstPick - planned.length),
            Math.max(0, config.maxTasksPerNight - planned.length),
          );

          if (neededFromPicker > 0 && mined.ideas.length > 0 && !(yield* stopSignal.isStopped)) {
            const nowMs = yield* Clock.currentTimeMillis;
            const providers = yield* port.listProviders;
            const runtimeBlocks = yield* pruneExpiredRuntimeBlocks(nowMs);
            const statuses = evaluateAllProviderQuotas({
              config,
              providers,
              nowMs,
              wakeAtMs,
              runtimeBlocks,
            });
            const pickerSlot = selectPickerProvider(config, statuses);
            const allowedProjects = projects
              .filter((project) => config.allowedProjectIds.includes(project.id))
              .map((project) => ({
                id: project.id,
                name: project.title,
                workspaceRoot: project.workspaceRoot,
              }));

            let pickerTasks: ReadonlyArray<PlannedTask> = [];

            if (pickerSlot !== null) {
              const candidatePool = mined.ideas.slice(0, 30);
              const candidateById = new Map(
                candidatePool.map((candidate) => [candidate.id, candidate]),
              );
              const pickerPrompt = buildPickerPrompt({
                candidates: candidatePool,
                count: neededFromPicker,
                alreadyPickedTitles: planned.map((item) => item.title),
                historyTitles,
                allowedProjects,
              });

              const pickerProjectResult = yield* port
                .ensureProjectForPath(resolvedGreenfieldRoot, "Nightshift")
                .pipe(Effect.result);

              if (Result.isSuccess(pickerProjectResult)) {
                const launchResult = yield* port
                  .launchTaskThread({
                    projectId: pickerProjectResult.success.id,
                    title: `[Nightshift] Picker ${dateStr}`,
                    modelSelection: slotToModelSelection(pickerSlot),
                    runtimeMode: "auto-accept-edits",
                    workspaceStrategy: { type: "root" },
                    prompt: pickerPrompt,
                    outputSchema: PICKER_OUTPUT_SCHEMA as unknown as Readonly<
                      Record<string, Schema.Json>
                    >,
                  })
                  .pipe(Effect.result);

                if (Result.isSuccess(launchResult)) {
                  const outcome = yield* waitForTurnOrMonitor({
                    threadId: launchResult.success.threadId,
                    runId: launchResult.success.runId,
                    slot: pickerSlot,
                  });

                  if (outcome.outcome === "completed") {
                    const rawText =
                      outcome.snapshot.structuredOutput !== undefined
                        ? encodeUnknownJson(outcome.snapshot.structuredOutput)
                        : (outcome.snapshot.latestAssistantText ?? "");
                    const parsed = parsePickerResponse(rawText);
                    pickerTasks = parsed.slice(0, neededFromPicker).map((picked) => {
                      const matched = picked.candidateIds
                        .map((id) => candidateById.get(id))
                        .filter((entry): entry is NightshiftIdeaCandidate => entry !== undefined);
                      const sources = [...new Set(matched.flatMap((entry) => entry.sources))];
                      const locations = [...new Set(matched.flatMap((entry) => entry.locations))];
                      const repoPath = matched.find((entry) => entry.repoPath)?.repoPath;
                      return {
                        title: picked.title,
                        kind: picked.kind,
                        ...(picked.projectId !== undefined
                          ? { projectId: picked.projectId as ProjectId }
                          : {}),
                        why: picked.why || "Selected by Nightshift picker",
                        brief: picked.brief || picked.title,
                        skipGrill: false,
                        ...(sources.length > 0 ? { sources } : {}),
                        ...(locations.length > 0 ? { locations } : {}),
                        ...(repoPath !== undefined ? { repoPath } : {}),
                        fingerprint: fingerprintIdea(`${picked.title} ${picked.brief}`),
                      };
                    });
                  } else if (outcome.outcome === "limit_hit" || outcome.outcome === "reserved") {
                    const currentMs = yield* Clock.currentTimeMillis;
                    const blockUntilMs =
                      outcome.resetsAtMs ?? currentMs + config.retryMinutes * 60_000;
                    yield* setRuntimeBlock(slotKey(pickerSlot), blockUntilMs);
                    yield* recordEvent({
                      kind: "limit_hit",
                      providerInstanceId: pickerSlot.providerInstanceId,
                      message: `Picker hit quota limit on ${pickerSlot.providerInstanceId} (${pickerSlot.model}): ${outcome.reason}`,
                    });
                  }
                }
              }
            }

            if (pickerTasks.length === 0) {
              const existingFingerprints = new Set(planned.map((item) => item.fingerprint));
              const fallback: Array<PlannedTask> = [];
              for (const idea of mined.ideas) {
                if (fallback.length >= neededFromPicker) break;
                if (existingFingerprints.has(idea.fingerprint)) continue;
                existingFingerprints.add(idea.fingerprint);
                const allowFix =
                  idea.kindHint === "fix" &&
                  idea.projectId !== undefined &&
                  config.allowedProjectIds.includes(idea.projectId);
                const kind: NightshiftTaskKind =
                  idea.kindHint === "fix" && !allowFix ? "build" : idea.kindHint;
                fallback.push({
                  title: idea.title,
                  kind,
                  ...(allowFix && idea.projectId !== undefined
                    ? { projectId: idea.projectId }
                    : {}),
                  why: `Top ranked candidate from ${idea.sources.join(", ")} (score ${idea.score.toFixed(1)})`,
                  brief: idea.summary || idea.title,
                  skipGrill: false,
                  sources: idea.sources,
                  locations: idea.locations,
                  ...(idea.repoPath !== undefined ? { repoPath: idea.repoPath } : {}),
                  fingerprint: idea.fingerprint,
                });
              }
              pickerTasks = fallback;
            }

            planned.push(...pickerTasks);
          }

          // Enforce allowlist safety rules and persist accepted tasks.
          const projectsById = new Map(projects.map((project) => [project.id, project]));
          const existingSlugs = new Set<string>();
          const taskStates: Array<MutableTaskRuntimeState> = [];

          for (const candidate of planned.slice(0, config.maxTasksPerNight)) {
            if (candidate.kind === "fix") {
              const targetProject =
                candidate.projectId !== undefined
                  ? projectsById.get(candidate.projectId)
                  : undefined;
              const decision = validateTaskWorkspace({
                kind: "fix",
                projectId: candidate.projectId,
                allowedProjectIds: config.allowedProjectIds,
                taskRoot: targetProject?.workspaceRoot ?? "",
                greenfieldRoot: resolvedGreenfieldRoot,
              });
              if (!decision.allowed || targetProject === undefined) {
                yield* recordEvent({
                  kind: "safety_blocked",
                  message: `Blocked fix task "${candidate.title}": ${decision.reason ?? "target project is not registered or not allowlisted"}`,
                });
                continue;
              }
            }

            const safeProjectId =
              candidate.kind === "fix"
                ? candidate.projectId
                : candidate.projectId !== undefined &&
                    config.allowedProjectIds.includes(candidate.projectId)
                  ? candidate.projectId
                  : undefined;

            const slug = slugifyTaskTitle(candidate.title, existingSlugs);
            existingSlugs.add(slug);
            const ts = yield* nowIso;
            const taskUuid = yield* nextUuid;
            const task: NightshiftTask = {
              id: `ntask:${taskUuid}`,
              runId,
              title: candidate.title,
              slug,
              kind: candidate.kind,
              brief: candidate.brief,
              why: candidate.why,
              ...(safeProjectId !== undefined ? { projectId: safeProjectId } : {}),
              phase: "queued",
              handoffCount: 0,
              filesChanged: 0,
              insertions: 0,
              deletions: 0,
              createdAt: ts,
              updatedAt: ts,
            };

            yield* repo.createTask(task);
            yield* recordEvent({
              taskId: task.id,
              kind: "picked",
              message: `Queued ${task.kind} task "${task.title}" (${task.why})`,
            });
            taskStates.push({
              task,
              skipGrill: candidate.skipGrill,
              grillDone: candidate.skipGrill,
              continuing: false,
              pausedForNight: false,
              handoffLoggedForNextTurn: false,
              fingerprint: candidate.fingerprint,
              sources: candidate.sources,
              locations: candidate.locations,
              repoPath: candidate.repoPath,
            });
          }

          yield* refreshReport;

          // Phase 3: Grill -> Build -> Failover -> Reclaim loop.
          const activeCountByProvider = new Map<string, number>();

          const adjustActiveCount = (slot: NightshiftProviderSlot, delta: number) => {
            const key = slotKey(slot);
            const next = Math.max(0, (activeCountByProvider.get(key) ?? 0) + delta);
            if (next === 0) {
              activeCountByProvider.delete(key);
            } else {
              activeCountByProvider.set(key, next);
            }
          };

          const runTaskStep = Effect.fn("NightRunnerService.runTaskStep")(function* (
            taskState: MutableTaskRuntimeState,
            slot: NightshiftProviderSlot,
          ): Effect.fn.Return<"continue" | "stop_night"> {
            const targetPhase = taskState.grillDone ? ("building" as const) : ("grilling" as const);
            const existingThreadId = taskState.task.threadId;

            let launchProjectId: ProjectId | undefined;
            let launchWorkspaceStrategy:
              | ThreadLaunchService.ThreadLaunchWorkspaceStrategy
              | undefined;
            let taskMarkdownText: string | undefined;

            if (existingThreadId === undefined) {
              if (taskState.task.kind === "fix") {
                const targetProject =
                  taskState.task.projectId !== undefined
                    ? projectsById.get(taskState.task.projectId)
                    : undefined;
                const safetyDecision = validateTaskWorkspace({
                  kind: "fix",
                  projectId: taskState.task.projectId,
                  allowedProjectIds: config.allowedProjectIds,
                  taskRoot: targetProject?.workspaceRoot ?? "",
                  greenfieldRoot: resolvedGreenfieldRoot,
                });
                if (!safetyDecision.allowed || targetProject === undefined) {
                  const updatedAt = yield* nowIso;
                  const reason =
                    safetyDecision.reason ??
                    "Blocked workspace: fix target project is not allowlisted";
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "failed",
                    statusMessage: reason,
                    updatedAt,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "failed",
                    statusMessage: reason,
                    updatedAt,
                  };
                  yield* recordEvent({
                    taskId: taskState.task.id,
                    kind: "safety_blocked",
                    message: reason,
                  });
                  yield* refreshReport;
                  return "continue" as const;
                }

                const branch = `nightshift/${dateStr}-${taskState.task.slug}`;
                launchProjectId = targetProject.id;
                launchWorkspaceStrategy = {
                  type: "worktree",
                  baseRef: "HEAD",
                  branch,
                };
                taskMarkdownText = buildTaskMarkdown({
                  title: taskState.task.title,
                  kind: taskState.task.kind,
                  why: taskState.task.why,
                  brief: taskState.task.brief,
                  sources: taskState.sources,
                  locations: taskState.locations,
                  repoPath: targetProject.workspaceRoot,
                });
              } else {
                taskMarkdownText = buildTaskMarkdown({
                  title: taskState.task.title,
                  kind: taskState.task.kind,
                  why: taskState.task.why,
                  brief: taskState.task.brief,
                  sources: taskState.sources,
                  locations: taskState.locations,
                  repoPath: taskState.repoPath,
                });

                const initialized = yield* Effect.tryPromise({
                  try: () =>
                    initGreenfieldTaskDir({
                      greenfieldRoot: config.greenfieldRoot,
                      dateStr,
                      slug: taskState.task.slug,
                      taskMarkdown: taskMarkdownText!,
                    }),
                  catch: (cause) =>
                    new NightshiftError({
                      detail: `Failed to initialize greenfield folder: ${errorMessage(cause)}`,
                    }),
                }).pipe(Effect.result);

                if (Result.isFailure(initialized)) {
                  const updatedAt = yield* nowIso;
                  const msg = `Failed to initialize greenfield folder: ${errorMessage(initialized.failure)}`;
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  };
                  yield* recordEvent({
                    taskId: taskState.task.id,
                    kind: "task_failed",
                    message: msg,
                  });
                  yield* refreshReport;
                  return "continue" as const;
                }

                const safetyDecision = validateTaskWorkspace({
                  kind: taskState.task.kind,
                  allowedProjectIds: config.allowedProjectIds,
                  taskRoot: initialized.success.dirPath,
                  greenfieldRoot: resolvedGreenfieldRoot,
                });
                if (!safetyDecision.allowed) {
                  const updatedAt = yield* nowIso;
                  const msg = safetyDecision.reason ?? "Blocked greenfield workspace";
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  };
                  yield* recordEvent({
                    taskId: taskState.task.id,
                    kind: "safety_blocked",
                    message: msg,
                  });
                  yield* refreshReport;
                  return "continue" as const;
                }

                const ensuredProject = yield* port
                  .ensureProjectForPath(initialized.success.dirPath, taskState.task.title)
                  .pipe(Effect.result);
                if (Result.isFailure(ensuredProject)) {
                  const updatedAt = yield* nowIso;
                  const msg = errorMessage(ensuredProject.failure);
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "failed",
                    statusMessage: msg,
                    updatedAt,
                  };
                  yield* recordEvent({
                    taskId: taskState.task.id,
                    kind: "task_failed",
                    message: msg,
                  });
                  yield* refreshReport;
                  return "continue" as const;
                }

                launchProjectId = ensuredProject.success.id;
                launchWorkspaceStrategy = { type: "root" };

                const updatedAt = yield* nowIso;
                yield* repo.updateTask({
                  id: taskState.task.id,
                  worktreePath: initialized.success.dirPath,
                  branch: initialized.success.branch,
                  updatedAt,
                });
                taskState.task = {
                  ...taskState.task,
                  worktreePath: initialized.success.dirPath,
                  branch: initialized.success.branch,
                  updatedAt,
                };
              }
            }

            // If resuming on a different provider after waiting_reset (where handoff wasn't logged yet).
            if (
              existingThreadId !== undefined &&
              taskState.lastProviderInstanceId !== undefined &&
              taskState.lastProviderInstanceId !== slot.providerInstanceId &&
              !taskState.handoffLoggedForNextTurn
            ) {
              const updatedAt = yield* nowIso;
              const nextHandoffCount = taskState.task.handoffCount + 1;
              yield* repo.updateTask({
                id: taskState.task.id,
                handoffCount: nextHandoffCount,
                updatedAt,
              });
              taskState.task = {
                ...taskState.task,
                handoffCount: nextHandoffCount,
                updatedAt,
              };
              yield* recordEvent({
                taskId: taskState.task.id,
                kind: "handoff",
                providerInstanceId: slot.providerInstanceId,
                message: `Handed off from ${taskState.lastProviderInstanceId} to ${slot.providerInstanceId} (${slot.model}) on same thread`,
              });
            }
            taskState.handoffLoggedForNextTurn = false;
            taskState.nextPreferredSlot = undefined;

            const basePrompt =
              targetPhase === "grilling"
                ? buildGrillPrompt({ title: taskState.task.title, kind: taskState.task.kind })
                : buildBuildPrompt({
                    title: taskState.task.title,
                    kind: taskState.task.kind,
                    continuing: taskState.continuing,
                    handoffFromProvider:
                      taskState.lastProviderInstanceId !== undefined &&
                      taskState.lastProviderInstanceId !== slot.providerInstanceId
                        ? taskState.lastProviderInstanceId
                        : undefined,
                  });

            const prompt =
              existingThreadId === undefined &&
              taskState.task.kind === "fix" &&
              taskMarkdownText !== undefined
                ? `${basePrompt}\n\nTask context (write TASK.md with this if absent):\n\n${taskMarkdownText}`
                : basePrompt;

            const phaseTs = yield* nowIso;
            yield* repo.updateTask({
              id: taskState.task.id,
              phase: targetPhase,
              currentProviderInstanceId: slot.providerInstanceId,
              currentModel: slot.model,
              statusMessage:
                targetPhase === "grilling"
                  ? `Grilling spec on ${slot.providerInstanceId} (${slot.model})`
                  : `Building on ${slot.providerInstanceId} (${slot.model})`,
              updatedAt: phaseTs,
            });
            taskState.task = {
              ...taskState.task,
              phase: targetPhase,
              currentProviderInstanceId: slot.providerInstanceId,
              currentModel: slot.model,
              statusMessage:
                targetPhase === "grilling"
                  ? `Grilling spec on ${slot.providerInstanceId} (${slot.model})`
                  : `Building on ${slot.providerInstanceId} (${slot.model})`,
              updatedAt: phaseTs,
            };

            yield* recordEvent({
              taskId: taskState.task.id,
              kind: "phase_changed",
              providerInstanceId: slot.providerInstanceId,
              message: `Entered ${targetPhase} phase on ${slot.providerInstanceId} (${slot.model})`,
            });
            yield* refreshReport;

            const modelSelection = slotToModelSelection(slot);
            let threadId: ThreadId;
            let turnRunId: string | undefined;

            if (existingThreadId === undefined) {
              const launchResult = yield* port
                .launchTaskThread({
                  projectId: launchProjectId!,
                  title: `[Nightshift] ${taskState.task.title}`,
                  modelSelection,
                  runtimeMode: "auto-accept-edits",
                  workspaceStrategy: launchWorkspaceStrategy!,
                  prompt,
                })
                .pipe(Effect.result);

              if (Result.isFailure(launchResult)) {
                const errMsg = errorMessage(launchResult.failure);
                const updatedAt = yield* nowIso;
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "failed",
                  statusMessage: errMsg,
                  updatedAt,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "failed",
                  statusMessage: errMsg,
                  updatedAt,
                };
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "task_failed",
                  providerInstanceId: slot.providerInstanceId,
                  message: errMsg,
                });
                yield* refreshReport;
                return "continue" as const;
              }

              threadId = launchResult.success.threadId;
              turnRunId = launchResult.success.runId;
              const worktreePath = launchResult.success.worktreePath ?? taskState.task.worktreePath;
              const branch = launchResult.success.branch ?? taskState.task.branch;
              const updatedAt = yield* nowIso;
              yield* repo.updateTask({
                id: taskState.task.id,
                threadId,
                ...(worktreePath !== undefined ? { worktreePath } : {}),
                ...(branch !== undefined ? { branch } : {}),
                updatedAt,
              });
              taskState.task = {
                ...taskState.task,
                threadId,
                ...(worktreePath !== undefined ? { worktreePath } : {}),
                ...(branch !== undefined ? { branch } : {}),
                updatedAt,
              };
            } else {
              threadId = existingThreadId;
              const dispatchResult = yield* port
                .dispatchContinuationTurn({
                  threadId,
                  modelSelection,
                  prompt,
                })
                .pipe(Effect.result);

              if (Result.isFailure(dispatchResult)) {
                const errMsg = errorMessage(dispatchResult.failure);
                const updatedAt = yield* nowIso;
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "failed",
                  statusMessage: errMsg,
                  updatedAt,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "failed",
                  statusMessage: errMsg,
                  updatedAt,
                };
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "task_failed",
                  providerInstanceId: slot.providerInstanceId,
                  message: errMsg,
                });
                yield* refreshReport;
                return "continue" as const;
              }
              turnRunId = dispatchResult.success.runId;
            }

            taskState.lastProviderInstanceId = slot.providerInstanceId;
            if (targetPhase === "building") {
              taskState.continuing = true;
            }

            const outcome = yield* waitForTurnOrMonitor({
              threadId,
              runId: turnRunId,
              slot,
              taskState,
            });

            const doneTs = yield* nowIso;

            switch (outcome.outcome) {
              case "completed": {
                if (targetPhase === "grilling") {
                  taskState.grillDone = true;
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "paused",
                    statusMessage: "Spec ready; moving to build phase",
                    updatedAt: doneTs,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "paused",
                    statusMessage: "Spec ready; moving to build phase",
                    updatedAt: doneTs,
                  };
                  yield* refreshReport;
                  return "continue" as const;
                }

                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "done",
                  statusMessage: "Completed",
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "done",
                  statusMessage: "Completed",
                  updatedAt: doneTs,
                };
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "task_done",
                  providerInstanceId: slot.providerInstanceId,
                  message: `Completed "${taskState.task.title}" on ${slot.providerInstanceId} (${slot.model})`,
                });
                yield* repo.recordHistory({
                  fingerprint: taskState.fingerprint,
                  title: taskState.task.title,
                  brief: taskState.task.brief,
                  runId,
                  completedAt: doneTs,
                });
                yield* refreshReport;
                return "continue" as const;
              }

              case "limit_hit":
              case "reserved": {
                const nowMs = yield* Clock.currentTimeMillis;
                const blockUntilMs = outcome.resetsAtMs ?? nowMs + config.retryMinutes * 60_000;
                yield* setRuntimeBlock(slotKey(slot), blockUntilMs);
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "limit_hit",
                  providerInstanceId: slot.providerInstanceId,
                  message: `${slot.providerInstanceId} (${slot.model}) paused (${outcome.outcome}): ${outcome.reason}`,
                });

                const providers = yield* port.listProviders;
                const runtimeBlocks = yield* pruneExpiredRuntimeBlocks(nowMs);
                const statuses = evaluateAllProviderQuotas({
                  config,
                  providers,
                  nowMs,
                  wakeAtMs,
                  runtimeBlocks,
                });

                const nextSlot = selectNextProviderSlot({
                  config,
                  statuses,
                  activeCountByProvider: new Map(),
                });

                if (nextSlot !== null && slotKey(nextSlot) !== slotKey(slot)) {
                  const nextHandoffCount = taskState.task.handoffCount + 1;
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "paused",
                    handoffCount: nextHandoffCount,
                    statusMessage: `Handing off to ${nextSlot.providerInstanceId} (${nextSlot.model})`,
                    updatedAt: doneTs,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "paused",
                    handoffCount: nextHandoffCount,
                    statusMessage: `Handing off to ${nextSlot.providerInstanceId} (${nextSlot.model})`,
                    updatedAt: doneTs,
                  };
                  taskState.nextPreferredSlot = nextSlot;
                  taskState.handoffLoggedForNextTurn = true;
                  yield* recordEvent({
                    taskId: taskState.task.id,
                    kind: "handoff",
                    providerInstanceId: nextSlot.providerInstanceId,
                    message: `Handed off from ${slot.providerInstanceId} (${slot.model}) to ${nextSlot.providerInstanceId} (${nextSlot.model}) on thread ${threadId}`,
                  });
                } else {
                  yield* repo.updateTask({
                    id: taskState.task.id,
                    phase: "paused",
                    statusMessage: `Waiting for quota reset (${outcome.reason})`,
                    updatedAt: doneTs,
                  });
                  taskState.task = {
                    ...taskState.task,
                    phase: "paused",
                    statusMessage: `Waiting for quota reset (${outcome.reason})`,
                    updatedAt: doneTs,
                  };
                }

                yield* refreshReport;
                return "continue" as const;
              }

              case "reclaim": {
                const nextHandoffCount = taskState.task.handoffCount + 1;
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "paused",
                  handoffCount: nextHandoffCount,
                  statusMessage: `Reclaimed by ${outcome.reclaimSlot.providerInstanceId} (${outcome.reclaimSlot.model})`,
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "paused",
                  handoffCount: nextHandoffCount,
                  statusMessage: `Reclaimed by ${outcome.reclaimSlot.providerInstanceId} (${outcome.reclaimSlot.model})`,
                  updatedAt: doneTs,
                };
                taskState.nextPreferredSlot = outcome.reclaimSlot;
                taskState.handoffLoggedForNextTurn = true;
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "reclaimed",
                  providerInstanceId: outcome.reclaimSlot.providerInstanceId,
                  message: `Reclaimed higher-priority provider ${outcome.reclaimSlot.providerInstanceId} (${outcome.reclaimSlot.model}) from ${slot.providerInstanceId} on thread ${threadId}`,
                });
                yield* refreshReport;
                return "continue" as const;
              }

              case "timeout": {
                taskState.pausedForNight = true;
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "paused",
                  statusMessage: outcome.reason,
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "paused",
                  statusMessage: outcome.reason,
                  updatedAt: doneTs,
                };
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "note",
                  providerInstanceId: slot.providerInstanceId,
                  message: outcome.reason,
                });
                yield* refreshReport;
                return "continue" as const;
              }

              case "stopped": {
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "paused",
                  statusMessage: "Stopped by user",
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "paused",
                  statusMessage: "Stopped by user",
                  updatedAt: doneTs,
                };
                yield* refreshReport;
                return "stop_night" as const;
              }

              case "wake_reached": {
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "paused",
                  statusMessage: "Paused at wake time",
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "paused",
                  statusMessage: "Paused at wake time",
                  updatedAt: doneTs,
                };
                yield* refreshReport;
                return "stop_night" as const;
              }

              case "failed": {
                yield* repo.updateTask({
                  id: taskState.task.id,
                  phase: "failed",
                  statusMessage: outcome.message,
                  updatedAt: doneTs,
                });
                taskState.task = {
                  ...taskState.task,
                  phase: "failed",
                  statusMessage: outcome.message,
                  updatedAt: doneTs,
                };
                yield* recordEvent({
                  taskId: taskState.task.id,
                  kind: "task_failed",
                  providerInstanceId: slot.providerInstanceId,
                  message: outcome.message,
                });
                yield* refreshReport;
                return "continue" as const;
              }
            }
          });

          const isPendingTask = (state: MutableTaskRuntimeState): boolean =>
            state.task.phase === "queued" ||
            (state.task.phase === "paused" && !state.pausedForNight);

          const pickNextPendingTask = (
            excludedIds: ReadonlySet<string>,
          ): MutableTaskRuntimeState | undefined => {
            const candidates = taskStates.filter(
              (state) => isPendingTask(state) && !excludedIds.has(state.task.id),
            );
            // Prioritize tasks already started (e.g. finished grill or handed off) before fresh queued tasks.
            return candidates.find((state) => state.task.threadId !== undefined) ?? candidates[0];
          };

          const resolveSlotForTask = (
            taskState: MutableTaskRuntimeState,
            statuses: ReadonlyArray<NightshiftProviderQuotaStatus>,
          ): NightshiftProviderSlot | null => {
            if (taskState.nextPreferredSlot !== undefined) {
              const preferred = taskState.nextPreferredSlot;
              const preferredStatus = statuses.find(
                (status) =>
                  status.providerInstanceId === preferred.providerInstanceId &&
                  status.model === preferred.model,
              );
              if (preferredStatus?.eligibility === "eligible") {
                const totalActive = [...activeCountByProvider.values()].reduce(
                  (sum, count) => sum + count,
                  0,
                );
                if (totalActive < config.maxConcurrentTasks) {
                  return preferred;
                }
              }
            }
            return selectNextProviderSlot({
              config,
              statuses,
              activeCountByProvider,
            });
          };

          const runningTaskIds = new Set<string>();
          const activeFibers = new Map<string, Fiber.Fiber<"continue" | "stop_night", never>>();
          const completions = yield* Queue.unbounded<{
            readonly taskId: string;
            readonly result: "continue" | "stop_night";
          }>();

          const stopAllActiveWorkers = Effect.gen(function* () {
            for (const fiber of activeFibers.values()) {
              yield* Fiber.interrupt(fiber);
            }
            activeFibers.clear();
            runningTaskIds.clear();
            activeCountByProvider.clear();
          });

          const runLoop = Effect.gen(function* () {
            let shouldStopNight = false;

            while (!shouldStopNight) {
              if (yield* stopSignal.isStopped) {
                break;
              }
              const nowMs = yield* Clock.currentTimeMillis;
              if (nowMs >= wakeAtMs) {
                break;
              }

              const hasAnyPending = taskStates.some(isPendingTask);
              if (!hasAnyPending && activeFibers.size === 0) {
                break;
              }

              const runtimeBlocks = yield* pruneExpiredRuntimeBlocks(nowMs);
              const providers = yield* port.listProviders;
              const statuses = evaluateAllProviderQuotas({
                config,
                providers,
                nowMs,
                wakeAtMs,
                runtimeBlocks,
              });

              if (config.dispatchMode === "parallel" && config.maxConcurrentTasks > 1) {
                let launchedAny = false;
                while (activeFibers.size < config.maxConcurrentTasks) {
                  const candidate = pickNextPendingTask(runningTaskIds);
                  if (!candidate) break;
                  const slot = resolveSlotForTask(candidate, statuses);
                  if (!slot) break;

                  runningTaskIds.add(candidate.task.id);
                  adjustActiveCount(slot, 1);
                  launchedAny = true;

                  const fiber = yield* runTaskStep(candidate, slot).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        adjustActiveCount(slot, -1);
                        runningTaskIds.delete(candidate.task.id);
                      }),
                    ),
                    Effect.tap((result) =>
                      Queue.offer(completions, { taskId: candidate.task.id, result }),
                    ),
                    Effect.forkScoped,
                  );
                  activeFibers.set(candidate.task.id, fiber);
                }

                if (activeFibers.size > 0) {
                  const done = yield* Effect.raceFirst(
                    Queue.take(completions),
                    stopSignal.awaitStop.pipe(Effect.as(null)),
                  );
                  if (done === null) {
                    shouldStopNight = true;
                  } else {
                    activeFibers.delete(done.taskId);
                    if (done.result === "stop_night") {
                      shouldStopNight = true;
                    }
                  }
                  continue;
                }

                if (launchedAny) continue;
              } else {
                const candidate = pickNextPendingTask(runningTaskIds);
                if (!candidate) break;
                const slot = resolveSlotForTask(candidate, statuses);
                if (slot !== null) {
                  adjustActiveCount(slot, 1);
                  const stepResult = yield* runTaskStep(candidate, slot).pipe(
                    Effect.ensuring(Effect.sync(() => adjustActiveCount(slot, -1))),
                  );
                  if (stepResult === "stop_night") {
                    shouldStopNight = true;
                  }
                  continue;
                }
              }

              // No eligible provider slot right now; check if any slot resets before wake time.
              const nextResetMs = computeNextResetWakeMs(statuses, nowMs, wakeAtMs);
              if (nextResetMs !== null && nextResetMs < wakeAtMs) {
                const resetIso = formatIsoMs(nextResetMs);
                yield* repo.updateRun({ id: runId, status: "waiting_reset" });
                yield* recordEvent({
                  kind: "waiting_reset",
                  message: `All providers exhausted or at reserve floor; waiting until ${resetIso}`,
                });
                yield* refreshReport;

                const sleepMs = Math.max(1, nextResetMs - nowMs);
                yield* sleepInterruptibly(sleepMs, stopSignal);

                if (yield* stopSignal.isStopped) {
                  break;
                }
                const afterWakeMs = yield* Clock.currentTimeMillis;
                if (afterWakeMs >= wakeAtMs) {
                  break;
                }

                yield* pruneExpiredRuntimeBlocks(afterWakeMs);
                const seenProviders = new Set<string>();
                for (const slot of config.providerPool) {
                  if (!slot.enabled || seenProviders.has(slot.providerInstanceId)) continue;
                  seenProviders.add(slot.providerInstanceId);
                  yield* port.refreshProvider(slot.providerInstanceId);
                }

                yield* repo.updateRun({ id: runId, status: "running" });
                yield* refreshReport;
                continue;
              }

              yield* recordEvent({
                kind: "note",
                message: "No eligible providers remain before wake time; finishing run",
              });
              break;
            }
          });

          const loopExit = yield* Effect.exit(runLoop.pipe(Effect.ensuring(stopAllActiveWorkers)));

          const endedAt = yield* nowIso;
          const wasStopped = yield* stopSignal.isStopped;
          const finalStatus =
            wasStopped || (Exit.isFailure(loopExit) && Cause.hasInterruptsOnly(loopExit.cause))
              ? ("stopped" as const)
              : Exit.isFailure(loopExit)
                ? ("failed" as const)
                : ("completed" as const);

          if (finalStatus === "stopped") {
            yield* recordEvent({
              kind: "run_stopped",
              message: "Nightshift run stopped",
            });
          } else if (finalStatus === "failed" && Exit.isFailure(loopExit)) {
            yield* recordEvent({
              kind: "note",
              message: `Nightshift run failed: ${Cause.pretty(loopExit.cause)}`,
            });
          } else {
            yield* recordEvent({
              kind: "run_completed",
              message: "Nightshift run completed",
            });
          }

          const hydrated = yield* repo.getRun(runId);
          const reportMarkdown = hydrated
            ? buildMorningReportMarkdown({
                ...hydrated,
                status: finalStatus,
                endedAt,
              })
            : "";

          yield* repo.updateRun({
            id: runId,
            status: finalStatus,
            endedAt,
            reportMarkdown,
          });
          yield* clearRuntimeBlocks;
          yield* notifyChanged;
        }),
      );

    return NightRunnerService.of({
      executeRun,
      getRuntimeBlocks: Ref.get(runtimeBlocksRef),
    });
  }),
);
