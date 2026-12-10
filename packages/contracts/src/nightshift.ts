import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const NightshiftRunId = TrimmedNonEmptyString;
export type NightshiftRunId = typeof NightshiftRunId.Type;

export const NightshiftTaskId = TrimmedNonEmptyString;
export type NightshiftTaskId = typeof NightshiftTaskId.Type;

export const NightshiftPinId = TrimmedNonEmptyString;
export type NightshiftPinId = typeof NightshiftPinId.Type;

export const NightshiftTimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/),
);
export type NightshiftTimeOfDay = typeof NightshiftTimeOfDay.Type;

export const NightshiftDispatchMode = Schema.Literals(["waterfall", "parallel"]);
export type NightshiftDispatchMode = typeof NightshiftDispatchMode.Type;

export const NightshiftTaskKind = Schema.Literals(["build", "research", "fix"]);
export type NightshiftTaskKind = typeof NightshiftTaskKind.Type;

export const NightshiftTaskPhase = Schema.Literals([
  "queued",
  "grilling",
  "building",
  "done",
  "paused",
  "failed",
]);
export type NightshiftTaskPhase = typeof NightshiftTaskPhase.Type;

export const NightshiftRunStatus = Schema.Literals([
  "running",
  "waiting_reset",
  "completed",
  "stopped",
  "failed",
]);
export type NightshiftRunStatus = typeof NightshiftRunStatus.Type;

export const NightshiftTriggerKind = Schema.Literals(["manual", "scheduled"]);
export type NightshiftTriggerKind = typeof NightshiftTriggerKind.Type;

export const NightshiftQuotaEligibility = Schema.Literals([
  "eligible",
  "reserved",
  "exhausted",
  "unavailable",
]);
export type NightshiftQuotaEligibility = typeof NightshiftQuotaEligibility.Type;

export const NightshiftEventKind = Schema.Literals([
  "run_started",
  "run_stopped",
  "run_completed",
  "mined",
  "picked",
  "phase_changed",
  "checkpoint",
  "limit_hit",
  "handoff",
  "waiting_reset",
  "reclaimed",
  "task_done",
  "task_failed",
  "safety_blocked",
  "note",
]);
export type NightshiftEventKind = typeof NightshiftEventKind.Type;

const PercentSchema = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const NightshiftProviderOptionValue = Schema.Union([Schema.String, Schema.Boolean]);
export type NightshiftProviderOptionValue = typeof NightshiftProviderOptionValue.Type;

export const NightshiftProviderSlot = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optional(Schema.Record(Schema.String, NightshiftProviderOptionValue)),
  enabled: Schema.Boolean,
  /** Burn floor for 5h session window when it resets before wake time (default 2%). */
  sessionResetBurnFloorPercent: PercentSchema,
  /** Reserve floor for 5h session window when it will NOT reset before wake time (default 15%). */
  sessionKeepFloorPercent: PercentSchema,
  /** Reserve floor for weekly or monthly windows unless they reset before wake time (default 20%). */
  longWindowFloorPercent: PercentSchema,
});
export type NightshiftProviderSlot = typeof NightshiftProviderSlot.Type;

export const NightshiftScheduleConfig = Schema.Struct({
  enabled: Schema.Boolean,
  timeOfDay: NightshiftTimeOfDay,
  weekdays: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  idleGateMinutes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 240 })),
});
export type NightshiftScheduleConfig = typeof NightshiftScheduleConfig.Type;

export const NightshiftSourcesConfig = Schema.Struct({
  t3Threads: Schema.Boolean,
  opencodeDb: Schema.Boolean,
  opencodeDbPath: Schema.optional(Schema.String),
  repoTodos: Schema.Boolean,
  issues: Schema.Boolean,
  markdownNotes: Schema.Boolean,
  markdownDirs: Schema.Array(Schema.String),
  lookbackDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 180 })),
});
export type NightshiftSourcesConfig = typeof NightshiftSourcesConfig.Type;

