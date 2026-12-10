import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type NightshiftConfig,
  type NightshiftDispatchMode,
  type NightshiftPinId,
  type NightshiftPinIdeaInput,
  type NightshiftTaskActionKind,
  type NightshiftTaskId,
  type ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { Clock3Icon, FolderGit2Icon, LockIcon, MoonIcon, PlayIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useProjects } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { IdeaInboxPanel } from "./IdeaInboxPanel";
import { MorningReportPanel } from "./MorningReportPanel";
import { ProviderPoolPanel } from "./ProviderPoolPanel";

type NightshiftTab = "overview" | "providers" | "inbox";

const TIME_OF_DAY_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const EMPTY_PROVIDERS_ATOM = Atom.make<ReadonlyArray<ServerProvider>>(EMPTY_SERVER_PROVIDERS).pipe(
  Atom.withLabel("nightshift:empty-providers"),
);
const FALSE_PERMISSION_ATOM = Atom.make(false).pipe(Atom.withLabel("nightshift:false-permission"));

function IdleGateInput({
  value,
  disabled,
  onCommit,
}: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onCommit: (next: number) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const displayed = draft ?? String(value);

  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft.trim());
    setDraft(null);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.max(0, Math.min(240, Math.round(parsed)));
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <Input
      type="number"
      min={0}
      max={240}
      step={5}
      size="compact"
      font="mono"
      className="w-20"
      disabled={disabled}
      aria-label={gt`Idle gate in minutes`}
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
  );
}

