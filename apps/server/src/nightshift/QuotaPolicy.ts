import {
  isProviderAvailable,
  type NightshiftConfig,
  type NightshiftProviderQuotaStatus,
  type NightshiftProviderSlot,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface EvaluateProviderSlotQuotaInput {
  readonly slot: NightshiftProviderSlot;
  readonly priorityIndex: number;
  readonly provider: ServerProvider | undefined;
  readonly nowMs: number;
  readonly wakeAtMs: number;
  readonly runtimeBlockedUntilMs?: number | undefined;
}

export interface EvaluateAllProviderQuotasInput {
  readonly config: NightshiftConfig;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
  readonly wakeAtMs: number;
  readonly runtimeBlocks?: ReadonlyMap<string, number> | undefined;
}

export interface RateLimitDetectionResult {
  readonly hit: boolean;
  readonly resetsAtMs?: number;
}

type ModelFamily = "gemini" | "claude" | "gpt";
type WindowGroup = "gemini" | "claude" | "gpt" | "claude_gpt";

interface EvaluatedWindow {
  readonly kind: "session" | "weekly" | "monthly";
  readonly label: string;
  readonly remainingPercent: number;
  readonly activeFloorPercent: number;
  readonly resetsAt: string | undefined;
  readonly resetsAtMs: number | undefined;
}

const NO_LIVE_PROBE_REASON = "No live quota probe; will run until provider reports a limit";

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;

const RATE_LIMIT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bRESOURCE_EXHAUSTED\b/i,
  /\bquota\s+limit\b/i,
  /\bout\s+of\s+quota\b/i,
  /\bquota\s+(?:has\s+been\s+)?exceeded\b/i,
  /\b5[\s-]?hour\s+(?:usage\s+)?limit\b/i,
  /you['’]?ve\s+hit\s+your\s+usage\s+limit/i,
  /\bhit\s+your\s+(?:chat|codex|plan\s+)?usage\s+limit\b/i,
  /\bclaude\s+ai\s+usage\s+limit\b/i,
  /\busage\s+limit(?:\s+reached|\s+exceeded)?\b/i,
  /\b\d+[\s-]?hour\s+(?:usage\s+)?limit\b/i,
  /\bweekly\s+(?:usage\s+)?limit\b/i,
  /\brate\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bsubscription_sharing_usage_limit_exceeded\b/i,
  /\busage_limit_reached\b/i,
];

const ISO_TIMESTAMP_PATTERN =
  /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2}))\b/g;

const RELATIVE_HOURS_AND_MINUTES_PATTERN =
  /\b(?:in|after)\s+(\d+)\s*(?:hours?|hrs?|h)\s*(?:and\s+)?(\d+)\s*(?:minutes?|mins?|min|m)\b/i;

const RELATIVE_SINGLE_UNIT_PATTERN =
  /\b(?:in|after)\s+(\d+)\s*(hours?|hrs?|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/i;

const DATED_RESET_TIME_PATTERN =
  /\b(?:resets?(?:\s+at)?|try\s+again\s+at|available\s+at|until)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?:(?:\s*\(([A-Za-z_]+\/[A-Za-z0-9_+-]+|UTC|GMT)\))|(?:\s+(UTC|GMT)\b))?/i;

const CLOCK_RESET_TIME_PATTERN =
  /\b(?:resets?(?:\s+at)?|try\s+again\s+at|available\s+at|until)\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?:(?:\s*\(([A-Za-z_]+\/[A-Za-z0-9_+-]+|UTC|GMT)\))|(?:\s+(UTC|GMT)\b))?/i;

const PIPE_UNIX_SECONDS_PATTERN = /\|(\d{10})(?:\b|$)/;

function parseIsoToMillis(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
}

