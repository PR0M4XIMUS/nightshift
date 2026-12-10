import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type NightshiftConfig,
  type NightshiftProviderQuotaStatus,
  type NightshiftProviderSlot,
  type NightshiftQuotaEligibility,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PencilIcon,
  PlusIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";

interface ProviderPoolPanelProps {
  readonly config: NightshiftConfig;
  readonly providerQuotas: ReadonlyArray<NightshiftProviderQuotaStatus>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onUpdateConfig: (next: NightshiftConfig) => Promise<void>;
}

interface AddProviderOption {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly defaultModel: string;
  readonly installed: boolean;
  readonly accentColor?: string | undefined;
}

const DEFAULT_FALLBACK_MODELS: Readonly<Record<string, string>> = {
  antigravity: "claude-sonnet-4-6",
  codex: "gpt-5.4",
  claudeAgent: "claude-sonnet-4-6",
};

const KNOWN_SUBSCRIPTION_FALLBACKS: ReadonlyArray<{
  readonly instanceId: string;
  readonly driver: string;
  readonly label: string;
  readonly defaultModel: string;
}> = [
  {
    instanceId: "antigravity",
    driver: "antigravity",
    label: "Antigravity",
    defaultModel: "claude-sonnet-4-6",
  },
  {
    instanceId: "codex",
    driver: "codex",
    label: "Codex",
    defaultModel: "gpt-5.4",
  },
  {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    label: "Claude Code",
    defaultModel: "claude-sonnet-4-6",
  },
];

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatResetCountdown(
  iso: string | undefined,
  nowMs: number,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) return gt`Resets soon`;
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) {
    return gt`Resets in ${{ minutes: totalMinutes }}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? gt`Resets in ${{ hours: totalHours }}h ${{ minutes: remMinutes }}m`
      : gt`Resets in ${{ hours: totalHours }}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0
    ? gt`Resets in ${{ days }}d ${{ hours: remHours }}h`
    : gt`Resets in ${{ days }}d`;
}

function eligibilityVariant(
  eligibility: NightshiftQuotaEligibility,
): "success" | "warning" | "error" | "secondary" {
  switch (eligibility) {
    case "eligible":
      return "success";
    case "reserved":
      return "warning";
    case "exhausted":
      return "error";
    case "unavailable":
      return "secondary";
  }
}

