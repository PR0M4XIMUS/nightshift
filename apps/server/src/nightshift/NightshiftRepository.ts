import {
  type NightshiftConfig,
  type NightshiftEvent,
  type NightshiftEventKind,
  type NightshiftPin,
  type NightshiftRun,
  type NightshiftRunStatus,
  type NightshiftTask,
  type NightshiftTaskKind,
  type NightshiftTaskPhase,
  type NightshiftTriggerKind,
  type ProjectId,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  DEFAULT_NIGHTSHIFT_CONFIG,
  parseStoredNightshiftConfig,
  serializeNightshiftConfig,
} from "./NightshiftConfig.ts";

interface RunRow {
  readonly id: string;
  readonly status: string;
  readonly trigger_kind: string;
  readonly started_at: string;
  readonly wake_at: string;
  readonly ended_at: string | null;
  readonly report_md: string;
}

interface TaskRow {
  readonly id: string;
  readonly run_id: string;
  readonly title: string;
  readonly slug: string;
  readonly kind: string;
  readonly brief: string;
  readonly why: string;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly phase: string;
  readonly status_message: string | null;
  readonly current_provider_instance_id: string | null;
  readonly current_model: string | null;
  readonly handoff_count: number;
  readonly files_changed: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly spec_md: string | null;
  readonly done_md: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface PinRow {
  readonly id: string;
  readonly prompt: string;
  readonly project_id: string | null;
  readonly kind: string;
  readonly priority: number;
  readonly skip_grill: number;
  readonly consumed_run_id: string | null;
  readonly created_at: string;
}

interface EventRow {
  readonly id: number;
  readonly run_id: string;
  readonly task_id: string | null;
  readonly ts: string;
  readonly kind: string;
  readonly provider_instance_id: string | null;
  readonly message: string;
}

export interface HistoryEntry {
  readonly fingerprint: string;
  readonly title: string;
  readonly brief: string;
  readonly runId: string;
  readonly completedAt: string;
}

export interface NightshiftRepositoryShape {
  readonly getConfig: Effect.Effect<NightshiftConfig>;
  readonly saveConfig: (config: NightshiftConfig) => Effect.Effect<NightshiftConfig>;

  readonly listPins: (includeConsumed?: boolean) => Effect.Effect<ReadonlyArray<NightshiftPin>>;
  readonly createPin: (input: {
    readonly id: string;
    readonly prompt: string;
    readonly projectId?: ProjectId | undefined;
    readonly kind: NightshiftTaskKind;
    readonly priority: number;
    readonly skipGrill: boolean;
    readonly createdAt: string;
  }) => Effect.Effect<NightshiftPin>;
  readonly deletePin: (id: string) => Effect.Effect<boolean>;
  readonly markPinsConsumed: (pinIds: ReadonlyArray<string>, runId: string) => Effect.Effect<void>;

  readonly listDismissedFingerprints: Effect.Effect<ReadonlySet<string>>;
  readonly dismissIdea: (input: {
    readonly fingerprint: string;
    readonly title: string;
    readonly dismissedAt: string;
  }) => Effect.Effect<void>;

  readonly listHistory: (limit?: number) => Effect.Effect<ReadonlyArray<HistoryEntry>>;
  readonly recordHistory: (entry: HistoryEntry) => Effect.Effect<void>;

  readonly createRun: (input: {
    readonly id: string;
    readonly status: NightshiftRunStatus;
    readonly triggerKind: NightshiftTriggerKind;
    readonly startedAt: string;
    readonly wakeAt: string;
  }) => Effect.Effect<NightshiftRun>;
  readonly updateRun: (input: {
    readonly id: string;
    readonly status?: NightshiftRunStatus;
    readonly endedAt?: string;
    readonly reportMarkdown?: string;
  }) => Effect.Effect<void>;
  readonly getRun: (id: string) => Effect.Effect<NightshiftRun | null>;
  readonly getActiveRun: Effect.Effect<NightshiftRun | null>;
  readonly listRecentRuns: (limit?: number) => Effect.Effect<ReadonlyArray<NightshiftRun>>;

