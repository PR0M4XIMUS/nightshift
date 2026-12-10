import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  type NightshiftIdeaCandidate,
  type NightshiftPin,
  type NightshiftPinIdeaInput,
  type NightshiftPinId,
  type NightshiftTaskKind,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { FolderGit2Icon, PinIcon, Trash2Icon, XIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

interface IdeaInboxPanelProps {
  readonly pins: ReadonlyArray<NightshiftPin>;
  readonly ideas: ReadonlyArray<NightshiftIdeaCandidate>;
  readonly ideasScannedAt: string | null;
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly canOperate: boolean;
  readonly refreshingIdeas: boolean;
  readonly busy: boolean;
  readonly onRefreshIdeas: () => Promise<void>;
  readonly onPinIdea: (input: NightshiftPinIdeaInput) => Promise<void>;
  readonly onDeletePin: (id: NightshiftPinId) => Promise<void>;
  readonly onDismissIdea: (fingerprint: string, title: string) => Promise<void>;
}

const GREENFIELD_VALUE = "__greenfield__";

function formatSourceBadge(source: string, gt: ReturnType<typeof useGT>): string {
  const normalized = source.trim().toLowerCase();
  if (normalized === "t3" || normalized === "t3_threads" || normalized === "t3-threads") {
    return gt`T3`;
  }
  if (normalized === "opencode" || normalized === "opencode_db" || normalized === "opencode-db") {
    return gt`OpenCode`;
  }
  if (normalized === "todo" || normalized === "repo_todos" || normalized === "todos") {
    return gt`TODO`;
  }
  if (normalized === "github" || normalized === "issues") {
    return gt`GitHub`;
  }
  if (normalized === "markdown" || normalized === "markdown_notes" || normalized === "notes") {
    return gt`Markdown`;
  }
  return source;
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

export function IdeaInboxPanel({
  pins,
  ideas,
  ideasScannedAt,
  allowedProjectIds,
  projects,
  canOperate,
  refreshingIdeas,
  busy,
  onRefreshIdeas,
  onPinIdea,
  onDeletePin,
  onDismissIdea,
}: IdeaInboxPanelProps) {
  const gt = useGT();
  const [prompt, setPrompt] = useState("");
  const [kind, setKind] = useState<NightshiftTaskKind>("build");
  const [selectedProject, setSelectedProject] = useState<string>(GREENFIELD_VALUE);
  const [skipGrill, setSkipGrill] = useState(false);

  const allowedSet = new Set(allowedProjectIds);
  const allowlistedProjects = projects.filter((project) => allowedSet.has(project.id));
  const projectById = new Map(projects.map((project) => [project.id, project]));

  const effectiveProjectValue =
    selectedProject !== GREENFIELD_VALUE &&
    allowlistedProjects.some((project) => project.id === selectedProject)
      ? selectedProject
      : GREENFIELD_VALUE;

  const activePins = [...pins]
    .filter((pin) => pin.consumedRunId === undefined)
    .sort(
      (left, right) =>
        right.priority - left.priority || left.createdAt.localeCompare(right.createdAt),
    );

  const rankedIdeas = [...ideas].sort((left, right) => right.score - left.score);

  const kindLabel = (value: NightshiftTaskKind) => {
    switch (value) {
      case "build":
        return gt`Build`;
      case "research":
        return gt`Research`;
      case "fix":
        return gt`Fix`;
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = prompt.trim();
    if (!trimmed || !canOperate || busy) return;
    const projectId =
      effectiveProjectValue === GREENFIELD_VALUE
        ? undefined
        : allowlistedProjects.find((project) => project.id === effectiveProjectValue)?.id;
    await onPinIdea({
      prompt: trimmed,
      kind,
      skipGrill,
      ...(projectId !== undefined ? { projectId } : {}),
    });
    setPrompt("");
    setSkipGrill(false);
  };

  const handlePinCandidate = async (idea: NightshiftIdeaCandidate) => {
    if (!canOperate || busy) return;
    const candidatePrompt = idea.summary.trim()
      ? `${idea.title}: ${idea.summary.trim()}`
      : idea.title;
    const projectId =
      idea.projectId !== undefined && allowedSet.has(idea.projectId) ? idea.projectId : undefined;
    await onPinIdea({
      prompt: candidatePrompt,
      kind: idea.kindHint,
      skipGrill: false,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  };

  const scannedLabel = ideasScannedAt
    ? new Date(ideasScannedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-5">
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-foreground">
              <T>Pin a Task for Tonight</T>
            </h2>
            <Badge variant="outline" size="sm">
              <T>Priority queue</T>
            </Badge>
          </div>

          <Textarea
            rows={3}
            disabled={!canOperate || busy}
            placeholder={gt`Describe a feature to prototype, issue to fix, or topic to research overnight...`}
            value={prompt}
            onChange={(event) => setPrompt(event.currentTarget.value)}
          />

          <div className="flex flex-wrap items-center gap-3">
            <ToggleGroup
              aria-label={gt`Task kind`}
              size="sm"
              value={[kind]}
              onValueChange={(next) => {
                const picked = next[0];
                if (picked === "build" || picked === "research" || picked === "fix") {
                  setKind(picked);
                }
              }}
            >
              {(["build", "research", "fix"] as const).map((option) => (
                <Toggle key={option} value={option}>
                  {kindLabel(option)}
                </Toggle>
              ))}
            </ToggleGroup>

            <div className="min-w-44 flex-1">
              <Select
                value={effectiveProjectValue}
                disabled={!canOperate || busy}
                onValueChange={(value) => {
                  if (value) setSelectedProject(value);
                }}
              >
                <SelectTrigger size="compact" aria-label={gt`Target project`}>
                  <SelectValue>
                    {effectiveProjectValue === GREENFIELD_VALUE
                      ? gt`Greenfield workspace`
                      : (allowlistedProjects.find((project) => project.id === effectiveProjectValue)
                          ?.title ?? gt`Greenfield workspace`)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={GREENFIELD_VALUE}>
                    <T>Greenfield workspace</T>
                  </SelectItem>
                  {allowlistedProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={skipGrill}
                disabled={!canOperate || busy}
                onCheckedChange={(checked) => setSkipGrill(checked === true)}
              />
              <span>
                <T>Skip grill phase (start building immediately)</T>
              </span>
            </label>

            <Button
              type="submit"
              size="sm"
              disabled={!canOperate || busy || prompt.trim().length === 0}
            >
              <PinIcon />
              <T>Pin Task</T>
            </Button>
          </div>
        </form>

        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">
              <T>Active Pinned Queue</T>
            </h3>
            <Badge variant="secondary" size="sm">
              <Var>{activePins.length}</Var>
            </Badge>
          </div>

          {activePins.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-card/50 p-5 text-center">
              <p className="text-xs text-muted-foreground">
                <T>No pinned tasks yet. Pin a prompt above or promote an idea from the inbox.</T>
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {activePins.map((pin) => {
                const linkedProject = pin.projectId ? projectById.get(pin.projectId) : undefined;
                return (
                  <div
                    key={pin.id}
                    className="flex items-start justify-between gap-3 rounded-xl border border-border bg-card p-3.5"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary" size="sm">
                          <T>
                            P<Var>{pin.priority}</Var>
                          </T>
                        </Badge>
                        <Badge variant={kindBadgeVariant(pin.kind)} size="sm">
                          {kindLabel(pin.kind)}
                        </Badge>
                        {pin.skipGrill ? (
                          <Badge variant="outline" size="sm">
                            <T>Skip grill</T>
                          </Badge>
                        ) : null}
                        {linkedProject ? (
                          <Badge variant="outline" size="sm">
                            <FolderGit2Icon />
                            <Var>{linkedProject.title}</Var>
                          </Badge>
                        ) : null}
                      </div>
                      <p className="text-sm text-foreground">{pin.prompt}</p>
                    </div>

                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt`Delete pinned task`}
                      disabled={!canOperate || busy}
                      onClick={() => void onDeletePin(pin.id)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-sm font-medium text-foreground">
              <T>Idea Inbox</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              {scannedLabel ? (
                <T>
                  Last scanned at <Var>{scannedLabel}</Var>
                </T>
              ) : (
                <T>Mined from threads, OpenCode sessions, TODOs, issues, and notes.</T>
              )}
            </p>
          </div>

          <Button
            size="sm"
            variant="outline"
            disabled={refreshingIdeas || busy}
            onClick={() => void onRefreshIdeas()}
          >
            <RefreshIcon refreshing={refreshingIdeas} />
            <T>Refresh Ideas</T>
          </Button>
        </div>

        {rankedIdeas.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card/50 p-6 text-center">
            <p className="text-sm font-medium text-foreground">
              <T>Inbox is empty</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>Click Refresh Ideas to scan recent chats, TODOs, issues, and markdown notes.</T>
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {rankedIdeas.map((idea) => {
              const linkedProject = idea.projectId ? projectById.get(idea.projectId) : undefined;
              return (
                <div
                  key={idea.id}
                  className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={kindBadgeVariant(idea.kindHint)} size="sm">
                          {kindLabel(idea.kindHint)}
                        </Badge>
                        {idea.sources.map((source) => (
                          <Badge key={source} variant="outline" size="sm">
                            {formatSourceBadge(source, gt)}
                          </Badge>
                        ))}
                        <Badge variant="secondary" size="sm">
                          <T>
                            <Var>{idea.mentions}</Var>x
                          </T>
                        </Badge>
                        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                          <T>
                            Score <Var>{Math.round(idea.score)}</Var>
                          </T>
                        </span>
                      </div>
                      <h3 className="text-sm font-medium text-foreground">{idea.title}</h3>
                      {idea.summary ? (
                        <p className="text-xs text-muted-foreground">{idea.summary}</p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canOperate || busy}
                        onClick={() => void handlePinCandidate(idea)}
                      >
                        <PinIcon />
                        <T>Pin</T>
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Dismiss ${{ title: idea.title }}`}
                        disabled={!canOperate || busy}
                        onClick={() => void onDismissIdea(idea.fingerprint, idea.title)}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  </div>

                  {idea.endedWith || linkedProject || idea.repoPath ? (
                    <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-2xs text-muted-foreground">
                      {linkedProject ? (
                        <span className="inline-flex items-center gap-1 font-medium text-foreground">
                          <FolderGit2Icon className="size-3" />
                          {linkedProject.title}
                        </span>
                      ) : idea.repoPath ? (
                        <span className="truncate font-mono">{idea.repoPath}</span>
                      ) : null}
                      {idea.endedWith ? (
                        <span className="truncate">
                          <T>
                            Ended with: <Var>{idea.endedWith}</Var>
                          </T>
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
