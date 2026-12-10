import {
  NightshiftConfig,
  ProviderInstanceId,
  type NightshiftProviderSlot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const DEFAULT_NIGHTSHIFT_PROVIDER_POOL: ReadonlyArray<NightshiftProviderSlot> = [
  {
    providerInstanceId: "antigravity" as ProviderInstanceId,
    model: "gemini-4-neon",
    options: { thought_level: "high" },
    enabled: true,
    sessionResetBurnFloorPercent: 2,
    sessionKeepFloorPercent: 15,
    longWindowFloorPercent: 20,
  },
  {
    providerInstanceId: "codex" as ProviderInstanceId,
    model: "gpt-6-luna",
    options: { reasoningEffort: "high" },
    enabled: true,
    sessionResetBurnFloorPercent: 2,
    sessionKeepFloorPercent: 15,
    longWindowFloorPercent: 20,
  },
];

export const DEFAULT_NIGHTSHIFT_CONFIG: NightshiftConfig = {
  wakeTime: "07:30",
  dispatchMode: "waterfall",
  maxConcurrentTasks: 1,
  maxTasksPerNight: 6,
  firstPick: 3,
  maxRunMinutes: 90,
  retryMinutes: 15,
  checkpointIntervalMinutes: 15,
  greenfieldRoot: "~/sleepy",
  providerPool: [...DEFAULT_NIGHTSHIFT_PROVIDER_POOL],
  allowedProjectIds: [],
  extraScanRepoRoots: [],
  schedule: {
    enabled: false,
    timeOfDay: "00:30",
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    idleGateMinutes: 30,
  },
  sources: {
    t3Threads: true,
    opencodeDb: true,
    opencodeDbPath: "~/.local/share/opencode/opencode.db",
    repoTodos: true,
    issues: true,
    markdownNotes: false,
    markdownDirs: [],
    lookbackDays: 21,
  },
};

const decodeConfigJson = Schema.decodeUnknownOption(Schema.fromJsonString(NightshiftConfig));
const encodeConfigJson = Schema.encodeSync(Schema.fromJsonString(NightshiftConfig));

export function parseStoredNightshiftConfig(rawJson: string | undefined): NightshiftConfig {
  if (!rawJson) return DEFAULT_NIGHTSHIFT_CONFIG;
  const decoded = decodeConfigJson(rawJson);
  if (decoded._tag === "None") {
    return DEFAULT_NIGHTSHIFT_CONFIG;
  }
  return decoded.value;
}

export function serializeNightshiftConfig(config: NightshiftConfig): string {
  return encodeConfigJson(config);
}
