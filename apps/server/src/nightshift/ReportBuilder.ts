import type {
  NightshiftEvent,
  NightshiftRun,
  NightshiftTask,
  NightshiftTaskPhase,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const MAX_SLUG_LENGTH = 42;
const MAX_EXCERPT_LINES = 20;
const MAX_EXCERPT_CHARS = 2_000;
const MAX_TIMELINE_EVENTS = 60;

export function slugifyTaskTitle(title: string, existingSlugs: ReadonlySet<string>): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");

  const base = ascii.slice(0, MAX_SLUG_LENGTH).replace(/-+$/gu, "") || "task";
  if (!existingSlugs.has(base)) {
    return base;
  }

  let suffixIndex = 2;
  while (true) {
    const suffix = `-${suffixIndex}`;
    const maxPrefixLength = Math.max(1, MAX_SLUG_LENGTH - suffix.length);
    const prefix = base.slice(0, maxPrefixLength).replace(/-+$/gu, "") || "task";
    const candidate = `${prefix}${suffix}`;
    if (!existingSlugs.has(candidate)) {
      return candidate;
    }
    suffixIndex += 1;
  }
}

function formatDateIso(iso: string): string {
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) {
    return iso.slice(0, 10) || "unknown-date";
  }
  return DateTime.formatIso(parsed.value).slice(0, 10);
}

function formatTimeUtc(iso: string): string {
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) {
    return iso;
  }
  return `${DateTime.formatIso(parsed.value).slice(11, 19)} UTC`;
}