function formatMillisAsIso(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const dt = DateTime.make(ms);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function clampRemainingPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function detectModelFamily(model: string): ModelFamily | undefined {
  const lower = model.toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (/(?:claude|opus|sonnet|haiku)/.test(lower)) return "claude";
  if (/(?:gpt|codex|(?:^|[/._-])o[134](?:[-._/]|$))/.test(lower)) return "gpt";
  return undefined;
}

function detectWindowGroup(
  window: Pick<ServerProviderUsageWindow, "id" | "label">,
): WindowGroup | undefined {
  const idLower = window.id.toLowerCase();
  const labelLower = window.label.toLowerCase();

  const mentionsGemini = /^gemini(?:[-_]|$)/.test(idLower) || /\bgemini\b/.test(labelLower);
  const mentionsClaude = /^claude(?:[-_]|$)/.test(idLower) || /\bclaude\b/.test(labelLower);
  const mentionsGpt = /^gpt(?:[-_]|$)/.test(idLower) || /\bgpt\b/.test(labelLower);
  const mentions3p =
    /^3p(?:[-_]|$)/.test(idLower) || /\b3p\b/.test(labelLower) || /third[- ]party/.test(labelLower);

  if (mentionsGemini && !mentionsClaude && !mentionsGpt && !mentions3p) {
    return "gemini";
  }
  if ((mentionsClaude && mentionsGpt) || mentions3p) {
    return "claude_gpt";
  }
  if (mentionsClaude && !mentionsGemini) {
    return "claude";
  }
  if (mentionsGpt && !mentionsGemini) {
    return "gpt";
  }
  return undefined;
}

function windowMatchesModelFamily(group: WindowGroup, family: ModelFamily): boolean {
  switch (group) {
    case "gemini":
      return family === "gemini";
    case "claude_gpt":
      return family === "claude" || family === "gpt";
    case "claude":
      return family === "claude";
    case "gpt":
      return family === "gpt";
  }
}

function filterWindowsForSlot(
  provider: ServerProvider,
  slotModel: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  const resolvedModel =
    provider.models.find((entry) => entry.aliases?.includes(slotModel))?.slug ?? slotModel;
  const slotModelLower = slotModel.toLowerCase();
  const resolvedModelLower = resolvedModel.toLowerCase();
  const modelFamily = detectModelFamily(resolvedModel) ?? detectModelFamily(slotModel);
  const providerPrefix = resolvedModel.includes("/")
    ? resolvedModel.split("/")[0]?.toLowerCase()
    : undefined;

  return windows.filter((window) => {
    if (window.modelIds !== undefined && window.modelIds.length > 0) {
      return window.modelIds.some((id) => {
        const lower = id.toLowerCase();
        return lower === slotModelLower || lower === resolvedModelLower;
      });
    }

    if (
      window.providerIds !== undefined &&
      window.providerIds.length > 0 &&
      providerPrefix !== undefined
    ) {
      if (!window.providerIds.some((id) => id.toLowerCase() === providerPrefix)) {
        return false;
      }
    }

    if (provider.driver === "claudeAgent" && window.id.startsWith("seven_day_")) {
      const scope = window.id.slice("seven_day_".length).toLowerCase();
      const normalizedModel = resolvedModelLower.replace(/[^a-z0-9]+/g, "_");
      return normalizedModel.includes(scope);
    }

    const group = detectWindowGroup(window);
    if (group === undefined || modelFamily === undefined) {
      return true;
    }
    return windowMatchesModelFamily(group, modelFamily);
  });
}

function evaluateWindow(
  window: ServerProviderUsageWindow,
  kind: "session" | "weekly" | "monthly",
  slot: NightshiftProviderSlot,
  nowMs: number,
  wakeAtMs: number,
): EvaluatedWindow {
  const resetsAtMs = parseIsoToMillis(window.resetsAt);
  const resetAlreadyPassed = resetsAtMs !== undefined && resetsAtMs <= nowMs;
  const remainingPercent = resetAlreadyPassed
    ? 100
    : clampRemainingPercent(100 - window.usedPercent);
  const resetsBeforeWake = resetsAtMs !== undefined && resetsAtMs <= wakeAtMs;
  const activeFloorPercent =
    kind === "session"
      ? resetsBeforeWake
        ? slot.sessionResetBurnFloorPercent
        : slot.sessionKeepFloorPercent
      : resetsBeforeWake
        ? slot.sessionResetBurnFloorPercent
        : slot.longWindowFloorPercent;

  return {
    kind,
    label: window.label,
    remainingPercent,
    activeFloorPercent,
    resetsAt: window.resetsAt,
    resetsAtMs,
  };
}

function windowConstraintSeverity(window: EvaluatedWindow): number {
  if (window.remainingPercent <= 0) return 0;
  if (window.remainingPercent <= window.activeFloorPercent) return 1;
  return 2;
}

function pickRepresentativeWindow(
  windows: ReadonlyArray<EvaluatedWindow>,
): EvaluatedWindow | undefined {
  let best: EvaluatedWindow | undefined;
  for (const current of windows) {
    if (!best) {
      best = current;
      continue;
    }
    const currentSeverity = windowConstraintSeverity(current);
    const bestSeverity = windowConstraintSeverity(best);
    if (currentSeverity < bestSeverity) {
      best = current;
      continue;
    }
    if (currentSeverity > bestSeverity) {
      continue;
    }
    const currentMargin = current.remainingPercent - current.activeFloorPercent;
    const bestMargin = best.remainingPercent - best.activeFloorPercent;
    if (
      currentMargin < bestMargin ||
      (currentMargin === bestMargin && current.remainingPercent < best.remainingPercent)
    ) {
      best = current;
    }
  }
  return best;
}

function earliestBlockingResetIso(
  windows: ReadonlyArray<EvaluatedWindow>,
  nowMs: number,
): string | undefined {
  let earliestMs: number | undefined;
  let earliestIso: string | undefined;
  for (const window of windows) {
    if (window.resetsAtMs === undefined || window.resetsAt === undefined) continue;
    if (window.resetsAtMs <= nowMs) continue;
    if (earliestMs === undefined || window.resetsAtMs < earliestMs) {
      earliestMs = window.resetsAtMs;
      earliestIso = window.resetsAt;
    }
  }
  return earliestIso;
}

function kindDisplayName(kind: EvaluatedWindow["kind"]): string {
  switch (kind) {
    case "session":
      return "Session";
    case "weekly":
      return "Weekly";
    case "monthly":
      return "Monthly";
  }
}

function buildWindowSummaryFields(
  session: EvaluatedWindow | undefined,
  longWindow: EvaluatedWindow | undefined,
): Partial<NightshiftProviderQuotaStatus> {
  return {
    ...(session !== undefined
      ? {
          sessionRemainingPercent: session.remainingPercent,
          activeSessionFloorPercent: session.activeFloorPercent,
          ...(session.resetsAt !== undefined ? { sessionResetsAt: session.resetsAt } : {}),
        }
      : {}),
    ...(longWindow !== undefined
      ? {
          longWindowKind: longWindow.kind === "monthly" ? "monthly" : "weekly",
          longWindowRemainingPercent: longWindow.remainingPercent,
          activeLongWindowFloorPercent: longWindow.activeFloorPercent,
          ...(longWindow.resetsAt !== undefined ? { longWindowResetsAt: longWindow.resetsAt } : {}),
        }
      : {}),
  };
}

function providerUnavailableReason(provider: ServerProvider | undefined): string | undefined {
  if (!provider) return "Provider not found";
  if (!provider.enabled || provider.status === "disabled") return "Provider is disabled";
  if (!provider.installed) return "Provider is not installed";
  if (!isProviderAvailable(provider))
    return provider.unavailableReason ?? "Provider is unavailable";
  if (provider.status === "error") return provider.message ?? "Provider is in error state";
  if (provider.auth.status === "unauthenticated") return "Provider is not authenticated";
  return undefined;
}

export function evaluateProviderSlotQuota(
  input: EvaluateProviderSlotQuotaInput,
): NightshiftProviderQuotaStatus {
  const { slot, priorityIndex, provider, nowMs, wakeAtMs, runtimeBlockedUntilMs } = input;
  const base = {
    providerInstanceId: slot.providerInstanceId,
    model: slot.model,
    enabled: slot.enabled,
    priorityIndex,
  };

  if (!slot.enabled) {
    return {
      ...base,
      eligibility: "unavailable",
      reason: "Disabled in Night Mode pool",
    };
  }

  const unavailableReason = providerUnavailableReason(provider);
  if (unavailableReason !== undefined || !provider) {
    return {
      ...base,
      eligibility: "unavailable",
      reason: unavailableReason ?? "Provider not found",
    };
  }

  const hasUsableLimits =
    provider.usageLimits !== undefined && provider.usageLimits.unavailable === undefined;
  const filteredWindows = hasUsableLimits
    ? filterWindowsForSlot(provider, slot.model, provider.usageLimits!.windows)
    : [];

  const evaluatedSession: EvaluatedWindow[] = [];
  const evaluatedLong: EvaluatedWindow[] = [];
  for (const window of filteredWindows) {
    if (window.kind === "session") {
      evaluatedSession.push(evaluateWindow(window, "session", slot, nowMs, wakeAtMs));
    } else if (window.kind === "weekly" || window.kind === "monthly") {
      evaluatedLong.push(evaluateWindow(window, window.kind, slot, nowMs, wakeAtMs));
    }
  }

  const summarySession = pickRepresentativeWindow(evaluatedSession);
  const summaryLong = pickRepresentativeWindow(evaluatedLong);
  const summaryFields = buildWindowSummaryFields(summarySession, summaryLong);

  if (runtimeBlockedUntilMs !== undefined && runtimeBlockedUntilMs > nowMs) {
    const nextEligibleAt = formatMillisAsIso(runtimeBlockedUntilMs);
    return {
      ...base,
      ...summaryFields,
      eligibility: "exhausted",
      reason: "Runtime rate limit active until reset",
      ...(nextEligibleAt !== undefined ? { nextEligibleAt } : {}),
    };
  }

  const allEvaluated = [...evaluatedSession, ...evaluatedLong];
  if (!hasUsableLimits || allEvaluated.length === 0) {
    return {
      ...base,
      eligibility: "eligible",
      reason: NO_LIVE_PROBE_REASON,
    };
  }

  const exhaustedWindows = allEvaluated.filter((window) => window.remainingPercent <= 0);
  const reservedWindows = allEvaluated.filter(
    (window) => window.remainingPercent > 0 && window.remainingPercent <= window.activeFloorPercent,
  );

  if (exhaustedWindows.length > 0) {
    const primary = exhaustedWindows[0]!;
    const nextEligibleAt =
      earliestBlockingResetIso(exhaustedWindows, nowMs) ??
      earliestBlockingResetIso(reservedWindows, nowMs);
    return {
      ...base,
      ...summaryFields,
      eligibility: "exhausted",
      reason: `${kindDisplayName(primary.kind)} quota exhausted (${formatPercent(primary.remainingPercent)} remaining)`,
      ...(nextEligibleAt !== undefined ? { nextEligibleAt } : {}),
    };
  }

  if (reservedWindows.length > 0) {
    const primary = pickRepresentativeWindow(reservedWindows) ?? reservedWindows[0]!;
    const nextEligibleAt = earliestBlockingResetIso(reservedWindows, nowMs);
    return {
      ...base,
      ...summaryFields,
      eligibility: "reserved",
      reason: `${kindDisplayName(primary.kind)} quota at reserve floor (${formatPercent(primary.remainingPercent)} remaining, floor ${formatPercent(primary.activeFloorPercent)})`,
      ...(nextEligibleAt !== undefined ? { nextEligibleAt } : {}),
    };
  }

  const reasonParts: string[] = [];
  if (summarySession) {
    reasonParts.push(
      `session ${formatPercent(summarySession.remainingPercent)} remaining, floor ${formatPercent(summarySession.activeFloorPercent)}`,
    );
  }
  if (summaryLong) {
    reasonParts.push(
      `${summaryLong.kind} ${formatPercent(summaryLong.remainingPercent)} remaining, floor ${formatPercent(summaryLong.activeFloorPercent)}`,
    );
  }

  return {
    ...base,
    ...summaryFields,
    eligibility: "eligible",
    reason: `Eligible (${reasonParts.join("; ")})`,
  };
}

export function evaluateAllProviderQuotas(
  input: EvaluateAllProviderQuotasInput,
): ReadonlyArray<NightshiftProviderQuotaStatus> {
  const providerByInstanceId = new Map<string, ServerProvider>();
  for (const provider of input.providers) {
    providerByInstanceId.set(provider.instanceId, provider);
  }

  return input.config.providerPool.map((slot, priorityIndex) => {
    const instanceBlock = input.runtimeBlocks?.get(slot.providerInstanceId);
    const modelBlock = input.runtimeBlocks?.get(`${slot.providerInstanceId}:${slot.model}`);
    const runtimeBlockedUntilMs =
      instanceBlock !== undefined && modelBlock !== undefined
        ? Math.max(instanceBlock, modelBlock)
        : (modelBlock ?? instanceBlock);

    return evaluateProviderSlotQuota({
      slot,
      priorityIndex,
      provider: providerByInstanceId.get(slot.providerInstanceId),
      nowMs: input.nowMs,
      wakeAtMs: input.wakeAtMs,
      runtimeBlockedUntilMs,
    });
  });
}

function resolveZone(
  explicitZoneName: string | undefined,
  fallbackZone: DateTime.TimeZone,
): DateTime.TimeZone {
  if (!explicitZoneName) return fallbackZone;
  const normalized = explicitZoneName === "GMT" ? "UTC" : explicitZoneName;
  return Option.getOrElse(DateTime.zoneMakeNamed(normalized), () => fallbackZone);
}

function resolveHour24(hour: number, meridiem: string | undefined): number | undefined {
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    const isPm = meridiem.toLowerCase() === "pm";
    return (hour % 12) + (isPm ? 12 : 0);
  }
  if (hour < 0 || hour > 23) return undefined;
  return hour;
}

