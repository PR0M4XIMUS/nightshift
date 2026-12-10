import type { NightshiftConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

const DEFAULT_FALLBACK_NIGHT_MS = 8 * 60 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const MAX_DEFERRAL_WINDOW_MS = 12 * 60 * 60_000;
const MIN_DEFERRAL_WINDOW_MS = 4 * 60 * 60_000;
const STARTUP_GRACE_MS = 2 * 60_000;

export interface IdleGateCheckResult {
  readonly idle: boolean;
  readonly reason?: string;
}

export type ScheduledTickOutcome =
  | "disabled"
  | "active_run"
  | "not_due"
  | "already_triggered"
  | "stale_before_arm"
  | "deferred_active_session"
  | "triggered";

export interface NightSchedulerCallbacks {
  readonly getConfig: Effect.Effect<NightshiftConfig>;
  readonly hasActiveRun: Effect.Effect<boolean>;
  readonly startScheduledRun: Effect.Effect<void>;
  readonly pollIntervalMs?: number | undefined;
  readonly timeZone?: DateTime.TimeZone | undefined;
}

function makeZoned(ms: number, timeZone?: DateTime.TimeZone): DateTime.Zoned | null {
  const zone = timeZone ?? DateTime.zoneMakeLocal();
  const zoned = DateTime.makeZoned(ms, { timeZone: zone });
  return Option.isSome(zoned) ? zoned.value : null;
}

export function computeNextTimeOfDayMs(
  timeOfDay: string,
  nowMs: number,
  timeZone?: DateTime.TimeZone,
): number {
  const from = makeZoned(nowMs, timeZone);
  if (from === null) {
    return nowMs + DEFAULT_FALLBACK_NIGHT_MS;
  }
  const next = nextScheduledRunAt({ type: "fixed_time", timeOfDay }, from);
  if (next === null) {
    return nowMs + DEFAULT_FALLBACK_NIGHT_MS;
  }
  const nextMs = DateTime.toEpochMillis(next);
  return Number.isFinite(nextMs) && nextMs > nowMs ? nextMs : nowMs + DEFAULT_FALLBACK_NIGHT_MS;
}

export function computeNextScheduledAt(
  config: NightshiftConfig,
  nowMs: number,
  timeZone?: DateTime.TimeZone,
): string | null {
  if (!config.schedule.enabled || config.schedule.weekdays.length === 0) {
    return null;
  }
  const from = makeZoned(nowMs, timeZone);
  if (from === null) {
    return null;
  }
  try {
    const next = nextScheduledRunAt(
      {
        type: "fixed_time",
        timeOfDay: config.schedule.timeOfDay,
        weekdays: [...config.schedule.weekdays],
      },
      from,
    );
    if (next === null || !Number.isFinite(DateTime.toEpochMillis(next))) {
      return null;
    }
    return DateTime.formatIso(DateTime.toUtc(next));
  } catch {
    return null;
  }
}

/**
 * Finds the most recent scheduled slot at or before `nowMs` that is still inside its night window
 * (before its corresponding `wakeTime` and within the idle-gate deferral window).
 */
export function findRecentDueSlotMs(
  config: NightshiftConfig,
  nowMs: number,
  timeZone?: DateTime.TimeZone,
): number | null {
  if (!config.schedule.enabled || config.schedule.weekdays.length === 0) {
    return null;
  }
  const deferralWindowMs = Math.min(
    MAX_DEFERRAL_WINDOW_MS,
    Math.max(MIN_DEFERRAL_WINDOW_MS, (config.schedule.idleGateMinutes + 60) * 60_000),
  );
  const searchStart = makeZoned(nowMs - deferralWindowMs - 1, timeZone);
  if (searchStart === null) {
    return null;
  }

  const schedule = {
    type: "fixed_time" as const,
    timeOfDay: config.schedule.timeOfDay,
    weekdays: [...config.schedule.weekdays],
  };

  let cursor: DateTime.DateTime = searchStart;
  let latestSlotMs: number | null = null;

  for (let i = 0; i < 4; i += 1) {
    const candidate = nextScheduledRunAt(schedule, cursor);
    if (candidate === null) break;
    const candidateMs = DateTime.toEpochMillis(candidate);
    if (!Number.isFinite(candidateMs) || candidateMs > nowMs) break;
    latestSlotMs = candidateMs;
    cursor = candidate;
  }

  if (latestSlotMs === null) {
    return null;
  }

  const slotWakeAtMs = computeNextTimeOfDayMs(config.wakeTime, latestSlotMs, timeZone);
  if (nowMs >= slotWakeAtMs) {
    return null;
  }

  return latestSlotMs;
}

export const checkIdleGate = Effect.fn("NightScheduler.checkIdleGate")(function* (input: {
  readonly idleGateMinutes: number;
  readonly nowMs: number;
}): Effect.fn.Return<IdleGateCheckResult, never, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;

  const activeRunCount = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_runs
    WHERE status IN ('preparing', 'starting', 'running')
  `.pipe(
    Effect.map((rows) => rows[0]?.count ?? 0),
    Effect.orElseSucceed(() => 0),
  );

  if (activeRunCount > 0) {
    return {
      idle: false,
      reason: `${activeRunCount} active orchestration run(s) in progress`,
    };
  }

  if (input.idleGateMinutes <= 0) {
    return { idle: true };
  }

  const latestMessageIso = yield* sql<{ readonly latest_created_at: string | null }>`
    SELECT MAX(m.created_at) AS latest_created_at
    FROM orchestration_v2_projection_messages AS m
    LEFT JOIN orchestration_v2_projection_threads AS t
      ON t.thread_id = m.thread_id
    WHERE m.role = 'user'
      AND m.thread_id NOT IN (
        SELECT thread_id FROM nightshift_tasks WHERE thread_id IS NOT NULL
      )
      AND COALESCE(t.title, '') NOT LIKE '[Nightshift]%'
  `.pipe(
    Effect.map((rows) => rows[0]?.latest_created_at ?? null),
    Effect.orElseSucceed(() => null),
  );

  if (latestMessageIso !== null) {
    const parsed = DateTime.make(latestMessageIso);
    if (Option.isSome(parsed)) {
      const latestMs = DateTime.toEpochMillis(parsed.value);
      const elapsedMs = input.nowMs - latestMs;
      const requiredIdleMs = input.idleGateMinutes * 60_000;
      if (elapsedMs >= 0 && elapsedMs < requiredIdleMs) {
        const remainingMinutes = Math.ceil((requiredIdleMs - elapsedMs) / 60_000);
        return {
          idle: false,
          reason: `recent non-nightshift activity detected (${remainingMinutes}m remaining in idle gate)`,
        };
      }
    }
  }

  return { idle: true };
});

export const evaluateScheduledTick = Effect.fn("NightScheduler.evaluateScheduledTick")(function* (
  callbacks: NightSchedulerCallbacks,
  lastTriggeredSlotRef: Ref.Ref<number | null>,
  armedAtMs?: number,
): Effect.fn.Return<ScheduledTickOutcome, never, SqlClient.SqlClient> {
  const config = yield* callbacks.getConfig;
  if (!config.schedule.enabled) {
    return "disabled";
  }

  if (yield* callbacks.hasActiveRun) {
    return "active_run";
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const dueSlotMs = findRecentDueSlotMs(config, nowMs, callbacks.timeZone);
  if (dueSlotMs === null) {
    return "not_due";
  }

  const lastTriggered = yield* Ref.get(lastTriggeredSlotRef);
  if (lastTriggered === dueSlotMs) {
    return "already_triggered";
  }

  if (armedAtMs !== undefined && dueSlotMs < armedAtMs - STARTUP_GRACE_MS) {
    yield* Ref.set(lastTriggeredSlotRef, dueSlotMs);
    return "stale_before_arm";
  }

  const idleCheck = yield* checkIdleGate({
    idleGateMinutes: config.schedule.idleGateMinutes,
    nowMs,
  });

  if (!idleCheck.idle) {
    yield* Effect.logInfo("Nightshift scheduled start deferred: active session detected", {
      reason: idleCheck.reason ?? "active session",
      idleGateMinutes: config.schedule.idleGateMinutes,
    });
    return "deferred_active_session";
  }

  yield* Ref.set(lastTriggeredSlotRef, dueSlotMs);
  yield* callbacks.startScheduledRun.pipe(
    Effect.catchCause((cause) => Effect.logWarning("Nightshift scheduled start failed", { cause })),
  );
  return "triggered";
});

export const runNightSchedulerLoop = Effect.fn("NightScheduler.runLoop")(function* (
  callbacks: NightSchedulerCallbacks,
): Effect.fn.Return<never, never, SqlClient.SqlClient> {
  const armedAtMs = yield* Clock.currentTimeMillis;
  const lastTriggeredSlotRef = yield* Ref.make<number | null>(null);
  const pollInterval = Duration.millis(
    Math.max(50, callbacks.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
  );

  while (true) {
    yield* Effect.sleep(pollInterval);
    yield* evaluateScheduledTick(callbacks, lastTriggeredSlotRef, armedAtMs).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Nightshift scheduler tick failed", { cause }),
      ),
    );
  }
});
