import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  NightshiftEventKind,
  NightshiftRun,
  NightshiftRunStatus,
  NightshiftTask,
  NightshiftTaskActionKind,
  NightshiftTaskId,
  NightshiftTaskKind,
  NightshiftTaskPhase,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  ChevronDownIcon,
  ExternalLinkIcon,
  FileTextIcon,
  GitBranchIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

interface MorningReportPanelProps {
  readonly environmentId: EnvironmentId;
  readonly activeRun: NightshiftRun | null;
  readonly recentRuns: ReadonlyArray<NightshiftRun>;
  readonly nowMs: number;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onTaskAction: (
    taskId: NightshiftTaskId,
    action: NightshiftTaskActionKind,
  ) => Promise<void>;
}

function formatDuration(startedAt: string, endedAt: string | undefined, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "0m";
  const elapsedMinutes = Math.max(0, Math.floor((endMs - startMs) / 60_000));
  if (elapsedMinutes < 1) return "<1m";
  if (elapsedMinutes < 60) return `${elapsedMinutes}m`;
  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatTimestampShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatEventTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function phaseBadgeVariant(
  phase: NightshiftTaskPhase,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (phase) {
    case "done":
      return "success";
    case "grilling":
    case "building":
      return "info";
    case "paused":
      return "warning";
    case "failed":
      return "error";
    case "queued":
      return "secondary";
  }
}

function runStatusVariant(
  status: NightshiftRunStatus,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (status) {
    case "running":
      return "info";
    case "waiting_reset":
      return "warning";
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "stopped":
      return "secondary";
  }
}

function eventKindVariant(
  kind: NightshiftEventKind,
): "success" | "info" | "warning" | "error" | "secondary" {
  switch (kind) {
    case "task_done":
    case "run_completed":
      return "success";
    case "task_failed":
    case "safety_blocked":
      return "error";
    case "limit_hit":
    case "waiting_reset":
    case "handoff":
      return "warning";
    case "run_started":
    case "picked":
    case "phase_changed":
    case "checkpoint":
    case "reclaimed":
      return "info";
    case "run_stopped":
    case "mined":
    case "note":
      return "secondary";
  }
}

function kindBadgeVariant(kind: NightshiftTaskKind): "info" | "secondary" | "warning" {
  switch (kind) {
    case "build":
      return "info";
    case "research":
      return "secondary";
    case "fix":
      return "warning";
  }
}

function MarkdownPreviewSection({
  title,
  content,
}: {
  readonly title: string;
  readonly content: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/70">
        <span className="inline-flex items-center gap-1.5">
          <FileTextIcon className="size-3.5 text-muted-foreground" />
          {title}
        </span>
        <ChevronDownIcon
          className={cn(
            "size-3.5 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <pre className="mt-1.5 max-h-64 overflow-auto rounded-lg border border-border/70 bg-background p-3 font-mono text-xs whitespace-pre-wrap text-foreground">
          {content}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function TaskCard({
  environmentId,
  task,
  canOperate,
  busy,
  onTaskAction,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: NightshiftTask;
  readonly canOperate: boolean;
  readonly busy: boolean;
  readonly onTaskAction: (
    taskId: NightshiftTaskId,
    action: NightshiftTaskActionKind,
  ) => Promise<void>;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const phaseLabel = (phase: NightshiftTaskPhase) => {
    switch (phase) {
      case "queued":
        return gt`Queued`;
      case "grilling":
        return gt`Grilling`;
      case "building":
        return gt`Building`;
      case "done":
        return gt`Done`;
      case "paused":
        return gt`Paused`;
      case "failed":
        return gt`Failed`;
    }
  };

  const kindLabel = (kind: NightshiftTaskKind) => {
    switch (kind) {
      case "build":
        return gt`Build`;
      case "research":
        return gt`Research`;
      case "fix":
        return gt`Fix`;
    }
  };

  const openThread = () => {
    if (!task.threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, task.threadId)),
    });
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={phaseBadgeVariant(task.phase)} size="sm">
              {phaseLabel(task.phase)}
            </Badge>
            <Badge variant={kindBadgeVariant(task.kind)} size="sm">
              {kindLabel(task.kind)}
            </Badge>
            {task.handoffCount > 0 ? (
              <Badge variant="outline" size="sm">
                <T>
                  <Var>{task.handoffCount}</Var> handoffs
                </T>
              </Badge>
            ) : null}
            {task.currentProviderInstanceId ? (
              <span className="font-mono text-2xs text-muted-foreground">
                {task.currentProviderInstanceId}
                {task.currentModel ? ` / ${task.currentModel}` : ""}
              </span>
            ) : null}
          </div>
          <h3 className="text-sm font-medium text-foreground">{task.title}</h3>
          {task.why ? <p className="text-xs text-muted-foreground">{task.why}</p> : null}
          {task.statusMessage ? (
            <p className="text-xs text-foreground/80">{task.statusMessage}</p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {task.threadId ? (
            <Button size="xs" variant="outline" onClick={openThread}>
              <ExternalLinkIcon />
              <T>Open Thread</T>
            </Button>
          ) : null}

          <Button
            size="xs"
            variant="secondary"
            disabled={!canOperate || busy}
            onClick={() => void onTaskAction(task.id, "continue")}
          >
            <RotateCcwIcon />
            <T>Continue Next Night</T>
          </Button>

          {confirmingDiscard ? (
            <div className="flex items-center gap-1">
              <Button
                size="xs"
                variant="destructive"
                disabled={!canOperate || busy}
                onClick={() => {
                  setConfirmingDiscard(false);
                  void onTaskAction(task.id, "discard");
                }}
              >
                <T>Confirm Discard</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirmingDiscard(false)}
              >
                <T>Cancel</T>
              </Button>
            </div>
          ) : (
            <Button
              size="xs"
              variant="ghost-destructive"
              disabled={!canOperate || busy}
              onClick={() => setConfirmingDiscard(true)}
            >
              <Trash2Icon />
              <T>Discard</T>
            </Button>
          )}
        </div>
      </div>

      {task.branch || task.worktreePath || task.filesChanged > 0 ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
          {task.branch ? (
            <span className="inline-flex items-center gap-1 font-mono text-foreground">
              <GitBranchIcon className="size-3.5 text-muted-foreground" />
              {task.branch}
            </span>
          ) : null}
          {task.worktreePath ? (
            <span className="truncate font-mono text-2xs">{task.worktreePath}</span>
          ) : null}
          <span className="ml-auto inline-flex items-center gap-2 font-mono text-2xs tabular-nums">
            <span>
              <T>
                <Var>{task.filesChanged}</Var> files
              </T>
            </span>
            <span className="text-success-foreground">+{task.insertions}</span>
            <span className="text-destructive-foreground">-{task.deletions}</span>
          </span>
        </div>
      ) : null}

      {task.specMarkdown || task.doneMarkdown ? (
        <div className="flex flex-col gap-2">
          {task.specMarkdown ? (
            <MarkdownPreviewSection title={gt`SPEC.md`} content={task.specMarkdown} />
          ) : null}
          {task.doneMarkdown ? (
            <MarkdownPreviewSection title={gt`DONE.md`} content={task.doneMarkdown} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function MorningReportPanel({
  environmentId,
  activeRun,
  recentRuns,
  nowMs,
  canOperate,
  busy,
  onTaskAction,
}: MorningReportPanelProps) {
  const gt = useGT();
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [replayState, setReplayState] = useState<{
    readonly runId: string;
    readonly visibleCount: number;
    readonly active: boolean;
  } | null>(null);

  const runs: NightshiftRun[] = [];
  const seenRunIds = new Set<string>();
  if (activeRun) {
    runs.push(activeRun);
    seenRunIds.add(activeRun.id);
  }
  for (const run of recentRuns) {
    if (!seenRunIds.has(run.id)) {
      runs.push(run);
      seenRunIds.add(run.id);
    }
  }

  const selectedRun =
    (selectedRunId ? runs.find((run) => run.id === selectedRunId) : null) ?? runs[0] ?? null;

  const isReplayingThisRun =
    replayState !== null &&
    selectedRun !== null &&
    replayState.runId === selectedRun.id &&
    replayState.active;

  const totalEvents = selectedRun?.events.length ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- advances the ~10s Replay Night timer across selectedRun.events while playback is active
  useEffect(() => {
    if (!isReplayingThisRun || totalEvents === 0) return;
    const stepMs = Math.max(120, Math.floor(10_000 / totalEvents));
    const timer = window.setInterval(() => {
      setReplayState((current) => {
        if (!current || !current.active) return current;
        const nextCount = current.visibleCount + 1;
        if (nextCount >= totalEvents) {
          return { ...current, visibleCount: totalEvents, active: false };
        }
        return { ...current, visibleCount: nextCount };
      });
    }, stepMs);
    return () => window.clearInterval(timer);
  }, [isReplayingThisRun, totalEvents]);

  if (!selectedRun) {
    return (
      <div className="rounded-xl border border-dashed border-border bg-card/50 p-8 text-center">
        <p className="text-sm font-medium text-foreground">
          <T>No overnight runs yet</T>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          <T>
            Click Start Night above or enable the nightly schedule to produce your first Morning
            Report.
          </T>
        </p>
      </div>
    );
  }

  const doneCount = selectedRun.tasks.filter((task) => task.phase === "done").length;
  const inProgressCount = selectedRun.tasks.filter(
    (task) =>
      task.phase === "grilling" ||
      task.phase === "building" ||
      task.phase === "queued" ||
      task.phase === "paused",
  ).length;
  const failedCount = selectedRun.tasks.filter((task) => task.phase === "failed").length;
  const handoffTotal = selectedRun.tasks.reduce((sum, task) => sum + task.handoffCount, 0);
  const durationLabel = formatDuration(selectedRun.startedAt, selectedRun.endedAt, nowMs);

  const taskTitleById = new Map(selectedRun.tasks.map((task) => [task.id, task.title]));

  const activeReplayForRun =
    replayState !== null && replayState.runId === selectedRun.id ? replayState : null;
  const visibleEvents =
    activeReplayForRun !== null
      ? selectedRun.events.slice(0, activeReplayForRun.visibleCount)
      : selectedRun.events;
  const replayPercent =
    activeReplayForRun !== null && totalEvents > 0
      ? Math.min(100, Math.round((activeReplayForRun.visibleCount / totalEvents) * 100))
      : 100;

  const runStatusLabel = (status: NightshiftRunStatus) => {
    switch (status) {
      case "running":
        return gt`Running`;
      case "waiting_reset":
        return gt`Waiting for reset`;
      case "completed":
        return gt`Completed`;
      case "stopped":
        return gt`Stopped`;
      case "failed":
        return gt`Failed`;
    }
  };

  const eventKindLabel = (kind: NightshiftEventKind) => {
    switch (kind) {
      case "run_started":
        return gt`Run started`;
      case "run_stopped":
        return gt`Run stopped`;
      case "run_completed":
        return gt`Completed`;
      case "mined":
        return gt`Mined`;
      case "picked":
        return gt`Picked`;
      case "phase_changed":
        return gt`Phase`;
      case "checkpoint":
        return gt`Checkpoint`;
      case "limit_hit":
        return gt`Limit hit`;
      case "handoff":
        return gt`Handoff`;
      case "waiting_reset":
        return gt`Waiting reset`;
      case "reclaimed":
        return gt`Reclaimed`;
      case "task_done":
        return gt`Task done`;
      case "task_failed":
        return gt`Task failed`;
      case "safety_blocked":
        return gt`Safety blocked`;
      case "note":
        return gt`Note`;
    }
  };

  const startReplay = () => {
    if (totalEvents === 0) return;
    setReplayState({
      runId: selectedRun.id,
      visibleCount: 1,
      active: totalEvents > 1,
    });
  };

  const stopReplay = () => {
    setReplayState(null);
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Morning Report</T>
          </h2>
          <Badge variant={runStatusVariant(selectedRun.status)}>
            {runStatusLabel(selectedRun.status)}
          </Badge>
          <span className="text-xs text-muted-foreground">
            {selectedRun.triggerKind === "scheduled" ? gt`Scheduled` : gt`Manual`} ·{" "}
            {formatTimestampShort(selectedRun.startedAt)}
          </span>
        </div>

        {runs.length > 1 ? (
          <Select
            value={selectedRun.id}
            onValueChange={(value) => {
              if (value) {
                setSelectedRunId(value);
                setReplayState(null);
              }
            }}
          >
            <SelectTrigger size="compact" className="w-auto min-w-56" aria-label={gt`Select run`}>
              <SelectValue>
                {activeRun?.id === selectedRun.id
                  ? gt`Active run (${{ time: formatTimestampShort(selectedRun.startedAt) }})`
                  : formatTimestampShort(selectedRun.startedAt)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {runs.map((run) => (
                <SelectItem key={run.id} value={run.id}>
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      {activeRun?.id === run.id
                        ? gt`Active: ${{ time: formatTimestampShort(run.startedAt) }}`
                        : formatTimestampShort(run.startedAt)}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {runStatusLabel(run.status)}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <dt className="text-xs text-muted-foreground">
            <T>Done</T>
          </dt>
          <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">{doneCount}</dd>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <dt className="text-xs text-muted-foreground">
            <T>In Progress</T>
          </dt>
          <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
            {inProgressCount}
          </dd>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <dt className="text-xs text-muted-foreground">
            <T>Failed</T>
          </dt>
          <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
            {failedCount}
          </dd>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <dt className="text-xs text-muted-foreground">
            <T>Handoffs</T>
          </dt>
          <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
            {handoffTotal}
          </dd>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
          <dt className="text-xs text-muted-foreground">
            <T>Duration</T>
          </dt>
          <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums">
            {durationLabel}
          </dd>
        </div>
      </dl>

      {selectedRun.reportMarkdown.trim().length > 0 ? (
        <MarkdownPreviewSection
          title={gt`Run Summary Report`}
          content={selectedRun.reportMarkdown}
        />
      ) : null}

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">
            <T>Tasks</T>
          </h3>
          <span className="text-xs text-muted-foreground tabular-nums">
            <T>
              <Var>{selectedRun.tasks.length}</Var> total
            </T>
          </span>
        </div>

        {selectedRun.tasks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card/50 p-5 text-center text-xs text-muted-foreground">
            <T>No tasks dispatched in this run yet.</T>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {selectedRun.tasks.map((task) => (
              <TaskCard
                key={task.id}
                environmentId={environmentId}
                task={task}
                canOperate={canOperate}
                busy={busy}
                onTaskAction={onTaskAction}
              />
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">
              <T>Event Timeline</T>
            </h3>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {visibleEvents.length} / {totalEvents}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {isReplayingThisRun ? (
              <Button size="xs" variant="outline" onClick={stopReplay}>
                <SquareIcon />
                <T>Stop Replay</T>
              </Button>
            ) : (
              <Button
                size="xs"
                variant="outline"
                disabled={totalEvents === 0}
                onClick={startReplay}
              >
                <PlayIcon />
                <T>Replay Night</T>
              </Button>
            )}
          </div>
        </div>

        {activeReplayForRun !== null ? (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${replayPercent}%` }}
            />
          </div>
        ) : null}

        {visibleEvents.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card/50 p-5 text-center text-xs text-muted-foreground">
            <T>No events recorded yet.</T>
          </div>
        ) : (
          <ol className="flex flex-col divide-y divide-border/60 rounded-xl border border-border bg-card">
            {visibleEvents.map((event) => {
              const taskTitle = event.taskId ? taskTitleById.get(event.taskId) : undefined;
              return (
                <li
                  key={event.id}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3.5 py-2.5 text-xs"
                >
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                    {formatEventTime(event.ts)}
                  </span>
                  <Badge variant={eventKindVariant(event.kind)} size="sm">
                    {eventKindLabel(event.kind)}
                  </Badge>
                  {event.providerInstanceId ? (
                    <span className="font-mono text-2xs text-muted-foreground">
                      {event.providerInstanceId}
                    </span>
                  ) : null}
                  {taskTitle ? (
                    <span className="font-medium text-foreground">{taskTitle}</span>
                  ) : null}
                  <span className="min-w-0 flex-1 text-foreground/90">{event.message}</span>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