function parseIsoTimestampFromText(text: string, nowMs: number): number | undefined {
  let firstFutureMs: number | undefined;
  let firstAnyMs: number | undefined;
  for (const match of text.matchAll(ISO_TIMESTAMP_PATTERN)) {
    const raw = match[1];
    if (!raw) continue;
    const ms = parseIsoToMillis(raw);
    if (ms === undefined) continue;
    if (firstAnyMs === undefined) firstAnyMs = ms;
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 32), match.index ?? 0);
    if (/(?:resets?|try\s+again|until|after|available)\b/i.test(prefix)) {
      return ms;
    }
    if (ms > nowMs && firstFutureMs === undefined) {
      firstFutureMs = ms;
    }
  }
  return firstFutureMs ?? firstAnyMs;
}

function parseRelativeDurationMs(text: string, nowMs: number): number | undefined {
  const combined = RELATIVE_HOURS_AND_MINUTES_PATTERN.exec(text);
  if (combined) {
    const hours = Number(combined[1]);
    const minutes = Number(combined[2]);
    if (Number.isFinite(hours) && Number.isFinite(minutes) && hours + minutes > 0) {
      return nowMs + (hours * 60 + minutes) * 60_000;
    }
  }

  const single = RELATIVE_SINGLE_UNIT_PATTERN.exec(text);
  if (single) {
    const amount = Number(single[1]);
    const unit = single[2]?.toLowerCase() ?? "";
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    if (unit.startsWith("h")) return nowMs + amount * 3_600_000;
    if (unit.startsWith("m")) return nowMs + amount * 60_000;
    if (unit.startsWith("s")) return nowMs + amount * 1_000;
  }

  return undefined;
}