function formatDuration(startedAt: string, endedAt: string | undefined): string {
  if (!endedAt) return "in progress";
  const start = DateTime.make(startedAt);
  const end = DateTime.make(endedAt);
  if (Option.isNone(start) || Option.isNone(end)) {
    return "unknown";
  }
  const startMs = DateTime.toEpochMillis(start.value);
  const endMs = DateTime.toEpochMillis(end.value);
  if (endMs < startMs) {
    return "unknown";
  }

  const totalSeconds = Math.floor((endMs - startMs) / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes}m`;
  }
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function phaseBadge(phase: NightshiftTaskPhase): string {
  switch (phase) {
    case "done":
      return "[DONE]";
    case "building":
      return "[BUILDING]";
    case "grilling":
      return "[GRILLING]";
    case "paused":
      return "[PAUSED]";
    case "queued":
      return "[QUEUED]";
    case "failed":
      return "[FAILED]";
  }
}

function buildProviderTrail(task: NightshiftTask, events: ReadonlyArray<NightshiftEvent>): string {
  const trail: Array<string> = [];
  for (const event of events) {
    if (event.taskId !== task.id || !event.providerInstanceId) continue;
    if (trail.at(-1) !== event.providerInstanceId) {
      trail.push(event.providerInstanceId);
    }
  }
  if (task.currentProviderInstanceId && trail.at(-1) !== task.currentProviderInstanceId) {
    trail.push(task.currentProviderInstanceId);
  }
  if (trail.length === 0) {
    return "none";
  }
  const joined = trail.join(" -> ");
  return task.currentModel ? `${joined} (model: ${task.currentModel})` : joined;
}

function buildExcerpt(markdown: string): string {
  const trimmed = markdown.trim();
  if (trimmed.length === 0) return "";
  const allLines = trimmed.split(/\r?\n/u);
  const selected = allLines.slice(0, MAX_EXCERPT_LINES);
  let body = selected.join("\n");
  let truncated = allLines.length > MAX_EXCERPT_LINES;
  if (body.length > MAX_EXCERPT_CHARS) {
    body = body.slice(0, MAX_EXCERPT_CHARS).trimEnd();
    truncated = true;
  }
  const quotedLines = body.split("\n").map((line) => (line.length > 0 ? `> ${line}` : ">"));
  if (truncated) {
    quotedLines.push("> ...");
  }
  return quotedLines.join("\n");
}

function formatDiffStats(task: NightshiftTask): string {
  const fileLabel =
    task.filesChanged === 1 ? "1 file changed" : `${task.filesChanged} files changed`;
  return `${fileLabel}, +${task.insertions} / -${task.deletions}`;
}

export function buildMorningReportMarkdown(run: NightshiftRun): string {
  const dateStr = formatDateIso(run.startedAt);
  const effectiveEnd = run.endedAt ?? run.events.at(-1)?.ts;
  const durationStr = formatDuration(
    run.startedAt,
    run.endedAt ??
      (run.status === "running" || run.status === "waiting_reset" ? undefined : effectiveEnd),
  );

  const doneCount = run.tasks.filter((task) => task.phase === "done").length;
  const activeOrPausedCount = run.tasks.filter(
    (task) => task.phase === "building" || task.phase === "paused" || task.phase === "grilling",
  ).length;
  const queuedCount = run.tasks.filter((task) => task.phase === "queued").length;
  const failedCount = run.tasks.filter((task) => task.phase === "failed").length;
  const totalHandoffs = run.tasks.reduce((sum, task) => sum + task.handoffCount, 0);

  const lines: Array<string> = [
    `# Nightshift Morning Report: ${dateStr}`,
    "",
    `- Status: \`${run.status}\` (trigger: \`${run.triggerKind}\`)`,
    `- Started: \`${run.startedAt}\``,
    `- Wake target: \`${run.wakeAt}\``,
  ];

  if (run.endedAt) {
    lines.push(`- Ended: \`${run.endedAt}\``);
  }
  lines.push(`- Duration: ${durationStr}`);

  const countParts = [
    `${doneCount} done`,
    `${activeOrPausedCount} building/paused`,
    `${failedCount} failed`,
  ];
  if (queuedCount > 0) {
    countParts.push(`${queuedCount} queued`);
  }
  countParts.push(`${totalHandoffs} total handoffs`);
  lines.push(`- Summary: ${countParts.join(", ")} (${run.tasks.length} tasks total)`);

  lines.push("", "## Tasks");

  if (run.tasks.length === 0) {
    lines.push("", "No tasks were recorded for this run.");
  } else {
    for (const [index, task] of run.tasks.entries()) {
      const providerTrail = buildProviderTrail(task, run.events);
      lines.push("", `### ${index + 1}. ${phaseBadge(task.phase)} ${task.title}`, "");
      lines.push(`- Kind: \`${task.kind}\``);
      lines.push(`- Providers: ${providerTrail} (handoffs: ${task.handoffCount})`);
      if (task.branch) {
        lines.push(`- Branch: \`${task.branch}\` (local only, nothing pushed)`);
      }
      if (task.worktreePath) {
        lines.push(`- Folder: \`${task.worktreePath}\``);
      }
      lines.push(`- Diff: ${formatDiffStats(task)}`);
      if (task.why.trim().length > 0) {
        lines.push(`- Why: ${task.why.trim()}`);
      }
      if (task.statusMessage && task.statusMessage.trim().length > 0) {
        lines.push(`- Note: ${task.statusMessage.trim()}`);
      }

      const doneExcerpt = task.doneMarkdown ? buildExcerpt(task.doneMarkdown) : "";
      const specExcerpt = !doneExcerpt && task.specMarkdown ? buildExcerpt(task.specMarkdown) : "";

      if (doneExcerpt) {
        lines.push("", "Summary (`DONE.md`):", "", doneExcerpt);
      } else if (specExcerpt) {
        lines.push("", "Spec excerpt (`SPEC.md`):", "", specExcerpt);
      }
    }
  }

  lines.push("", "## Timeline");

  if (run.events.length === 0) {
    lines.push("", "No events recorded.");
  } else {
    const taskTitleById = new Map<string, string>(run.tasks.map((task) => [task.id, task.slug]));
    const eventsToShow =
      run.events.length > MAX_TIMELINE_EVENTS ? run.events.slice(-MAX_TIMELINE_EVENTS) : run.events;

    lines.push("");
    if (run.events.length > MAX_TIMELINE_EVENTS) {
      lines.push(`_Showing latest ${eventsToShow.length} of ${run.events.length} events._`, "");
    }

    for (const event of eventsToShow) {
      const providerPart = event.providerInstanceId ? ` (${event.providerInstanceId})` : "";
      const taskSlug = event.taskId ? (taskTitleById.get(event.taskId) ?? event.taskId) : undefined;
      const taskPart = taskSlug ? ` [${taskSlug}]` : "";
      lines.push(
        `- \`${formatTimeUtc(event.ts)}\` \`${event.kind}\`${providerPart}${taskPart}: ${event.message}`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
