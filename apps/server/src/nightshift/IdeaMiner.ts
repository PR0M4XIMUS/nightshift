import type { NightshiftConfig, NightshiftIdeaCandidate, ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { rankIdeaSnippets, type RawIdeaSnippet } from "./IdeaRanker.ts";
import { collectMarkdownSnippets } from "./MarkdownSource.ts";
import { collectOpenCodeSnippets } from "./OpenCodeSource.ts";
import { collectRepoAndIssueSnippets } from "./RepoSource.ts";
import { collectT3ThreadSnippets } from "./T3ThreadSource.ts";

const DEFAULT_OPENCODE_DB_PATH = "~/.local/share/opencode/opencode.db";
const MAX_MINED_CANDIDATES = 60;

export interface IdeaMinerInput {
  readonly config: NightshiftConfig;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
  readonly dismissedFingerprints: ReadonlySet<string>;
  readonly historyTexts: ReadonlyArray<string>;
}

export interface IdeaMinerResult {
  readonly ideas: ReadonlyArray<NightshiftIdeaCandidate>;
  readonly sourceCounts: Readonly<Record<string, number>>;
}

export interface IdeaMinerShape {
  readonly mine: (input: IdeaMinerInput) => Effect.Effect<IdeaMinerResult>;
}

export class IdeaMiner extends Context.Service<IdeaMiner, IdeaMinerShape>()(
  "t3/nightshift/IdeaMiner",
) {}

export const layer: Layer.Layer<IdeaMiner, never, SqlClient.SqlClient> = Layer.effect(
  IdeaMiner,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const mine = Effect.fn("IdeaMiner.mine")(function* (input: IdeaMinerInput) {
      const nowMs = yield* Clock.currentTimeMillis;
      const { sources } = input.config;
      const lookbackDays = sources.lookbackDays;

      const allowedIds =
        input.config.allowedProjectIds.length > 0
          ? new Set(input.config.allowedProjectIds)
          : undefined;
      const scopedProjects = allowedIds
        ? input.projects.filter((project) => allowedIds.has(project.id))
        : input.projects;

      const collectors: Array<Effect.Effect<ReadonlyArray<RawIdeaSnippet>>> = [];

      if (sources.t3Threads) {
        collectors.push(
          collectT3ThreadSnippets({ lookbackDays, nowMs }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        );
      }

      if (sources.opencodeDb) {
        collectors.push(
          collectOpenCodeSnippets({
            dbPath: sources.opencodeDbPath ?? DEFAULT_OPENCODE_DB_PATH,
            lookbackDays,
            nowMs,
          }),
        );
      }

      if (sources.repoTodos || sources.issues) {
        collectors.push(
          collectRepoAndIssueSnippets({
            projects: scopedProjects,
            extraRoots: input.config.extraScanRepoRoots,
            lookbackDays,
            includeTodos: sources.repoTodos,
            includeIssues: sources.issues,
            nowMs,
          }),
        );
      }

      if (sources.markdownNotes && sources.markdownDirs.length > 0) {
        collectors.push(
          collectMarkdownSnippets({
            dirs: sources.markdownDirs,
            lookbackDays,
            nowMs,
          }),
        );
      }

      const batches = yield* Effect.all(collectors, { concurrency: "unbounded" });
      const allSnippets: Array<RawIdeaSnippet> = [];
      const sourceCounts: Record<string, number> = {};

      for (const batch of batches) {
        for (const snippet of batch) {
          allSnippets.push(snippet);
          sourceCounts[snippet.source] = (sourceCounts[snippet.source] ?? 0) + 1;
        }
      }

      const ideas = rankIdeaSnippets({
        snippets: allSnippets,
        limit: MAX_MINED_CANDIDATES,
        dismissedFingerprints: input.dismissedFingerprints,
        historyTitlesAndBriefs: input.historyTexts,
        nowMs,
      });

      return {
        ideas,
        sourceCounts,
      };
    });

    return IdeaMiner.of({ mine });
  }),
);