function PercentFloorInput({
  id,
  label,
  value,
  disabled,
  onCommit,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly disabled: boolean;
  readonly onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const displayed = draft ?? String(value);

  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft.trim());
    setDraft(null);
    if (!Number.isFinite(parsed)) return;
    const clamped = clampPercent(parsed);
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      <Input
        id={id}
        type="number"
        min={0}
        max={100}
        step={1}
        size="compact"
        font="mono"
        disabled={disabled}
        value={displayed}
        onFocus={() => setDraft(String(value))}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

function CustomModelInput({
  value,
  disabled,
  ariaLabel,
  onCommit,
}: {
  readonly value: string;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const displayed = draft ?? value;

  const commit = () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    setDraft(null);
    if (trimmed.length > 0 && trimmed !== value) {
      onCommit(trimmed);
    }
  };

  return (
    <Input
      size="compact"
      font="mono"
      disabled={disabled}
      aria-label={ariaLabel}
      value={displayed}
      onFocus={() => setDraft(value)}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          setDraft(null);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function QuotaBar({
  label,
  remainingPercent,
  activeFloorPercent,
  resetsAt,
  nowMs,
}: {
  readonly label: string;
  readonly remainingPercent: number | undefined;
  readonly activeFloorPercent: number | undefined;
  readonly resetsAt: string | undefined;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const countdown = formatResetCountdown(resetsAt, nowMs, gt);
  const clamped = remainingPercent === undefined ? null : clampPercent(remainingPercent);
  const floor = activeFloorPercent === undefined ? null : clampPercent(activeFloorPercent);
  const fillClass =
    clamped === null
      ? "bg-muted-foreground/30"
      : floor !== null && clamped <= floor
        ? "bg-destructive"
        : floor !== null && clamped <= floor + 10
          ? "bg-warning"
          : "bg-success";

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <div className="flex items-center gap-2 text-muted-foreground tabular-nums">
          {floor !== null ? (
            <span>
              <T>
                Floor <Var>{floor}</Var>%
              </T>
            </span>
          ) : null}
          {countdown ? <span>{countdown}</span> : null}
          <span className="font-medium text-foreground">
            {clamped === null ? gt`Unknown` : gt`${{ percent: clamped }}% left`}
          </span>
        </div>
      </div>
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
        {clamped !== null && clamped > 0 ? (
          <div
            className={cn("h-full rounded-full transition-all", fillClass)}
            style={{ width: `${clamped}%` }}
          />
        ) : null}
        {floor !== null && floor > 0 && floor < 100 ? (
          <span
            aria-hidden
            className="absolute inset-y-0 w-0.5 bg-foreground/75"
            style={{ left: `${floor}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ProviderPoolPanel({
  config,
  providerQuotas,
  providers,
  nowMs,
  canEdit,
  busy,
  onUpdateConfig,
}: ProviderPoolPanelProps) {
  const gt = useGT();
  const [customModelSlots, setCustomModelSlots] = useState<ReadonlySet<string>>(() => new Set());

  const providerById = new Map(providers.map((provider) => [provider.instanceId, provider]));
  const quotaById = new Map(providerQuotas.map((quota) => [quota.providerInstanceId, quota]));
  const pooledIds = new Set(config.providerPool.map((slot) => slot.providerInstanceId));

  const addableOptions: AddProviderOption[] = [];
  const seenOptionIds = new Set<string>();

  for (const provider of providers) {
    if (pooledIds.has(provider.instanceId)) continue;
    const defaultModel =
      provider.models.find((model) => model.isDefault)?.slug ??
      provider.models[0]?.slug ??
      DEFAULT_FALLBACK_MODELS[provider.driver] ??
      "default";
    addableOptions.push({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: resolveProviderInstanceDisplayName(provider),
      defaultModel,
      installed: provider.installed,
      accentColor: provider.accentColor,
    });
    seenOptionIds.add(provider.instanceId);
  }

  for (const fallback of KNOWN_SUBSCRIPTION_FALLBACKS) {
    const instanceId = ProviderInstanceId.make(fallback.instanceId);
    if (pooledIds.has(instanceId) || seenOptionIds.has(fallback.instanceId)) continue;
    addableOptions.push({
      instanceId,
      driver: ProviderDriverKind.make(fallback.driver),
      displayName: fallback.label,
      defaultModel: fallback.defaultModel,
      installed: false,
    });
  }

  const updatePool = (nextPool: ReadonlyArray<NightshiftProviderSlot>) => {
    void onUpdateConfig({
      ...config,
      providerPool: [...nextPool],
    });
  };

  const moveSlot = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= config.providerPool.length) return;
    const nextPool = [...config.providerPool];
    const current = nextPool[index];
    const swap = nextPool[target];
    if (!current || !swap) return;
    nextPool[index] = swap;
    nextPool[target] = current;
    updatePool(nextPool);
  };

  const patchSlot = (index: number, patch: Partial<NightshiftProviderSlot>) => {
    const nextPool = config.providerPool.map((slot, at) =>
      at === index ? { ...slot, ...patch } : slot,
    );
    updatePool(nextPool);
  };

  const removeSlot = (index: number) => {
    const nextPool = config.providerPool.filter((_, at) => at !== index);
    updatePool(nextPool);
  };

  const addProvider = (option: AddProviderOption) => {
    const nextSlot: NightshiftProviderSlot = {
      providerInstanceId: option.instanceId,
      model: option.defaultModel,
      enabled: true,
      sessionResetBurnFloorPercent: 2,
      sessionKeepFloorPercent: 15,
      longWindowFloorPercent: 20,
    };
    updatePool([...config.providerPool, nextSlot]);
  };

  const toggleCustomModelEditor = (instanceId: string) => {
    setCustomModelSlots((current) => {
      const next = new Set(current);
      if (!next.delete(instanceId)) next.add(instanceId);
      return next;
    });
  };

  const eligibilityLabel = (eligibility: NightshiftQuotaEligibility) => {
    switch (eligibility) {
      case "eligible":
        return gt`Eligible`;
      case "reserved":
        return gt`Reserved`;
      case "exhausted":
        return gt`Exhausted`;
      case "unavailable":
        return gt`Unavailable`;
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Provider Priority Pool</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Waterfall starts at slot #1 and hands off to the next eligible slot when a quota floor
              is reached.
            </T>
          </p>
        </div>

        <Menu>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit || busy || addableOptions.length === 0}
              >
                <PlusIcon />
                <T>Add Provider</T>
              </Button>
            }
          />
          <MenuPopup align="end">
            {addableOptions.map((option) => (
              <MenuItem key={option.instanceId} onClick={() => addProvider(option)}>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={option.driver}
                    displayName={option.displayName}
                    accentColor={option.accentColor}
                    size="compact"
                  />
                  <span className="truncate font-medium">{option.displayName}</span>
                  <span className="ml-auto font-mono text-2xs text-muted-foreground">
                    {option.instanceId}
                  </span>
                </div>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>

      <Alert variant="info" size="compact">
        <ShieldCheckIcon />
        <AlertTitle>
          <T>Subscription pool guard</T>
        </AlertTitle>
        <AlertDescription>
          <T>
            Pay-per-token API providers are never invoked overnight unless you explicitly add them
            to this pool.
          </T>
        </AlertDescription>
      </Alert>

      {config.providerPool.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card/50 p-6 text-center">
          <p className="text-sm font-medium text-foreground">
            <T>No providers in pool</T>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            <T>Add at least one subscription provider so Night Mode can dispatch tasks.</T>
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {config.providerPool.map((slot, index) => {
            const provider = providerById.get(slot.providerInstanceId);
            const quota = quotaById.get(slot.providerInstanceId);
            const displayName = provider
              ? resolveProviderInstanceDisplayName(provider)
              : slot.providerInstanceId;
            const driverKind = provider?.driver ?? ProviderDriverKind.make(slot.providerInstanceId);
            const availableModels = provider?.models ?? [];
            const modelInCatalog = availableModels.some((model) => model.slug === slot.model);
            const editingCustomModel =
              availableModels.length === 0 || customModelSlots.has(slot.providerInstanceId);
            const longWindowLabel =
              quota?.longWindowKind === "monthly" ? gt`Monthly window` : gt`Weekly window`;
            const nextEligibleLabel = formatResetCountdown(quota?.nextEligibleAt, nowMs, gt);

            return (
              <div
                key={slot.providerInstanceId}
                className={cn(
                  "flex flex-col gap-4 rounded-xl border border-border bg-card p-4 transition-opacity",
                  !slot.enabled && "opacity-70",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Badge variant="secondary" size="sm">
                      <Var>{`#${index + 1}`}</Var>
                    </Badge>
                    <ProviderInstanceIcon
                      driverKind={driverKind}
                      displayName={displayName}
                      accentColor={provider?.accentColor}
                      acpRegistryIconUrl={
                        provider?.driver === "acpRegistry" ? provider.iconUrl : undefined
                      }
                    />
                    <div className="flex min-w-0 flex-col">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {displayName}
                        </span>
                        <span className="font-mono text-2xs text-muted-foreground">
                          {slot.providerInstanceId}
                        </span>
                      </div>
                      {quota?.reason ? (
                        <span className="text-xs text-muted-foreground">
                          {quota.reason}
                          {nextEligibleLabel ? ` (${nextEligibleLabel})` : ""}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {quota ? (
                      <Badge variant={eligibilityVariant(quota.eligibility)}>
                        {eligibilityLabel(quota.eligibility)}
                      </Badge>
                    ) : (
                      <Badge variant="secondary">
                        <T>Pending</T>
                      </Badge>
                    )}

                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Move ${{ name: displayName }} up`}
                          disabled={!canEdit || busy || index === 0}
                          onClick={() => moveSlot(index, -1)}
                        >
                          <ArrowUpIcon />
                        </Button>
                      }
                      label={gt`Move up`}
                    />

                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Move ${{ name: displayName }} down`}
                          disabled={!canEdit || busy || index === config.providerPool.length - 1}
                          onClick={() => moveSlot(index, 1)}
                        >
                          <ArrowDownIcon />
                        </Button>
                      }
                      label={gt`Move down`}
                    />

                    <Switch
                      size="sm"
                      checked={slot.enabled}
                      disabled={!canEdit || busy}
                      aria-label={gt`Enable ${{ name: displayName }}`}
                      onCheckedChange={(checked) => patchSlot(index, { enabled: checked })}
                    />

                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          aria-label={gt`Remove ${{ name: displayName }} from pool`}
                          disabled={!canEdit || busy}
                          onClick={() => removeSlot(index)}
                        >
                          <Trash2Icon />
                        </Button>
                      }
                      label={gt`Remove provider`}
                    />
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="flex flex-col gap-3">
                    <QuotaBar
                      label={gt`5h session window`}
                      remainingPercent={quota?.sessionRemainingPercent}
                      activeFloorPercent={quota?.activeSessionFloorPercent}
                      resetsAt={quota?.sessionResetsAt}
                      nowMs={nowMs}
                    />
                    <QuotaBar
                      label={longWindowLabel}
                      remainingPercent={quota?.longWindowRemainingPercent}
                      activeFloorPercent={quota?.activeLongWindowFloorPercent}
                      resetsAt={quota?.longWindowResetsAt}
                      nowMs={nowMs}
                    />
                  </div>

                  <div className="flex flex-col gap-3">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          <T>Model</T>
                        </span>
                        {availableModels.length > 0 ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={!canEdit || busy}
                            onClick={() => toggleCustomModelEditor(slot.providerInstanceId)}
                          >
                            <PencilIcon />
                            {editingCustomModel ? <T>Catalog</T> : <T>Custom</T>}
                          </Button>
                        ) : null}
                      </div>

                      {editingCustomModel ? (
                        <CustomModelInput
                          value={slot.model}
                          disabled={!canEdit || busy}
                          ariaLabel={gt`Model for ${{ name: displayName }}`}
                          onCommit={(nextModel) => patchSlot(index, { model: nextModel })}
                        />
                      ) : (
                        <Select
                          value={slot.model}
                          disabled={!canEdit || busy}
                          onValueChange={(value) => {
                            if (value) patchSlot(index, { model: value });
                          }}
                        >
                          <SelectTrigger
                            size="compact"
                            aria-label={gt`Model for ${{ name: displayName }}`}
                          >
                            <SelectValue>{slot.model}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {!modelInCatalog ? (
                              <SelectItem value={slot.model}>{slot.model}</SelectItem>
                            ) : null}
                            {availableModels.map((model) => (
                              <SelectItem key={model.slug} value={model.slug}>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="truncate">{model.name}</span>
                                  <span className="font-mono text-2xs text-muted-foreground">
                                    {model.slug}
                                  </span>
                                </div>
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      )}
                    </div>

                    <div className="grid grid-cols-3 gap-2">
                      <PercentFloorInput
                        id={`ns-burn-${slot.providerInstanceId}`}
                        label={gt`5h reset burn %`}
                        value={slot.sessionResetBurnFloorPercent}
                        disabled={!canEdit || busy}
                        onCommit={(next) =>
                          patchSlot(index, { sessionResetBurnFloorPercent: next })
                        }
                      />
                      <PercentFloorInput
                        id={`ns-keep-${slot.providerInstanceId}`}
                        label={gt`5h keep %`}
                        value={slot.sessionKeepFloorPercent}
                        disabled={!canEdit || busy}
                        onCommit={(next) => patchSlot(index, { sessionKeepFloorPercent: next })}
                      />
                      <PercentFloorInput
                        id={`ns-long-${slot.providerInstanceId}`}
                        label={gt`Long floor %`}
                        value={slot.longWindowFloorPercent}
                        disabled={!canEdit || busy}
                        onCommit={(next) => patchSlot(index, { longWindowFloorPercent: next })}
                      />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