export const NightshiftConfig = Schema.Struct({
  wakeTime: NightshiftTimeOfDay,
  dispatchMode: NightshiftDispatchMode,
  maxConcurrentTasks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  maxTasksPerNight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 })),
  firstPick: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  maxRunMinutes: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 240 })),
  retryMinutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  checkpointIntervalMinutes: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 60 })),
  greenfieldRoot: TrimmedNonEmptyString,
  providerPool: Schema.Array(NightshiftProviderSlot),
  allowedProjectIds: Schema.Array(ProjectId),
  extraScanRepoRoots: Schema.Array(Schema.String),
  schedule: NightshiftScheduleConfig,
  sources: NightshiftSourcesConfig,
});
export type NightshiftConfig = typeof NightshiftConfig.Type;

export const NightshiftProviderQuotaStatus = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  priorityIndex: NonNegativeInt,
  eligibility: NightshiftQuotaEligibility,
  reason: Schema.String,
  sessionRemainingPercent: Schema.optional(PercentSchema),
  sessionResetsAt: Schema.optional(IsoDateTime),
  longWindowKind: Schema.optional(Schema.Literals(["weekly", "monthly"])),
  longWindowRemainingPercent: Schema.optional(PercentSchema),
  longWindowResetsAt: Schema.optional(IsoDateTime),
  activeSessionFloorPercent: Schema.optional(PercentSchema),
  activeLongWindowFloorPercent: Schema.optional(PercentSchema),
  nextEligibleAt: Schema.optional(IsoDateTime),
});
export type NightshiftProviderQuotaStatus = typeof NightshiftProviderQuotaStatus.Type;

export const NightshiftIdeaCandidate = Schema.Struct({
  id: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  summary: Schema.String,
  kindHint: NightshiftTaskKind,
  sources: Schema.Array(Schema.String),
  locations: Schema.Array(Schema.String),
  mentions: PositiveInt,
  score: Schema.Number,
  repoPath: Schema.optional(Schema.String),
  projectId: Schema.optional(ProjectId),
  endedWith: Schema.optional(Schema.String),
  lastSeenAt: IsoDateTime,
});
export type NightshiftIdeaCandidate = typeof NightshiftIdeaCandidate.Type;

export const NightshiftPin = Schema.Struct({
  id: NightshiftPinId,
  prompt: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  kind: NightshiftTaskKind,
  priority: Schema.Int,
  skipGrill: Schema.Boolean,
  consumedRunId: Schema.optional(NightshiftRunId),
  createdAt: IsoDateTime,
});
export type NightshiftPin = typeof NightshiftPin.Type;

