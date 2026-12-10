import type { ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { markerWeight, type RawIdeaSnippet } from "./IdeaRanker.ts";

const MS_PER_DAY = 86_400_000;
const MAX_THREADS = 120;
const MAX_SNIPPET_LENGTH = 600;
const MAX_ENDED_WITH_LENGTH = 280;

const NIGHTSHIFT_THREAD_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*\[(?:nightshift|sleepytoken)\]/i,
  /rules for this unattended run/i,
  /unattended overnight run/i,
  /nightshift unattended/i,
  /\[scheduled task/i,
];

interface ThreadRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly title: string;
  readonly updated_at: string;
  readonly payload_json: string;
  readonly workspace_root: string | null;
}

interface MessageRow {
  readonly message_id: string;
  readonly role: string;
  readonly payload_json: string;
}

function isNightshiftAutomatedText(text: string): boolean {
  return NIGHTSHIFT_THREAD_PATTERNS.some((pattern) => pattern.test(text));
}

function truncateText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isAuxiliaryThreadPayload(payloadJson: string): boolean {
  const payload = parseJsonObject(payloadJson);
  if (!payload) return false;
  const lineage = payload.lineage;
  if (typeof lineage === "object" && lineage !== null && !Array.isArray(lineage)) {
    const lineageRecord = lineage as Record<string, unknown>;
    if (
      lineageRecord.relationshipToParent === "subagent" ||
      lineageRecord.sideChat === true ||
      lineageRecord.workflowStep === true
    ) {
      return true;
    }
  }
  return false;
}

function extractMessagePayload(payloadJson: string): {
  readonly text: string;
  readonly createdBy: string | undefined;
} | null {
  const payload = parseJsonObject(payloadJson);
  if (!payload || typeof payload.text !== "string") {
    return null;
  }
  const text = payload.text.trim();
  if (text.length === 0) {
    return null;
  }
  const createdBy = typeof payload.createdBy === "string" ? payload.createdBy : undefined;
  return { text, createdBy };
}

export const collectT3ThreadSnippets = Effect.fn("T3ThreadSource.collect")(
  function* (input: { readonly lookbackDays: number; readonly nowMs: number }) {
    const sql = yield* SqlClient.SqlClient;
    const cutoffIso = DateTime.formatIso(
      DateTime.makeUnsafe(input.nowMs - Math.max(1, input.lookbackDays) * MS_PER_DAY),
    );

    const threads = yield* sql<ThreadRow>`
      SELECT
        t.thread_id AS thread_id,
        t.project_id AS project_id,
        t.title AS title,
        t.updated_at AS updated_at,
        t.payload_json AS payload_json,
        p.workspace_root AS workspace_root
      FROM orchestration_v2_projection_threads AS t
      LEFT JOIN projection_projects AS p
        ON p.project_id = t.project_id
        AND p.deleted_at IS NULL
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND t.updated_at >= ${cutoffIso}
      ORDER BY t.updated_at DESC
      LIMIT ${MAX_THREADS}
    `;

    const snippets: Array<RawIdeaSnippet> = [];

    for (const thread of threads) {
      if (
        isNightshiftAutomatedText(thread.title) ||
        isAuxiliaryThreadPayload(thread.payload_json)
      ) {
        continue;
      }

      const messages = yield* sql<MessageRow>`
        SELECT message_id, role, payload_json
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ${thread.thread_id}
          AND streaming = 0
        ORDER BY created_at ASC, message_id ASC
      `;

      const userMessages: Array<string> = [];
      let lastAssistant: string | undefined;
      let skipThread = false;

      for (const message of messages) {
        const parsed = extractMessagePayload(message.payload_json);
        if (!parsed) continue;
        if (message.role === "user") {
          if (parsed.createdBy === "agent") {
            continue;
          }
          if (isNightshiftAutomatedText(parsed.text)) {
            skipThread = true;
            break;
          }
          if (parsed.text.length >= 12 && userMessages[userMessages.length - 1] !== parsed.text) {
            userMessages.push(parsed.text);
          }
        } else if (message.role === "assistant") {
          if (parsed.text.length >= 12) {
            lastAssistant = parsed.text;
          }
        }
      }

      if (skipThread || userMessages.length === 0) {
        continue;
      }

      const projectId = thread.project_id as ProjectId;
      const repoPath =
        thread.workspace_root && thread.workspace_root.trim().length > 0
          ? thread.workspace_root
          : undefined;
      const location = `t3:${thread.thread_id}`;
      const endedWith =
        lastAssistant !== undefined
          ? truncateText(lastAssistant, MAX_ENDED_WITH_LENGTH)
          : undefined;

      const firstPrompt = userMessages[0];
      if (firstPrompt !== undefined) {
        snippets.push({
          source: "t3-thread",
          location,
          text: truncateText(firstPrompt, MAX_SNIPPET_LENGTH),
          whenIso: thread.updated_at,
          projectId,
          ...(repoPath !== undefined ? { repoPath } : {}),
          weight: Math.max(1.2, markerWeight(firstPrompt)),
          ...(endedWith !== undefined ? { endedWith } : {}),
        });
      }

      for (let i = 1; i < userMessages.length; i += 1) {
        const followUp = userMessages[i];
        if (followUp === undefined) continue;
        const mw = markerWeight(followUp);
        if (mw >= 2.0 && followUp.length >= 24) {
          snippets.push({
            source: "t3-thread",
            location,
            text: truncateText(followUp, MAX_SNIPPET_LENGTH),
            whenIso: thread.updated_at,
            projectId,
            ...(repoPath !== undefined ? { repoPath } : {}),
            weight: mw,
          });
        }
      }
    }

    return snippets as ReadonlyArray<RawIdeaSnippet>;
  },
  Effect.orElseSucceed((): ReadonlyArray<RawIdeaSnippet> => []),
);
