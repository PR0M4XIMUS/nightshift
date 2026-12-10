// @effect-diagnostics nodeBuiltinImport:off -- strictly read-only DatabaseSync open against external OpenCode SQLite DB.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { markerWeight, type RawIdeaSnippet } from "./IdeaRanker.ts";

const DEFAULT_MAX_SESSIONS = 120;
const MS_PER_DAY = 86_400_000;
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const MAX_SNIPPET_LENGTH = 600;
const MAX_ENDED_WITH_LENGTH = 280;

const AUTOMATED_PROMPT_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*\[(?:nightshift|sleepytoken)\]/i,
  /rules for this unattended run/i,
  /unattended overnight run/i,
  /\[scheduled task/i,
  /nightshift unattended/i,
];

interface SessionRow {
  readonly id: string;
  readonly directory: string | null;
  readonly title: string | null;
  readonly time_updated: number;
}

interface MessagePartRow {
  readonly message_id: string;
  readonly time_created: number;
  readonly message_data: string;
  readonly part_data: string | null;
}

function expandTilde(inputPath: string): string {
  if (inputPath === "~") {
    return NodeOS.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function toEpochMs(raw: number): number {
  return raw < EPOCH_MS_THRESHOLD ? raw * 1000 : raw;
}

function truncateText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function stripTaggedBlocks(text: string): string {
  return text.replace(
    /<(?:system-reminder|environment_context|command-name|command-message|local-command-stdout|ADDITIONAL_METADATA)[^>]*>[\s\S]*?<\/(?:system-reminder|environment_context|command-name|command-message|local-command-stdout|ADDITIONAL_METADATA)>/gi,
    " ",
  );
}

function cleanMessageText(raw: string): string {
  const cleaned = stripTaggedBlocks(raw).trim();
  if (cleaned.length < 12) {
    return "";
  }
  return cleaned;
}

function isAutomatedPrompt(text: string): boolean {
  return AUTOMATED_PROMPT_PATTERNS.some((pattern) => pattern.test(text));
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractPartText(partJson: string | null): string | null {
  const parsed = parseJsonObject(partJson);
  if (!parsed) return null;
  const type = typeof parsed.type === "string" ? parsed.type : "text";
  if (type !== "text" && type !== "input_text" && type !== "output_text") {
    return null;
  }
  return typeof parsed.text === "string" ? parsed.text : null;
}

function extractFallbackMessageText(messageObj: Record<string, unknown>): string | null {
  if (typeof messageObj.text === "string") {
    return messageObj.text;
  }
  if (typeof messageObj.content === "string") {
    return messageObj.content;
  }
  return null;
}

function findGitRoot(
  startDir: string | null,
  cache: Map<string, string | undefined>,
): string | undefined {
  if (!startDir || startDir.trim().length === 0) {
    return undefined;
  }
  const normalizedStart = NodePath.resolve(expandTilde(startDir));
  if (cache.has(normalizedStart)) {
    return cache.get(normalizedStart);
  }
  const visited: Array<string> = [];
  let current = normalizedStart;
  let found: string | undefined;

  while (true) {
    if (cache.has(current)) {
      found = cache.get(current);
      break;
    }
    visited.push(current);
    try {
      if (NodeFS.existsSync(NodePath.join(current, ".git"))) {
        found = current;
        break;
      }
    } catch {
      break;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  for (const dir of visited) {
    cache.set(dir, found);
  }
  return found;
}

export const collectOpenCodeSnippets = Effect.fn("OpenCodeSource.collect")(function* (input: {
  readonly dbPath: string;
  readonly lookbackDays: number;
  readonly nowMs: number;
  readonly maxSessions?: number;
}) {
  return yield* Effect.sync((): ReadonlyArray<RawIdeaSnippet> => {
    const resolvedPath = NodePath.resolve(expandTilde(input.dbPath));
    try {
      if (!NodeFS.statSync(resolvedPath).isFile()) {
        return [];
      }
    } catch {
      return [];
    }

    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      db = new NodeSqlite.DatabaseSync(resolvedPath, { readOnly: true });
      const cutoffMs = input.nowMs - Math.max(1, input.lookbackDays) * MS_PER_DAY;
      const cutoffSec = Math.floor(cutoffMs / 1000);
      const maxSessions = input.maxSessions ?? DEFAULT_MAX_SESSIONS;

      const sessions = db
        .prepare(
          `
          SELECT id, directory, title, time_updated
          FROM session
          WHERE time_archived IS NULL
            AND (
              (time_updated >= ${EPOCH_MS_THRESHOLD} AND time_updated >= ?)
              OR (time_updated < ${EPOCH_MS_THRESHOLD} AND time_updated >= ?)
            )
          ORDER BY
            CASE WHEN time_updated < ${EPOCH_MS_THRESHOLD} THEN time_updated * 1000 ELSE time_updated END DESC
          LIMIT ?
        `,
        )
        .all(cutoffMs, cutoffSec, maxSessions) as unknown as ReadonlyArray<SessionRow>;

      const selectMessages = db.prepare(
        `
        SELECT
          m.id AS message_id,
          m.time_created AS time_created,
          m.data AS message_data,
          p.data AS part_data
        FROM message AS m
        LEFT JOIN part AS p ON p.message_id = m.id
        WHERE m.session_id = ?
        ORDER BY m.time_created ASC, m.rowid ASC, p.rowid ASC
      `,
      );

      const gitRootCache = new Map<string, string | undefined>();
      const snippets: Array<RawIdeaSnippet> = [];

      for (const session of sessions) {
        if (session.title && isAutomatedPrompt(session.title)) {
          continue;
        }

        const rows = selectMessages.all(session.id) as unknown as ReadonlyArray<MessagePartRow>;
        const grouped = new Map<
          string,
          {
            readonly role: string;
            readonly parts: Array<string>;
            readonly fallbackText: string | null;
          }
        >();

        for (const row of rows) {
          let entry = grouped.get(row.message_id);
          if (!entry) {
            const msgObj = parseJsonObject(row.message_data);
            const role = typeof msgObj?.role === "string" ? msgObj.role : "";
            const fallbackText = msgObj ? extractFallbackMessageText(msgObj) : null;
            entry = { role, parts: [], fallbackText };
            grouped.set(row.message_id, entry);
          }
          const partText = extractPartText(row.part_data);
          if (partText !== null) {
            entry.parts.push(partText);
          }
        }

        const userMessages: Array<string> = [];
        let lastAssistant: string | undefined;
        let skipSession = false;

        for (const msg of grouped.values()) {
          const rawText = msg.parts.length > 0 ? msg.parts.join("\n") : (msg.fallbackText ?? "");
          if (msg.role === "user" && isAutomatedPrompt(rawText)) {
            skipSession = true;
            break;
          }
          const cleaned = cleanMessageText(rawText);
          if (cleaned.length === 0) {
            continue;
          }
          if (msg.role === "user") {
            if (userMessages[userMessages.length - 1] !== cleaned) {
              userMessages.push(cleaned);
            }
          } else if (msg.role === "assistant") {
            lastAssistant = cleaned;
          }
        }

        if (skipSession || userMessages.length === 0) {
          continue;
        }

        const repoPath = findGitRoot(session.directory, gitRootCache);
        const whenIso = DateTime.formatIso(DateTime.makeUnsafe(toEpochMs(session.time_updated)));
        const location = `opencode:${session.id}`;
        const endedWith =
          lastAssistant !== undefined
            ? truncateText(lastAssistant, MAX_ENDED_WITH_LENGTH)
            : undefined;

        const firstPrompt = userMessages[0];
        if (firstPrompt !== undefined) {
          snippets.push({
            source: "opencode",
            location,
            text: truncateText(firstPrompt, MAX_SNIPPET_LENGTH),
            whenIso,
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
              source: "opencode",
              location,
              text: truncateText(followUp, MAX_SNIPPET_LENGTH),
              whenIso,
              ...(repoPath !== undefined ? { repoPath } : {}),
              weight: mw,
            });
          }
        }
      }

      return snippets;
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error on read-only handle.
      }
    }
  });
});