export const NightshiftTask = Schema.Struct({
  id: NightshiftTaskId,
  runId: NightshiftRunId,
  title: TrimmedNonEmptyString,
  slug: TrimmedNonEmptyString,
  kind: NightshiftTaskKind,
  brief: Schema.String,
  why: Schema.String,
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
  worktreePath: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  phase: NightshiftTaskPhase,
  statusMessage: Schema.optional(Schema.String),
  currentProviderInstanceId: Schema.optional(ProviderInstanceId),
  currentModel: Schema.optional(Schema.String),
  handoffCount: NonNegativeInt,
  filesChanged: NonNegativeInt,
  insertions: NonNegativeInt,
  deletions: NonNegativeInt,
  specMarkdown: Schema.optional(Schema.String),
  doneMarkdown: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type NightshiftTask = typeof NightshiftTask.Type;

export const NightshiftEvent = Schema.Struct({
  id: NonNegativeInt,
  runId: NightshiftRunId,
  taskId: Schema.optional(NightshiftTaskId),
  ts: IsoDateTime,
  kind: NightshiftEventKind,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  message: Schema.String,
});
export type NightshiftEvent = typeof NightshiftEvent.Type;

export const NightshiftRun = Schema.Struct({
  id: NightshiftRunId,
  status: NightshiftRunStatus,
  triggerKind: NightshiftTriggerKind,
  startedAt: IsoDateTime,
  wakeAt: IsoDateTime,
  endedAt: Schema.optional(IsoDateTime),
  reportMarkdown: Schema.String,
  tasks: Schema.Array(NightshiftTask),
  events: Schema.Array(NightshiftEvent),
});
export type NightshiftRun = typeof NightshiftRun.Type;

export const NightshiftSnapshot = Schema.Struct({
  config: NightshiftConfig,
  providerQuotas: Schema.Array(NightshiftProviderQuotaStatus),
  activeRun: Schema.NullOr(NightshiftRun),
  recentRuns: Schema.Array(NightshiftRun),
  pins: Schema.Array(NightshiftPin),
  ideas: Schema.Array(NightshiftIdeaCandidate),
  ideasScannedAt: Schema.NullOr(IsoDateTime),
  nextScheduledAt: Schema.NullOr(IsoDateTime),
});
export type NightshiftSnapshot = typeof NightshiftSnapshot.Type;

export class NightshiftError extends Schema.TaggedError<NightshiftError>()("NightshiftError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const NightshiftEmptyInput = Schema.Struct({});
export type NightshiftEmptyInput = typeof NightshiftEmptyInput.Type;

export const NightshiftUpdateConfigInput = Schema.Struct({
  config: NightshiftConfig,
});
export type NightshiftUpdateConfigInput = typeof NightshiftUpdateConfigInput.Type;

export const NightshiftRefreshIdeasResult = Schema.Struct({
  ideas: Schema.Array(NightshiftIdeaCandidate),
  scannedAt: IsoDateTime,
});
export type NightshiftRefreshIdeasResult = typeof NightshiftRefreshIdeasResult.Type;

export const NightshiftPinIdeaInput = Schema.Struct({
  prompt: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(NightshiftTaskKind),
  priority: Schema.optional(Schema.Int),
  skipGrill: Schema.optional(Schema.Boolean),
});
export type NightshiftPinIdeaInput = typeof NightshiftPinIdeaInput.Type;

export const NightshiftDeletePinInput = Schema.Struct({
  id: NightshiftPinId,
});
export type NightshiftDeletePinInput = typeof NightshiftDeletePinInput.Type;

export const NightshiftDeletePinResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type NightshiftDeletePinResult = typeof NightshiftDeletePinResult.Type;

export const NightshiftDismissIdeaInput = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  title: Schema.String,
});
export type NightshiftDismissIdeaInput = typeof NightshiftDismissIdeaInput.Type;

export const NightshiftDismissIdeaResult = Schema.Struct({
  dismissed: Schema.Boolean,
});
export type NightshiftDismissIdeaResult = typeof NightshiftDismissIdeaResult.Type;

export const NightshiftStartRunInput = Schema.Struct({
  prompt: Schema.optional(TrimmedNonEmptyString),
  wakeTime: Schema.optional(NightshiftTimeOfDay),
  dryRun: Schema.optional(Schema.Boolean),
});
export type NightshiftStartRunInput = typeof NightshiftStartRunInput.Type;

export const NightshiftStartRunResult = Schema.Struct({
  run: NightshiftRun,
});
export type NightshiftStartRunResult = typeof NightshiftStartRunResult.Type;

export const NightshiftStopRunInput = Schema.Struct({
  runId: Schema.optional(NightshiftRunId),
});
export type NightshiftStopRunInput = typeof NightshiftStopRunInput.Type;

export const NightshiftStopRunResult = Schema.Struct({
  stopped: Schema.Boolean,
});
export type NightshiftStopRunResult = typeof NightshiftStopRunResult.Type;

export const NightshiftTaskActionKind = Schema.Literals(["continue", "discard"]);
export type NightshiftTaskActionKind = typeof NightshiftTaskActionKind.Type;

export const NightshiftTaskActionInput = Schema.Struct({
  taskId: NightshiftTaskId,
  action: NightshiftTaskActionKind,
});
export type NightshiftTaskActionInput = typeof NightshiftTaskActionInput.Type;

export const NightshiftTaskActionResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
});
export type NightshiftTaskActionResult = typeof NightshiftTaskActionResult.Type;