  readonly createTask: (task: NightshiftTask) => Effect.Effect<NightshiftTask>;
  readonly updateTask: (input: {
    readonly id: string;
    readonly threadId?: ThreadId;
    readonly worktreePath?: string;
    readonly branch?: string;
    readonly phase?: NightshiftTaskPhase;
    readonly statusMessage?: string | null;
    readonly currentProviderInstanceId?: ProviderInstanceId | null;
    readonly currentModel?: string | null;
    readonly handoffCount?: number;
    readonly filesChanged?: number;
    readonly insertions?: number;
    readonly deletions?: number;
    readonly specMarkdown?: string;
    readonly doneMarkdown?: string;
    readonly updatedAt: string;
  }) => Effect.Effect<void>;
  readonly getTask: (id: string) => Effect.Effect<NightshiftTask | null>;
  readonly listTasksForRun: (runId: string) => Effect.Effect<ReadonlyArray<NightshiftTask>>;

  readonly appendEvent: (input: {
    readonly runId: string;
    readonly taskId?: string | undefined;
    readonly ts: string;
    readonly kind: NightshiftEventKind;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly message: string;
  }) => Effect.Effect<NightshiftEvent>;
  readonly listEventsForRun: (runId: string) => Effect.Effect<ReadonlyArray<NightshiftEvent>>;
}

export class NightshiftRepository extends Context.Service<
  NightshiftRepository,
  NightshiftRepositoryShape
>()("t3/nightshift/NightshiftRepository") {}

function toTask(row: TaskRow): NightshiftTask {
  return {
    id: row.id,
    runId: row.run_id,
    title: row.title,
    slug: row.slug,
    kind: row.kind as NightshiftTaskKind,
    brief: row.brief,
    why: row.why,
    ...(row.project_id ? { projectId: row.project_id as ProjectId } : {}),
    ...(row.thread_id ? { threadId: row.thread_id as ThreadId } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    phase: row.phase as NightshiftTaskPhase,
    ...(row.status_message ? { statusMessage: row.status_message } : {}),
    ...(row.current_provider_instance_id
      ? { currentProviderInstanceId: row.current_provider_instance_id as ProviderInstanceId }
      : {}),
    ...(row.current_model ? { currentModel: row.current_model } : {}),
    handoffCount: row.handoff_count,
    filesChanged: row.files_changed,
    insertions: row.insertions,
    deletions: row.deletions,
    ...(row.spec_md !== null ? { specMarkdown: row.spec_md } : {}),
    ...(row.done_md !== null ? { doneMarkdown: row.done_md } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPin(row: PinRow): NightshiftPin {
  return {
    id: row.id,
    prompt: row.prompt,
    ...(row.project_id ? { projectId: row.project_id as ProjectId } : {}),
    kind: row.kind as NightshiftTaskKind,
    priority: row.priority,
    skipGrill: row.skip_grill !== 0,
    ...(row.consumed_run_id ? { consumedRunId: row.consumed_run_id } : {}),
    createdAt: row.created_at,
  };
}

function toEvent(row: EventRow): NightshiftEvent {
  return {
    id: row.id,
    runId: row.run_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ts: row.ts,
    kind: row.kind as NightshiftEventKind,
    ...(row.provider_instance_id
      ? { providerInstanceId: row.provider_instance_id as ProviderInstanceId }
      : {}),
    message: row.message,
  };
}

export const layer = Layer.effect(
  NightshiftRepository,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const listTasksForRun = (runId: string): Effect.Effect<ReadonlyArray<NightshiftTask>> =>
      sql<TaskRow>`
        SELECT * FROM nightshift_tasks
        WHERE run_id = ${runId}
        ORDER BY created_at ASC
      `.pipe(
        Effect.map((rows) => rows.map(toTask)),
        Effect.orDie,
      );

    const listEventsForRun = (runId: string): Effect.Effect<ReadonlyArray<NightshiftEvent>> =>
      sql<EventRow>`
        SELECT * FROM nightshift_events
        WHERE run_id = ${runId}
        ORDER BY id ASC
      `.pipe(
        Effect.map((rows) => rows.map(toEvent)),
        Effect.orDie,
      );

    const hydrateRun = (row: RunRow): Effect.Effect<NightshiftRun> =>
      Effect.all({
        tasks: listTasksForRun(row.id),
        events: listEventsForRun(row.id),
      }).pipe(
        Effect.map(({ tasks, events }) => ({
          id: row.id,
          status: row.status as NightshiftRunStatus,
          triggerKind: row.trigger_kind as NightshiftTriggerKind,
          startedAt: row.started_at,
          wakeAt: row.wake_at,
          ...(row.ended_at ? { endedAt: row.ended_at } : {}),
          reportMarkdown: row.report_md,
          tasks: [...tasks],
          events: [...events],
        })),
      );

    return NightshiftRepository.of({
      getConfig: sql<{ readonly config_json: string }>`
        SELECT config_json FROM nightshift_config WHERE id = 1
      `.pipe(
        Effect.map((rows) => parseStoredNightshiftConfig(rows[0]?.config_json)),
        Effect.orElseSucceed(() => DEFAULT_NIGHTSHIFT_CONFIG),
      ),

      saveConfig: Effect.fn("NightshiftRepository.saveConfig")(function* (
        config: NightshiftConfig,
      ) {
        const json = serializeNightshiftConfig(config);
        const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
        yield* sql`
            INSERT INTO nightshift_config (id, config_json, updated_at)
            VALUES (1, ${json}, ${now})
            ON CONFLICT(id) DO UPDATE SET
              config_json = excluded.config_json,
              updated_at = excluded.updated_at
          `;
        return config;
      }, Effect.orDie),

      listPins: Effect.fn("NightshiftRepository.listPins")((includeConsumed = false) =>
        (includeConsumed
          ? sql<PinRow>`
              SELECT * FROM nightshift_pins
              ORDER BY priority DESC, created_at ASC
            `
          : sql<PinRow>`
              SELECT * FROM nightshift_pins
              WHERE consumed_run_id IS NULL
              ORDER BY priority DESC, created_at ASC
            `
        ).pipe(
          Effect.map((rows) => rows.map(toPin)),
          Effect.orDie,
        ),
      ),

      createPin: Effect.fn("NightshiftRepository.createPin")((input) =>
        sql`
          INSERT INTO nightshift_pins (
            id, prompt, project_id, kind, priority, skip_grill, consumed_run_id, created_at
          ) VALUES (
            ${input.id},
            ${input.prompt},
            ${input.projectId ?? null},
            ${input.kind},
            ${input.priority},
            ${input.skipGrill ? 1 : 0},
            NULL,
            ${input.createdAt}
          )
        `.pipe(
          Effect.as<NightshiftPin>({
            id: input.id,
            prompt: input.prompt,
            ...(input.projectId ? { projectId: input.projectId } : {}),
            kind: input.kind,
            priority: input.priority,
            skipGrill: input.skipGrill,
            createdAt: input.createdAt,
          }),
          Effect.orDie,
        ),
      ),

      deletePin: Effect.fn("NightshiftRepository.deletePin")(function* (id) {
        const existing = yield* sql<{ readonly id: string }>`
            SELECT id FROM nightshift_pins WHERE id = ${id}
          `;
        if (existing.length === 0) return false;
        yield* sql`DELETE FROM nightshift_pins WHERE id = ${id}`;
        return true;
      }, Effect.orDie),

      markPinsConsumed: Effect.fn("NightshiftRepository.markPinsConsumed")((pinIds, runId) =>
        Effect.forEach(
          pinIds,
          (id) => sql`
            UPDATE nightshift_pins
            SET consumed_run_id = ${runId}
            WHERE id = ${id}
          `,
          { discard: true },
        ).pipe(Effect.orDie),
      ),

      listDismissedFingerprints: sql<{ readonly fingerprint: string }>`
        SELECT fingerprint FROM nightshift_dismissed_ideas
      `.pipe(
        Effect.map((rows) => new Set(rows.map((r) => r.fingerprint))),
        Effect.orDie,
      ),

      dismissIdea: Effect.fn("NightshiftRepository.dismissIdea")((input) =>
        sql`
          INSERT INTO nightshift_dismissed_ideas (fingerprint, title, dismissed_at)
          VALUES (${input.fingerprint}, ${input.title}, ${input.dismissedAt})
          ON CONFLICT(fingerprint) DO UPDATE SET
            title = excluded.title,
            dismissed_at = excluded.dismissed_at
        `.pipe(Effect.asVoid, Effect.orDie),
      ),

      listHistory: Effect.fn("NightshiftRepository.listHistory")((limit = 100) =>
        sql<{
          readonly fingerprint: string;
          readonly title: string;
          readonly brief: string;
          readonly run_id: string;
          readonly completed_at: string;
        }>`
          SELECT fingerprint, title, brief, run_id, completed_at
          FROM nightshift_history
          ORDER BY completed_at DESC
          LIMIT ${limit}
        `.pipe(
          Effect.map((rows) =>
            rows.map((r) => ({
              fingerprint: r.fingerprint,
              title: r.title,
              brief: r.brief,
              runId: r.run_id,
              completedAt: r.completed_at,
            })),
          ),
          Effect.orDie,
        ),
      ),

      recordHistory: Effect.fn("NightshiftRepository.recordHistory")((entry) =>
        sql`
          INSERT INTO nightshift_history (fingerprint, title, brief, run_id, completed_at)
          VALUES (${entry.fingerprint}, ${entry.title}, ${entry.brief}, ${entry.runId}, ${entry.completedAt})
          ON CONFLICT(fingerprint) DO UPDATE SET
            title = excluded.title,
            brief = excluded.brief,
            run_id = excluded.run_id,
            completed_at = excluded.completed_at
        `.pipe(Effect.asVoid, Effect.orDie),
      ),

      createRun: Effect.fn("NightshiftRepository.createRun")((input) =>
        sql`
          INSERT INTO nightshift_runs (
            id, status, trigger_kind, started_at, wake_at, ended_at, report_md
          ) VALUES (
            ${input.id},
            ${input.status},
            ${input.triggerKind},
            ${input.startedAt},
            ${input.wakeAt},
            NULL,
            ''
          )
        `.pipe(
          Effect.as<NightshiftRun>({
            id: input.id,
            status: input.status,
            triggerKind: input.triggerKind,
            startedAt: input.startedAt,
            wakeAt: input.wakeAt,
            reportMarkdown: "",
            tasks: [],
            events: [],
          }),
          Effect.orDie,
        ),
      ),

      updateRun: Effect.fn("NightshiftRepository.updateRun")(function* (input) {
        if (input.status !== undefined) {
          yield* sql`UPDATE nightshift_runs SET status = ${input.status} WHERE id = ${input.id}`;
        }
        if (input.endedAt !== undefined) {
          yield* sql`UPDATE nightshift_runs SET ended_at = ${input.endedAt} WHERE id = ${input.id}`;
        }
        if (input.reportMarkdown !== undefined) {
          yield* sql`UPDATE nightshift_runs SET report_md = ${input.reportMarkdown} WHERE id = ${input.id}`;
        }
      }, Effect.orDie),

      getRun: Effect.fn("NightshiftRepository.getRun")((id) =>
        sql<RunRow>`SELECT * FROM nightshift_runs WHERE id = ${id}`.pipe(
          Effect.flatMap((rows) => (rows[0] ? hydrateRun(rows[0]) : Effect.succeed(null))),
          Effect.orDie,
        ),
      ),

      getActiveRun: sql<RunRow>`
        SELECT * FROM nightshift_runs
        WHERE status IN ('running', 'waiting_reset')
        ORDER BY started_at DESC
        LIMIT 1
      `.pipe(
        Effect.flatMap((rows) => (rows[0] ? hydrateRun(rows[0]) : Effect.succeed(null))),
        Effect.orDie,
      ),

      listRecentRuns: Effect.fn("NightshiftRepository.listRecentRuns")((limit = 10) =>
        sql<RunRow>`
          SELECT * FROM nightshift_runs
          ORDER BY started_at DESC
          LIMIT ${limit}
        `.pipe(
          Effect.flatMap((rows) => Effect.forEach(rows, hydrateRun)),
          Effect.orDie,
        ),
      ),

      createTask: Effect.fn("NightshiftRepository.createTask")((task) =>
        sql`
          INSERT INTO nightshift_tasks (
            id, run_id, title, slug, kind, brief, why,
            project_id, thread_id, worktree_path, branch,
            phase, status_message, current_provider_instance_id, current_model,
            handoff_count, files_changed, insertions, deletions,
            spec_md, done_md, created_at, updated_at
          ) VALUES (
            ${task.id},
            ${task.runId},
            ${task.title},
            ${task.slug},
            ${task.kind},
            ${task.brief},
            ${task.why},
            ${task.projectId ?? null},
            ${task.threadId ?? null},
            ${task.worktreePath ?? null},
            ${task.branch ?? null},
            ${task.phase},
            ${task.statusMessage ?? null},
            ${task.currentProviderInstanceId ?? null},
            ${task.currentModel ?? null},
            ${task.handoffCount},
            ${task.filesChanged},
            ${task.insertions},
            ${task.deletions},
            ${task.specMarkdown ?? null},
            ${task.doneMarkdown ?? null},
            ${task.createdAt},
            ${task.updatedAt}
          )
        `.pipe(Effect.as(task), Effect.orDie),
      ),

      updateTask: Effect.fn("NightshiftRepository.updateTask")(function* (input) {
        yield* sql`UPDATE nightshift_tasks SET updated_at = ${input.updatedAt} WHERE id = ${input.id}`;
        if (input.threadId !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET thread_id = ${input.threadId} WHERE id = ${input.id}`;
        }
        if (input.worktreePath !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET worktree_path = ${input.worktreePath} WHERE id = ${input.id}`;
        }
        if (input.branch !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET branch = ${input.branch} WHERE id = ${input.id}`;
        }
        if (input.phase !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET phase = ${input.phase} WHERE id = ${input.id}`;
        }
        if (input.statusMessage !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET status_message = ${input.statusMessage} WHERE id = ${input.id}`;
        }
        if (input.currentProviderInstanceId !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET current_provider_instance_id = ${input.currentProviderInstanceId} WHERE id = ${input.id}`;
        }
        if (input.currentModel !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET current_model = ${input.currentModel} WHERE id = ${input.id}`;
        }
        if (input.handoffCount !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET handoff_count = ${input.handoffCount} WHERE id = ${input.id}`;
        }
        if (input.filesChanged !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET files_changed = ${input.filesChanged} WHERE id = ${input.id}`;
        }
        if (input.insertions !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET insertions = ${input.insertions} WHERE id = ${input.id}`;
        }
        if (input.deletions !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET deletions = ${input.deletions} WHERE id = ${input.id}`;
        }
        if (input.specMarkdown !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET spec_md = ${input.specMarkdown} WHERE id = ${input.id}`;
        }
        if (input.doneMarkdown !== undefined) {
          yield* sql`UPDATE nightshift_tasks SET done_md = ${input.doneMarkdown} WHERE id = ${input.id}`;
        }
      }, Effect.orDie),

      getTask: Effect.fn("NightshiftRepository.getTask")((id) =>
        sql<TaskRow>`SELECT * FROM nightshift_tasks WHERE id = ${id}`.pipe(
          Effect.map((rows) => (rows[0] ? toTask(rows[0]) : null)),
          Effect.orDie,
        ),
      ),

      listTasksForRun,

      appendEvent: Effect.fn("NightshiftRepository.appendEvent")(function* (input) {
        yield* sql`
            INSERT INTO nightshift_events (
              run_id, task_id, ts, kind, provider_instance_id, message
            ) VALUES (
              ${input.runId},
              ${input.taskId ?? null},
              ${input.ts},
              ${input.kind},
              ${input.providerInstanceId ?? null},
              ${input.message}
            )
          `;
        const rows = yield* sql<EventRow>`
            SELECT * FROM nightshift_events
            WHERE id = last_insert_rowid()
          `;
        return rows[0]
          ? toEvent(rows[0])
          : {
              id: 0,
              runId: input.runId,
              ...(input.taskId ? { taskId: input.taskId } : {}),
              ts: input.ts,
              kind: input.kind,
              ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
              message: input.message,
            };
      }, Effect.orDie),

      listEventsForRun,
    });
  }),
);