function TimeInput({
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
    if (TIME_OF_DAY_PATTERN.test(trimmed) && trimmed !== value) {
      onCommit(trimmed);
    }
  };

  return (
    <Input
      type="time"
      size="compact"
      font="mono"
      className="w-28"
      disabled={disabled}
      aria-label={ariaLabel}
      value={displayed}
      onFocus={() => setDraft(value)}
      onChange={(event) => {
        const next = event.currentTarget.value;
        setDraft(next);
        if (TIME_OF_DAY_PATTERN.test(next) && next !== value) {
          onCommit(next);
        }
      }}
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

export function NightshiftPage() {
  const gt = useGT();
  const nowMinuteIso = useNowMinute();
  const nowMs = Date.parse(nowMinuteIso);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const connectedEnvironments = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );

  const [pickedEnvironmentId, setPickedEnvironmentId] = useState<EnvironmentId | null>(null);
  const environmentId =
    (pickedEnvironmentId !== null &&
    connectedEnvironments.some((env) => env.environmentId === pickedEnvironmentId)
      ? pickedEnvironmentId
      : null) ??
    connectedEnvironments.find((env) => env.environmentId === primaryEnvironmentId)
      ?.environmentId ??
    connectedEnvironments[0]?.environmentId ??
    null;

  const [activeTab, setActiveTab] = useState<NightshiftTab>("overview");
  const [quickPrompt, setQuickPrompt] = useState("");
  const [mutating, setMutating] = useState(false);
  const [refreshingIdeas, setRefreshingIdeas] = useState(false);

  const nightshiftQuery = useEnvironmentQuery(
    environmentId !== null ? serverEnvironment.nightshiftState({ environmentId, input: {} }) : null,
  );
  const snapshot = nightshiftQuery.data;

  const providers =
    useAtomValue(
      environmentId !== null
        ? serverEnvironment.providersValueAtom(environmentId)
        : EMPTY_PROVIDERS_ATOM,
    ) ?? EMPTY_SERVER_PROVIDERS;
  const canEditConfig = useAtomValue(
    environmentId !== null
      ? serverEnvironment.nightshiftUpdateConfig.permissionAtom(environmentId)
      : FALSE_PERMISSION_ATOM,
  );
  const canOperate = useAtomValue(
    environmentId !== null
      ? serverEnvironment.nightshiftStartRun.permissionAtom(environmentId)
      : FALSE_PERMISSION_ATOM,
  );

  const allProjects = useProjects();
  const environmentProjects =
    environmentId === null
      ? []
      : allProjects.filter(
          (project) =>
            project.environmentId === environmentId &&
            project.archivedAt == null &&
            !project.isScratch,
        );

  const updateConfigCmd = useAtomCommand(serverEnvironment.nightshiftUpdateConfig, {
    label: "nightshift update config",
  });
  const refreshIdeasCmd = useAtomCommand(serverEnvironment.nightshiftRefreshIdeas, {
    label: "nightshift refresh ideas",
  });
  const pinIdeaCmd = useAtomCommand(serverEnvironment.nightshiftPinIdea, {
    label: "nightshift pin idea",
  });
  const deletePinCmd = useAtomCommand(serverEnvironment.nightshiftDeletePin, {
    label: "nightshift delete pin",
  });
  const dismissIdeaCmd = useAtomCommand(serverEnvironment.nightshiftDismissIdea, {
    label: "nightshift dismiss idea",
  });
  const startRunCmd = useAtomCommand(serverEnvironment.nightshiftStartRun, {
    label: "nightshift start run",
  });
  const stopRunCmd = useAtomCommand(serverEnvironment.nightshiftStopRun, {
    label: "nightshift stop run",
  });
  const taskActionCmd = useAtomCommand(serverEnvironment.nightshiftTaskAction, {
    label: "nightshift task action",
  });

  const reportFailure = (
    title: string,
    result: { readonly _tag: "Failure"; readonly cause: unknown },
  ) => {
    if (isAtomCommandInterrupted(result as Parameters<typeof isAtomCommandInterrupted>[0])) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: String(
          squashAtomCommandFailure(result as Parameters<typeof squashAtomCommandFailure>[0]),
        ),
      }),
    );
  };

  const handleUpdateConfig = async (nextConfig: NightshiftConfig) => {
    if (environmentId === null || !canEditConfig) return;
    setMutating(true);
    const result = await updateConfigCmd({ environmentId, input: { config: nextConfig } });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not update Night Mode configuration`, result);
    }
  };

  const handleStartRun = async () => {
    if (environmentId === null || !canOperate || !snapshot) return;
    setMutating(true);
    const trimmedPrompt = quickPrompt.trim();
    const result = await startRunCmd({
      environmentId,
      input: {
        ...(trimmedPrompt.length > 0 ? { prompt: trimmedPrompt } : {}),
        wakeTime: snapshot.config.wakeTime,
      },
    });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not start Night Mode run`, result);
      return;
    }
    setQuickPrompt("");
    setActiveTab("overview");
  };

  const handleStopRun = async () => {
    if (environmentId === null || !canOperate) return;
    setMutating(true);
    const result = await stopRunCmd({
      environmentId,
      input: snapshot?.activeRun ? { runId: snapshot.activeRun.id } : {},
    });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not stop Night Mode run`, result);
    }
  };

  const handleRefreshIdeas = async () => {
    if (environmentId === null) return;
    setRefreshingIdeas(true);
    const result = await refreshIdeasCmd({ environmentId, input: {} });
    setRefreshingIdeas(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not scan for ideas`, result);
    }
  };

  const handlePinIdea = async (input: NightshiftPinIdeaInput) => {
    if (environmentId === null || !canOperate) return;
    setMutating(true);
    const result = await pinIdeaCmd({ environmentId, input });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not pin task`, result);
    }
  };

  const handleDeletePin = async (id: NightshiftPinId) => {
    if (environmentId === null || !canOperate) return;
    setMutating(true);
    const result = await deletePinCmd({ environmentId, input: { id } });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not delete pinned task`, result);
    }
  };

  const handleDismissIdea = async (fingerprint: string, title: string) => {
    if (environmentId === null || !canOperate) return;
    setMutating(true);
    const result = await dismissIdeaCmd({ environmentId, input: { fingerprint, title } });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not dismiss idea`, result);
    }
  };

  const handleTaskAction = async (taskId: NightshiftTaskId, action: NightshiftTaskActionKind) => {
    if (environmentId === null || !canOperate) return;
    setMutating(true);
    const result = await taskActionCmd({ environmentId, input: { taskId, action } });
    setMutating(false);
    if (result._tag === "Failure") {
      reportFailure(gt`Could not run task action`, result);
      return;
    }
    if (result.value.message) {
      toastManager.add(
        stackedThreadToast({
          type: result.value.ok ? "success" : "warning",
          title: action === "continue" ? gt`Queued for next night` : gt`Task discarded`,
          description: result.value.message,
        }),
      );
    }
  };

  const toggleAllowedProject = (projectId: ProjectId) => {
    if (!snapshot) return;
    const current = snapshot.config.allowedProjectIds;
    const exists = current.includes(projectId);
    const nextAllowed = exists ? current.filter((id) => id !== projectId) : [...current, projectId];
    void handleUpdateConfig({
      ...snapshot.config,
      allowedProjectIds: nextAllowed,
    });
  };

  const activeRunStatus = snapshot?.activeRun?.status ?? null;
  const isRunActive = activeRunStatus === "running" || activeRunStatus === "waiting_reset";

  const statusPillVariant: "info" | "warning" | "secondary" =
    activeRunStatus === "running"
      ? "info"
      : activeRunStatus === "waiting_reset"
        ? "warning"
        : "secondary";
  const statusPillLabel =
    activeRunStatus === "running"
      ? gt`Running`
      : activeRunStatus === "waiting_reset"
        ? gt`Waiting for reset`
        : gt`Idle`;

  const eligibleProviderCount =
    snapshot?.providerQuotas.filter((quota) => quota.eligibility === "eligible").length ?? 0;
  const totalProviderCount = snapshot?.config.providerPool.length ?? 0;
  const activePinCount =
    snapshot?.pins.filter((pin) => pin.consumedRunId === undefined).length ?? 0;
  const ideaCount = snapshot?.ideas.length ?? 0;

  const nextScheduledLabel = snapshot?.nextScheduledAt
    ? new Date(snapshot.nextScheduledAt).toLocaleString([], {
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  return (
    <SidebarInset
      {...workspaceAreaProps("nightshift", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Night Mode breadcrumb`} className="min-w-0">
            <WorkspaceBreadcrumbItem current>
              <h1 className="inline-flex items-center gap-2 truncate">
                <MoonIcon className="size-4 shrink-0 text-muted-foreground" />
                <T>Night Mode</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>

          <Badge variant={statusPillVariant}>{statusPillLabel}</Badge>

          {nextScheduledLabel && snapshot?.config.schedule.enabled ? (
            <span className="hidden items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
              <Clock3Icon className="size-3.5" />
              <T>
                Next: <Var>{nextScheduledLabel}</Var>
              </T>
            </span>
          ) : null}

          <div className="min-w-0 flex-1" />

          {connectedEnvironments.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (value) setPickedEnvironmentId(value as EnvironmentId);
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto max-w-60"
                aria-label={gt`Select environment`}
              >
                <SelectValue>
                  {connectedEnvironments.find((env) => env.environmentId === environmentId)
                    ?.label ?? environmentId}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connectedEnvironments.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </WorkspacePageHeader>

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded" className="min-h-full gap-6">
            {environmentId === null ? (
              <Alert variant="warning">
                <AlertTitle>
                  <T>No connected environment</T>
                </AlertTitle>
                <AlertDescription>
                  <T>Connect to a T3 Code server to configure and run Night Mode.</T>
                </AlertDescription>
              </Alert>
            ) : nightshiftQuery.error && snapshot === null ? (
              <Alert variant="error">
                <AlertTitle>
                  <T>Could not load Night Mode state</T>
                </AlertTitle>
                <AlertDescription>{nightshiftQuery.error}</AlertDescription>
              </Alert>
            ) : snapshot === null ? (
              <div className="flex flex-col gap-4">
                <Skeleton className="h-36 w-full" />
                <Skeleton className="h-24 w-full" />
                <Skeleton className="h-64 w-full" />
              </div>
            ) : (
              <>
                <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-muted-foreground">
                        <T>Wake time</T>
                      </span>
                      <TimeInput
                        value={snapshot.config.wakeTime}
                        disabled={!canEditConfig || mutating}
                        ariaLabel={gt`Wake time`}
                        onCommit={(nextWakeTime) =>
                          void handleUpdateConfig({
                            ...snapshot.config,
                            wakeTime: nextWakeTime,
                          })
                        }
                      />
                    </div>

                    <div className="flex min-w-60 flex-1 flex-col gap-1">
                      <span className="text-xs font-medium text-muted-foreground">
                        <T>Quick prompt override (optional)</T>
                      </span>
                      <Input
                        size="compact"
                        disabled={!canOperate || mutating || isRunActive}
                        placeholder={gt`Leave blank to pick from pinned tasks and Idea Inbox...`}
                        value={quickPrompt}
                        onChange={(event) => setQuickPrompt(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !isRunActive) {
                            void handleStartRun();
                          }
                        }}
                      />
                    </div>

                    {isRunActive ? (
                      <Button
                        variant="destructive"
                        disabled={!canOperate || mutating}
                        onClick={() => void handleStopRun()}
                      >
                        <SquareIcon />
                        <T>Stop Now</T>
                      </Button>
                    ) : (
                      <Button
                        variant="default"
                        disabled={!canOperate || mutating}
                        onClick={() => void handleStartRun()}
                      >
                        <PlayIcon />
                        <T>Start Night</T>
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-border/70 pt-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        <T>Dispatch</T>
                      </span>
                      <ToggleGroup
                        aria-label={gt`Dispatch mode`}
                        size="sm"
                        value={[snapshot.config.dispatchMode]}
                        onValueChange={(next) => {
                          const mode = next[0];
                          if (
                            (mode === "waterfall" || mode === "parallel") &&
                            mode !== snapshot.config.dispatchMode
                          ) {
                            void handleUpdateConfig({
                              ...snapshot.config,
                              dispatchMode: mode as NightshiftDispatchMode,
                            });
                          }
                        }}
                      >
                        <Toggle value="waterfall" disabled={!canEditConfig || mutating}>
                          <T>Waterfall</T>
                        </Toggle>
                        <Toggle value="parallel" disabled={!canEditConfig || mutating}>
                          <T>Parallel</T>
                        </Toggle>
                      </ToggleGroup>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <Switch
                          size="sm"
                          checked={snapshot.config.schedule.enabled}
                          disabled={!canEditConfig || mutating}
                          onCheckedChange={(checked) =>
                            void handleUpdateConfig({
                              ...snapshot.config,
                              schedule: {
                                ...snapshot.config.schedule,
                                enabled: checked,
                              },
                            })
                          }
                        />
                        <span className="text-xs font-medium text-foreground">
                          <T>Nightly schedule</T>
                        </span>
                      </label>

                      <TimeInput
                        value={snapshot.config.schedule.timeOfDay}
                        disabled={!canEditConfig || mutating || !snapshot.config.schedule.enabled}
                        ariaLabel={gt`Nightly schedule start time`}
                        onCommit={(nextTime) =>
                          void handleUpdateConfig({
                            ...snapshot.config,
                            schedule: {
                              ...snapshot.config.schedule,
                              timeOfDay: nextTime,
                            },
                          })
                        }
                      />

                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-muted-foreground">
                          <T>Idle gate</T>
                        </span>
                        <IdleGateInput
                          value={snapshot.config.schedule.idleGateMinutes}
                          disabled={!canEditConfig || mutating || !snapshot.config.schedule.enabled}
                          onCommit={(nextMinutes) =>
                            void handleUpdateConfig({
                              ...snapshot.config,
                              schedule: {
                                ...snapshot.config.schedule,
                                idleGateMinutes: nextMinutes,
                              },
                            })
                          }
                        />
                        <span className="text-xs text-muted-foreground">
                          <T>min</T>
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-border/70 pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-foreground">
                          <T>Allowed Projects</T>
                        </span>
                        <Badge variant="secondary" size="sm">
                          <Var>{snapshot.config.allowedProjectIds.length}</Var>
                        </Badge>
                      </div>
                      <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                        <LockIcon className="size-3" />
                        <T>Unlisted repos are protected and never modified overnight.</T>
                      </span>
                    </div>

                    {environmentProjects.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        <T>
                          No projects registered on this environment yet. Greenfield tasks still run
                          in isolated folders.
                        </T>
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {environmentProjects.map((project) => {
                          const allowed = snapshot.config.allowedProjectIds.includes(project.id);
                          return (
                            <button
                              key={project.id}
                              type="button"
                              disabled={!canEditConfig || mutating}
                              onClick={() => toggleAllowedProject(project.id)}
                              className={cn(
                                "inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64",
                                allowed
                                  ? "border-primary/50 bg-primary/10 text-foreground"
                                  : "border-border bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                              )}
                            >
                              <CheckboxMark checked={allowed} />
                              <FolderGit2Icon className="size-3.5 shrink-0" />
                              <span className="max-w-48 truncate font-medium">{project.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <ToggleGroup
                    aria-label={gt`Night Mode sections`}
                    variant="segmented"
                    value={[activeTab]}
                    onValueChange={(next) => {
                      const picked = next[0];
                      if (picked === "overview" || picked === "providers" || picked === "inbox") {
                        setActiveTab(picked);
                      }
                    }}
                  >
                    <Toggle value="overview">
                      <T>Overview & Morning Report</T>
                    </Toggle>
                    <Toggle value="providers">
                      <span>
                        <T>Provider Pool</T>
                      </span>
                      <Badge variant="secondary" size="sm">
                        <Var>{`${eligibleProviderCount}/${totalProviderCount}`}</Var>
                      </Badge>
                    </Toggle>
                    <Toggle value="inbox">
                      <span>
                        <T>Queue & Ideas</T>
                      </span>
                      <Badge variant="secondary" size="sm">
                        <Var>{activePinCount + ideaCount}</Var>
                      </Badge>
                    </Toggle>
                  </ToggleGroup>
                </div>

                {activeTab === "overview" ? (
                  <MorningReportPanel
                    environmentId={environmentId}
                    activeRun={snapshot.activeRun}
                    recentRuns={snapshot.recentRuns}
                    nowMs={nowMs}
                    canOperate={canOperate}
                    busy={mutating}
                    onTaskAction={handleTaskAction}
                  />
                ) : activeTab === "providers" ? (
                  <ProviderPoolPanel
                    config={snapshot.config}
                    providerQuotas={snapshot.providerQuotas}
                    providers={providers}
                    nowMs={nowMs}
                    canEdit={canEditConfig}
                    busy={mutating}
                    onUpdateConfig={handleUpdateConfig}
                  />
                ) : (
                  <IdeaInboxPanel
                    pins={snapshot.pins}
                    ideas={snapshot.ideas}
                    ideasScannedAt={snapshot.ideasScannedAt}
                    allowedProjectIds={snapshot.config.allowedProjectIds}
                    projects={environmentProjects}
                    canOperate={canOperate}
                    refreshingIdeas={refreshingIdeas}
                    busy={mutating}
                    onRefreshIdeas={handleRefreshIdeas}
                    onPinIdea={handlePinIdea}
                    onDeletePin={handleDeletePin}
                    onDismissIdea={handleDismissIdea}
                  />
                )}
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}
