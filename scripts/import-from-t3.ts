// @effect-diagnostics nodeBuiltinImport:off -- standalone Node 26 CLI script using only Node built-ins.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const EXCLUDED_SETTING_KEYS: ReadonlySet<string> = new Set([
  "worktreesDirectory",
  "previousWorktreesDirectories",
  "environmentName",
  "environmentIcon",
  "cloudSpeechCredentials",
  "secretProviders",
  "deviceHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
]);

const BASE_PROJECTION_PROJECTS_DDL = `
CREATE TABLE IF NOT EXISTS projection_projects (
  project_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  default_model TEXT,
  scripts_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
)
`;

interface CliOptions {
  readonly dryRun: boolean;
  readonly fromDir: string;
  readonly toDir: string;
  readonly help: boolean;
}

interface TableColumnInfo {
  readonly name: string;
}

interface ProjectSummaryItem {
  readonly projectId: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly reason?: string;
}

interface SettingsMergeSummary {
  readonly sourceFound: boolean;
  readonly importedKeys: Array<string>;
  readonly skippedKeys: Array<string>;
  readonly changed: boolean;
  readonly merged: Record<string, unknown>;
}

function expandTilde(inputPath: string): string {
  if (inputPath === "~") return NodeOS.homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parseArgs(argv: ReadonlyArray<string>): CliOptions {
  let dryRun = false;
  let help = false;
  let fromDir = NodePath.join(NodeOS.homedir(), ".t3", "userdata");
  let toDir = NodePath.join(NodeOS.homedir(), ".nightshift", "userdata");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--from" && argv[i + 1]) {
      fromDir = expandTilde(argv[i + 1]!);
      i += 1;
    } else if (arg === "--to" && argv[i + 1]) {
      toDir = expandTilde(argv[i + 1]!);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    dryRun,
    fromDir: NodePath.resolve(fromDir),
    toDir: NodePath.resolve(toDir),
    help,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findSourceDbPath(fromDir: string): string | null {
  for (const name of ["statev2.sqlite", "state.sqlite"]) {
    const candidate = NodePath.join(fromDir, name);
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function listTableColumns(db: NodeSqlite.DatabaseSync, tableName: string): ReadonlyArray<string> {
  const rows = db
    .prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`)
    .all() as unknown as ReadonlyArray<TableColumnInfo>;
  return rows.map((row) => row.name);
}

function tableExists(db: NodeSqlite.DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== undefined;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!NodeFS.existsSync(filePath)) return null;
  const raw = NodeFS.readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function mergeSettings(
  sourceSettingsPath: string,
  targetSettingsPath: string,
): SettingsMergeSummary {
  const source = readJsonObject(sourceSettingsPath);
  if (!source) {
    return {
      sourceFound: false,
      importedKeys: [],
      skippedKeys: [],
      changed: false,
      merged: {},
    };
  }

  const target = readJsonObject(targetSettingsPath) ?? {};
  const merged: Record<string, unknown> = structuredClone(target);
  const importedKeys: Array<string> = [];
  const skippedKeys: Array<string> = [];
  let changed = !NodeFS.existsSync(targetSettingsPath);

  for (const [key, sourceValue] of Object.entries(source)) {
    if (EXCLUDED_SETTING_KEYS.has(key)) {
      skippedKeys.push(`${key} (host-specific or secret)`);
      continue;
    }

    if (!Object.hasOwn(merged, key)) {
      merged[key] = structuredClone(sourceValue);
      importedKeys.push(key);
      changed = true;
      continue;
    }

    const targetValue = merged[key];
    if (isPlainObject(sourceValue) && isPlainObject(targetValue)) {
      let nestedImported = 0;
      for (const [subKey, subValue] of Object.entries(sourceValue)) {
        if (!Object.hasOwn(targetValue, subKey)) {
          targetValue[subKey] = structuredClone(subValue);
          importedKeys.push(`${key}.${subKey}`);
          nestedImported += 1;
          changed = true;
        } else {
          skippedKeys.push(`${key}.${subKey} (already configured)`);
        }
      }
      if (nestedImported === 0 && Object.keys(sourceValue).length === 0) {
        skippedKeys.push(`${key} (already configured)`);
      }
      continue;
    }

    skippedKeys.push(`${key} (already configured)`);
  }

  return {
    sourceFound: true,
    importedKeys,
    skippedKeys,
    changed,
    merged,
  };
}

function isInsideDir(parentDir: string, candidatePath: string): boolean {
  const relative = NodePath.relative(parentDir, NodePath.resolve(candidatePath));
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

function resolveSourceHomeDir(fromDir: string): string | null {
  const base = NodePath.basename(fromDir);
  if (base === "userdata" || base === "dev") {
    return NodePath.dirname(fromDir);
  }
  return null;
}

function importProjects(options: CliOptions): {
  readonly sourceDbPath: string | null;
  readonly targetDbPath: string;
  readonly imported: Array<ProjectSummaryItem>;
  readonly skipped: Array<ProjectSummaryItem>;
  readonly initializedBaseTable: boolean;
} {
  const sourceDbPath = findSourceDbPath(options.fromDir);
  const targetDbPath = NodePath.join(options.toDir, "statev2.sqlite");
  const imported: Array<ProjectSummaryItem> = [];
  const skipped: Array<ProjectSummaryItem> = [];
  let initializedBaseTable = false;

  if (!sourceDbPath) {
    return { sourceDbPath, targetDbPath, imported, skipped, initializedBaseTable };
  }

  const sourceDb = new NodeSqlite.DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    if (!tableExists(sourceDb, "projection_projects")) {
      return { sourceDbPath, targetDbPath, imported, skipped, initializedBaseTable };
    }

    const sourceColumns = listTableColumns(sourceDb, "projection_projects");
    const hasDeletedAt = sourceColumns.includes("deleted_at");
    const sourceRows = sourceDb
      .prepare("SELECT * FROM projection_projects ORDER BY created_at ASC, project_id ASC")
      .all() as Array<Record<string, unknown>>;

    const targetDbExists = NodeFS.existsSync(targetDbPath);
    const existingIds = new Set<string>();
    const existingRoots = new Set<string>();
    let targetColumns: ReadonlyArray<string> = [
      "project_id",
      "title",
      "workspace_root",
      "scripts_json",
      "created_at",
      "updated_at",
      "deleted_at",
    ];

    if (targetDbExists) {
      const inspectTargetDb = new NodeSqlite.DatabaseSync(targetDbPath, { readOnly: true });
      try {
        if (tableExists(inspectTargetDb, "projection_projects")) {
          targetColumns = listTableColumns(inspectTargetDb, "projection_projects");
          const existingRows = inspectTargetDb
            .prepare("SELECT project_id, workspace_root, deleted_at FROM projection_projects")
            .all() as Array<Record<string, unknown>>;
          for (const row of existingRows) {
            if (typeof row.project_id === "string") existingIds.add(row.project_id);
            if (row.deleted_at === null && typeof row.workspace_root === "string") {
              existingRoots.add(row.workspace_root);
            }
          }
        }
      } finally {
        inspectTargetDb.close();
      }
    }

    const commonColumns = sourceColumns.filter((col) => targetColumns.includes(col));
    const sourceHomeDir = resolveSourceHomeDir(options.fromDir);
    const rowsToInsert: Array<Record<string, unknown>> = [];

    for (const row of sourceRows) {
      const projectId = String(row.project_id ?? "");
      const title = String(row.title ?? "");
      const workspaceRoot = String(row.workspace_root ?? "");

      if (hasDeletedAt && row.deleted_at !== null && row.deleted_at !== undefined) {
        skipped.push({ projectId, title, workspaceRoot, reason: "deleted in source" });
        continue;
      }
      if (sourceHomeDir && workspaceRoot && isInsideDir(sourceHomeDir, workspaceRoot)) {
        skipped.push({
          projectId,
          title,
          workspaceRoot,
          reason: "internal source home path",
        });
        continue;
      }
      if (existingIds.has(projectId)) {
        skipped.push({ projectId, title, workspaceRoot, reason: "already exists by id" });
        continue;
      }
      if (existingRoots.has(workspaceRoot)) {
        skipped.push({
          projectId,
          title,
          workspaceRoot,
          reason: "already exists by workspace_root",
        });
        continue;
      }

      existingIds.add(projectId);
      existingRoots.add(workspaceRoot);
      rowsToInsert.push(row);
      imported.push({ projectId, title, workspaceRoot });
    }

    if (!options.dryRun && rowsToInsert.length > 0) {
      NodeFS.mkdirSync(options.toDir, { recursive: true, mode: 0o700 });
      const targetDb = new NodeSqlite.DatabaseSync(targetDbPath);
      try {
        if (!tableExists(targetDb, "projection_projects")) {
          targetDb.exec(BASE_PROJECTION_PROJECTS_DDL);
          initializedBaseTable = true;
        }

        const actualTargetColumns = listTableColumns(targetDb, "projection_projects");
        const insertColumns = commonColumns.filter((col) => actualTargetColumns.includes(col));
        const columnListSql = insertColumns.map(quoteIdentifier).join(", ");
        const placeholdersSql = insertColumns.map(() => "?").join(", ");
        const insertStmt = targetDb.prepare(
          `INSERT OR IGNORE INTO projection_projects (${columnListSql}) VALUES (${placeholdersSql})`,
        );

        targetDb.exec("BEGIN");
        try {
          for (const row of rowsToInsert) {
            const values = insertColumns.map(
              (col) => (row[col] ?? null) as NodeSqlite.SQLInputValue,
            );
            insertStmt.run(...values);
          }
          targetDb.exec("COMMIT");
        } catch (error) {
          targetDb.exec("ROLLBACK");
          throw error;
        }
      } finally {
        targetDb.close();
      }
    }
  } finally {
    sourceDb.close();
  }

  return { sourceDbPath, targetDbPath, imported, skipped, initializedBaseTable };
}

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: node scripts/import-from-t3.ts [--dry-run] [--from <dir>] [--to <dir>]",
      "",
      "Safely copies registered projects (projection_projects) and non-conflicting",
      "settings (settings.json) from ~/.t3/userdata (read-only) into ~/.nightshift/userdata.",
      "",
      "Options:",
      "  --dry-run       Inspect and print what would be imported without writing anything",
      "  --from <dir>    Source userdata directory (default: ~/.t3/userdata)",
      "  --to <dir>      Target userdata directory (default: ~/.nightshift/userdata)",
      "  -h, --help      Show this help message",
      "",
    ].join("\n"),
  );
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (options.fromDir === options.toDir) {
    throw new Error(
      `Refusing to import: source and target directories are identical (${options.fromDir}).`,
    );
  }

  if (!NodeFS.existsSync(options.fromDir)) {
    process.stdout.write(`Source directory not found: ${options.fromDir}. Nothing to import.\n`);
    return;
  }

  const modeLabel = options.dryRun ? "DRY RUN" : "APPLY";
  process.stdout.write(`Nightshift import from T3 (${modeLabel})\n`);
  process.stdout.write(`  Source (read-only): ${options.fromDir}\n`);
  process.stdout.write(`  Target:             ${options.toDir}\n\n`);

  const projectResult = importProjects(options);
  process.stdout.write("Projects (projection_projects):\n");
  if (!projectResult.sourceDbPath) {
    process.stdout.write(
      "  No source SQLite database found (checked statev2.sqlite, state.sqlite).\n",
    );
  } else {
    process.stdout.write(
      `  ${options.dryRun ? "Would import" : "Imported"}: ${projectResult.imported.length}\n`,
    );
    for (const item of projectResult.imported) {
      process.stdout.write(`    + ${item.title} (${item.workspaceRoot})\n`);
    }
    process.stdout.write(`  Skipped: ${projectResult.skipped.length}\n`);
    for (const item of projectResult.skipped) {
      process.stdout.write(`    - ${item.title} (${item.workspaceRoot}): ${item.reason}\n`);
    }
    if (projectResult.initializedBaseTable) {
      process.stdout.write(
        "  Note: Created initial projection_projects table in target statev2.sqlite; Nightshift migrations will complete the schema on first boot.\n",
      );
    }
  }

  const sourceSettingsPath = NodePath.join(options.fromDir, "settings.json");
  const targetSettingsPath = NodePath.join(options.toDir, "settings.json");
  const settingsResult = mergeSettings(sourceSettingsPath, targetSettingsPath);

  process.stdout.write("\nSettings (settings.json):\n");
  if (!settingsResult.sourceFound) {
    process.stdout.write("  No source settings.json found.\n");
  } else {
    if (!options.dryRun && settingsResult.changed) {
      NodeFS.mkdirSync(options.toDir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(
        targetSettingsPath,
        `${JSON.stringify(settingsResult.merged, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }
    process.stdout.write(
      `  ${options.dryRun ? "Would import" : "Imported"} keys (${settingsResult.importedKeys.length}): ${
        settingsResult.importedKeys.length > 0 ? settingsResult.importedKeys.join(", ") : "none"
      }\n`,
    );
    process.stdout.write(
      `  Skipped keys (${settingsResult.skippedKeys.length}): ${
        settingsResult.skippedKeys.length > 0 ? settingsResult.skippedKeys.join(", ") : "none"
      }\n`,
    );
  }
}

main();