function parseClockResetMs(
  text: string,
  nowMs: number,
  fallbackZone: DateTime.TimeZone,
): number | undefined {
  const nowDt = DateTime.make(nowMs);
  if (Option.isNone(nowDt)) return undefined;

  const datedMatch = DATED_RESET_TIME_PATTERN.exec(text);
  if (datedMatch) {
    const monthName = datedMatch[1]?.toLowerCase();
    const day = Number(datedMatch[2]);
    const year = Number(datedMatch[3]);
    const rawHour = Number(datedMatch[4]);
    const minute = datedMatch[5] !== undefined ? Number(datedMatch[5]) : 0;
    const meridiem = datedMatch[6];
    const zoneName = datedMatch[7] ?? datedMatch[8];

    const monthIndex = monthName ? MONTHS.indexOf(monthName as (typeof MONTHS)[number]) : -1;
    const hour24 = resolveHour24(rawHour, meridiem);
    if (
      monthIndex >= 0 &&
      hour24 !== undefined &&
      Number.isInteger(minute) &&
      minute >= 0 &&
      minute <= 59
    ) {
      const zone = resolveZone(zoneName, fallbackZone);
      const parsed = DateTime.makeZoned(
        { year, month: monthIndex + 1, day, hour: hour24, minute },
        { timeZone: zone, adjustForTimeZone: true, disambiguation: "later" },
      );
      if (Option.isSome(parsed)) {
        return DateTime.toEpochMillis(parsed.value);
      }
    }
  }

  const clockMatch = CLOCK_RESET_TIME_PATTERN.exec(text);
  if (clockMatch) {
    const rawHour = Number(clockMatch[1]);
    const minuteStr = clockMatch[2];
    const meridiem = clockMatch[3];
    const zoneName = clockMatch[4] ?? clockMatch[5];

    if (minuteStr === undefined && meridiem === undefined) {
      return undefined;
    }
    const minute = minuteStr !== undefined ? Number(minuteStr) : 0;
    const hour24 = resolveHour24(rawHour, meridiem);
    if (hour24 === undefined || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return undefined;
    }

    const zone = resolveZone(zoneName, fallbackZone);
    const today = DateTime.toParts(DateTime.setZone(nowDt.value, zone));
    const candidate = DateTime.makeZoned(
      { year: today.year, month: today.month, day: today.day, hour: hour24, minute },
      { timeZone: zone, adjustForTimeZone: true, disambiguation: "later" },
    );
    if (Option.isNone(candidate)) return undefined;

    const candidateMs = DateTime.toEpochMillis(candidate.value);
    if (candidateMs > nowMs) {
      return candidateMs;
    }
    return DateTime.toEpochMillis(DateTime.add(candidate.value, { days: 1 }));
  }

  return undefined;
}

function parsePipeUnixSecondsMs(text: string, nowMs: number): number | undefined {
  const match = PIPE_UNIX_SECONDS_PATTERN.exec(text);
  if (!match?.[1]) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds)) return undefined;
  const ms = seconds * 1_000;
  return ms > nowMs ? ms : undefined;
}

export function detectRateLimitMessage(
  text: string,
  nowMs: number,
  timeZone?: DateTime.TimeZone,
): RateLimitDetectionResult {
  const hit = RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
  if (!hit) {
    return { hit: false };
  }

  const fallbackZone = timeZone ?? DateTime.zoneMakeLocal();
  const resetsAtMs =
    parseIsoTimestampFromText(text, nowMs) ??
    parseRelativeDurationMs(text, nowMs) ??
    parseClockResetMs(text, nowMs, fallbackZone) ??
    parsePipeUnixSecondsMs(text, nowMs);

  return resetsAtMs !== undefined ? { hit: true, resetsAtMs } : { hit: true };
}
