import type {
  NightshiftConfig,
  NightshiftProviderQuotaStatus,
  NightshiftProviderSlot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface SelectNextProviderSlotInput {
  readonly config: NightshiftConfig;
  readonly statuses: ReadonlyArray<NightshiftProviderQuotaStatus>;
  readonly activeCountByProvider: ReadonlyMap<string, number>;
}

export interface FindHigherPriorityReclaimSlotInput {
  readonly config: NightshiftConfig;
  readonly statuses: ReadonlyArray<NightshiftProviderQuotaStatus>;
  readonly currentProviderInstanceId: string;
}

interface EligibleSlotCandidate {
  readonly slot: NightshiftProviderSlot;
  readonly status: NightshiftProviderQuotaStatus;
}

function resolveSlotForStatus(
  config: NightshiftConfig,
  status: NightshiftProviderQuotaStatus,
): NightshiftProviderSlot | undefined {
  const byIndex = config.providerPool[status.priorityIndex];
  if (
    byIndex !== undefined &&
    byIndex.enabled &&
    byIndex.providerInstanceId === status.providerInstanceId &&
    byIndex.model === status.model
  ) {
    return byIndex;
  }
  return config.providerPool.find(
    (slot) =>
      slot.enabled &&
      slot.providerInstanceId === status.providerInstanceId &&
      slot.model === status.model,
  );
}

function collectEligibleCandidates(
  config: NightshiftConfig,
  statuses: ReadonlyArray<NightshiftProviderQuotaStatus>,
): ReadonlyArray<EligibleSlotCandidate> {
  const candidates: EligibleSlotCandidate[] = [];
  for (const status of statuses) {
    if (!status.enabled || status.eligibility !== "eligible") continue;
    const slot = resolveSlotForStatus(config, status);
    if (!slot) continue;
    candidates.push({ slot, status });
  }
  return candidates.toSorted(
    (left, right) => left.status.priorityIndex - right.status.priorityIndex,
  );
}

function activeCountForSlot(
  slot: NightshiftProviderSlot,
  activeCountByProvider: ReadonlyMap<string, number>,
): number {
  const scoped = activeCountByProvider.get(`${slot.providerInstanceId}:${slot.model}`);
  if (scoped !== undefined) return Math.max(0, scoped);
  const byProvider = activeCountByProvider.get(slot.providerInstanceId);
  return byProvider !== undefined ? Math.max(0, byProvider) : 0;
}

export function selectPickerProvider(
  config: NightshiftConfig,
  statuses: ReadonlyArray<NightshiftProviderQuotaStatus>,
): NightshiftProviderSlot | null {
  const eligible = collectEligibleCandidates(config, statuses);
  return eligible[0]?.slot ?? null;
}

export function selectNextProviderSlot(
  input: SelectNextProviderSlotInput,
): NightshiftProviderSlot | null {
  let totalActive = 0;
  for (const count of input.activeCountByProvider.values()) {
    if (Number.isFinite(count) && count > 0) {
      totalActive += count;
    }
  }
  if (totalActive >= input.config.maxConcurrentTasks) {
    return null;
  }

  const eligible = collectEligibleCandidates(input.config, input.statuses);
  if (eligible.length === 0) {
    return null;
  }

  if (input.config.dispatchMode === "waterfall") {
    return eligible[0]!.slot;
  }

  const byLoad = eligible.toSorted((left, right) => {
    const leftActive = activeCountForSlot(left.slot, input.activeCountByProvider);
    const rightActive = activeCountForSlot(right.slot, input.activeCountByProvider);
    return leftActive - rightActive || left.status.priorityIndex - right.status.priorityIndex;
  });
  return byLoad[0]!.slot;
}

export function findHigherPriorityReclaimSlot(
  input: FindHigherPriorityReclaimSlotInput,
): NightshiftProviderSlot | null {
  if (input.config.dispatchMode !== "waterfall") {
    return null;
  }

  let currentPriorityIndex: number | undefined;
  for (const status of input.statuses) {
    if (status.providerInstanceId !== input.currentProviderInstanceId) continue;
    if (currentPriorityIndex === undefined || status.priorityIndex < currentPriorityIndex) {
      currentPriorityIndex = status.priorityIndex;
    }
  }
  if (currentPriorityIndex === undefined) {
    const poolIndex = input.config.providerPool.findIndex(
      (slot) => slot.providerInstanceId === input.currentProviderInstanceId,
    );
    if (poolIndex < 0) return null;
    currentPriorityIndex = poolIndex;
  }

  const eligible = collectEligibleCandidates(input.config, input.statuses);
  for (const candidate of eligible) {
    if (candidate.status.priorityIndex >= currentPriorityIndex) {
      break;
    }
    if (candidate.slot.providerInstanceId !== input.currentProviderInstanceId) {
      return candidate.slot;
    }
  }
  return null;
}

export function computeNextResetWakeMs(
  statuses: ReadonlyArray<NightshiftProviderQuotaStatus>,
  nowMs: number,
  wakeAtMs: number,
): number | null {
  if (!Number.isFinite(nowMs) || !Number.isFinite(wakeAtMs) || wakeAtMs <= nowMs) {
    return null;
  }

  let earliestMs: number | null = null;
  for (const status of statuses) {
    if (!status.enabled || !status.nextEligibleAt) continue;
    const parsed = DateTime.make(status.nextEligibleAt);
    if (Option.isNone(parsed)) continue;
    const ms = DateTime.toEpochMillis(parsed.value);
    if (ms > nowMs && ms < wakeAtMs) {
      if (earliestMs === null || ms < earliestMs) {
        earliestMs = ms;
      }
    }
  }
  return earliestMs;
}
