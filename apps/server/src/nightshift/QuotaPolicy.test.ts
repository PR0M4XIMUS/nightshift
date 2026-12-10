import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type NightshiftConfig,
  type NightshiftProviderQuotaStatus,
  type NightshiftProviderSlot,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_NIGHTSHIFT_CONFIG } from "./NightshiftConfig.ts";
import {
  computeNextResetWakeMs,
  findHigherPriorityReclaimSlot,
  selectNextProviderSlot,
  selectPickerProvider,
} from "./NightDispatcher.ts";
import {
  detectRateLimitMessage,
  evaluateAllProviderQuotas,
  evaluateProviderSlotQuota,
} from "./QuotaPolicy.ts";

const ms = (iso: string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

function makeSlot(overrides: Partial<NightshiftProviderSlot> = {}): NightshiftProviderSlot {
  return {
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
    enabled: true,
    sessionResetBurnFloorPercent: 2,
    sessionKeepFloorPercent: 15,
    longWindowFloorPercent: 20,
    ...overrides,
  };
}

function makeProvider(
  overrides: Partial<ServerProvider> & {
    readonly windows?: ReadonlyArray<ServerProviderUsageWindow>;
  } = {},
): ServerProvider {
  const { windows, ...rest } = overrides;
  const checkedAt = "2026-12-10T01:00:00.000Z";
  return {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: "1.5.22",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(windows !== undefined ? { usageLimits: { checkedAt, windows } } : {}),
    ...rest,
  };
}

function makeConfig(overrides: Partial<NightshiftConfig> = {}): NightshiftConfig {
  return {
    ...DEFAULT_NIGHTSHIFT_CONFIG,
    allowedProjectIds: [ProjectId.make("proj-1")],
    ...overrides,
  };
}

describe("QuotaPolicy smart split reserve", () => {
  const nowMs = ms("2026-12-10T01:00:00.000Z");
  const wakeAtMs = ms("2026-12-10T07:30:00.000Z");

  it("uses sessionResetBurnFloorPercent when 5h session resets before wake", () => {
    const slot = makeSlot({
      sessionResetBurnFloorPercent: 2,
      sessionKeepFloorPercent: 15,
      longWindowFloorPercent: 20,
    });
    const resetBeforeWake = "2026-12-10T05:00:00.000Z";
    const weeklyAfterWake = "2026-12-15T07:00:00.000Z";

    // 10% remaining > 2% burn floor -> eligible even though below 15% keep floor.
    const eligible = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 90,
            resetsAt: resetBeforeWake,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: weeklyAfterWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(eligible.eligibility).toBe("eligible");
    expect(eligible.sessionRemainingPercent).toBe(10);
    expect(eligible.activeSessionFloorPercent).toBe(2);
    expect(eligible.activeLongWindowFloorPercent).toBe(20);

    // 2% remaining <= 2% burn floor -> reserved with session reset time.
    const reserved = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 98,
            resetsAt: resetBeforeWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(reserved.eligibility).toBe("reserved");
    expect(reserved.sessionRemainingPercent).toBe(2);
    expect(reserved.activeSessionFloorPercent).toBe(2);
    expect(reserved.nextEligibleAt).toBe(resetBeforeWake);
  });

  it("uses sessionKeepFloorPercent when 5h session resets after wake", () => {
    const slot = makeSlot({
      sessionResetBurnFloorPercent: 2,
      sessionKeepFloorPercent: 15,
    });
    const resetAfterWake = "2026-12-10T09:00:00.000Z";

    const reserved = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 90,
            resetsAt: resetAfterWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(reserved.eligibility).toBe("reserved");
    expect(reserved.sessionRemainingPercent).toBe(10);
    expect(reserved.activeSessionFloorPercent).toBe(15);
    expect(reserved.nextEligibleAt).toBe(resetAfterWake);

    const eligible = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 80,
            resetsAt: resetAfterWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(eligible.eligibility).toBe("eligible");
    expect(eligible.sessionRemainingPercent).toBe(20);
    expect(eligible.activeSessionFloorPercent).toBe(15);
  });

  it("enforces weekly and monthly floors and switches to burn floor when long window resets before wake", () => {
    const slot = makeSlot({
      sessionResetBurnFloorPercent: 2,
      sessionKeepFloorPercent: 15,
      longWindowFloorPercent: 20,
    });
    const weeklyAfterWake = "2026-12-15T12:00:00.000Z";
    const weeklyBeforeWake = "2026-12-10T06:00:00.000Z";
    const monthlyAfterWake = "2026-12-31T00:00:00.000Z";

    const weeklyReserved = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            usedPercent: 10,
            resetsAt: "2026-12-10T05:00:00.000Z",
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 82,
            resetsAt: weeklyAfterWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(weeklyReserved.eligibility).toBe("reserved");
    expect(weeklyReserved.longWindowKind).toBe("weekly");
    expect(weeklyReserved.longWindowRemainingPercent).toBe(18);
    expect(weeklyReserved.activeLongWindowFloorPercent).toBe(20);
    expect(weeklyReserved.nextEligibleAt).toBe(weeklyAfterWake);

    const weeklyBurningBeforeWake = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 85,
            resetsAt: weeklyBeforeWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(weeklyBurningBeforeWake.eligibility).toBe("eligible");
    expect(weeklyBurningBeforeWake.longWindowRemainingPercent).toBe(15);
    expect(weeklyBurningBeforeWake.activeLongWindowFloorPercent).toBe(2);

    const monthlyReserved = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "monthly_spend",
            kind: "monthly",
            label: "Monthly spend",
            usedPercent: 85,
            resetsAt: monthlyAfterWake,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(monthlyReserved.eligibility).toBe("reserved");
    expect(monthlyReserved.longWindowKind).toBe("monthly");
    expect(monthlyReserved.longWindowRemainingPercent).toBe(15);
    expect(monthlyReserved.activeLongWindowFloorPercent).toBe(20);
    expect(monthlyReserved.nextEligibleAt).toBe(monthlyAfterWake);
  });

  it("treats past resets as 100% remaining and marks 0% remaining as exhausted with earliest blocking reset", () => {
    const slot = makeSlot();
    const pastReset = "2026-12-10T00:30:00.000Z";
    const refreshed = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: pastReset,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(refreshed.eligibility).toBe("eligible");
    expect(refreshed.sessionRemainingPercent).toBe(100);

    const sessionReset = "2026-12-10T04:00:00.000Z";
    const weeklyReset = "2026-12-14T00:00:00.000Z";
    const exhausted = evaluateProviderSlotQuota({
      slot,
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: sessionReset,
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 100,
            resetsAt: weeklyReset,
          },
        ],
      }),
      nowMs,
      wakeAtMs,
    });
    expect(exhausted.eligibility).toBe("exhausted");
    expect(exhausted.nextEligibleAt).toBe(sessionReset);
  });

  it("handles disabled slots, unavailable providers, missing quota probes, and runtime blocks", () => {
    const disabled = evaluateProviderSlotQuota({
      slot: makeSlot({ enabled: false }),
      priorityIndex: 0,
      provider: makeProvider(),
      nowMs,
      wakeAtMs,
    });
    expect(disabled.eligibility).toBe("unavailable");
    expect(disabled.reason).toBe("Disabled in Night Mode pool");

    const errored = evaluateProviderSlotQuota({
      slot: makeSlot(),
      priorityIndex: 0,
      provider: makeProvider({ status: "error" }),
      nowMs,
      wakeAtMs,
    });
    expect(errored.eligibility).toBe("unavailable");

    const disabledProvider = evaluateProviderSlotQuota({
      slot: makeSlot(),
      priorityIndex: 0,
      provider: makeProvider({ status: "disabled", enabled: false }),
      nowMs,
      wakeAtMs,
    });
    expect(disabledProvider.eligibility).toBe("unavailable");

    const missingProvider = evaluateProviderSlotQuota({
      slot: makeSlot(),
      priorityIndex: 0,
      provider: undefined,
      nowMs,
      wakeAtMs,
    });
    expect(missingProvider.eligibility).toBe("unavailable");

    const noProbe = evaluateProviderSlotQuota({
      slot: makeSlot(),
      priorityIndex: 0,
      provider: makeProvider({
        usageLimits: {
          checkedAt: "2026-12-10T01:00:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: "Could not read limits." },
        },
      }),
      nowMs,
      wakeAtMs,
    });
    expect(noProbe.eligibility).toBe("eligible");
    expect(noProbe.reason).toBe("No live quota probe; will run until provider reports a limit");

    const blockedUntil = ms("2026-12-10T03:30:00.000Z");
    const runtimeBlocked = evaluateProviderSlotQuota({
      slot: makeSlot(),
      priorityIndex: 0,
      provider: makeProvider({
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 10,
            resetsAt: "2026-12-10T05:00:00.000Z",
          },
        ],
      }),
      nowMs,
      wakeAtMs,
      runtimeBlockedUntilMs: blockedUntil,
    });
    expect(runtimeBlocked.eligibility).toBe("exhausted");
    expect(runtimeBlocked.nextEligibleAt).toBe("2026-12-10T03:30:00.000Z");
  });
});

describe("QuotaPolicy Antigravity model-group separation", () => {
  const nowMs = ms("2026-12-10T01:00:00.000Z");
  const wakeAtMs = ms("2026-12-10T07:30:00.000Z");

  it("separates Antigravity Gemini windows from Claude and GPT windows", () => {
    const provider = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini Models · 5-hour",
          usedPercent: 100,
          resetsAt: "2026-12-10T04:00:00.000Z",
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini Models · Weekly",
          usedPercent: 50,
          resetsAt: "2026-12-15T06:00:00.000Z",
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude and GPT models · 5-hour",
          usedPercent: 10,
          resetsAt: "2026-12-10T05:00:00.000Z",
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude and GPT models · Weekly",
          usedPercent: 25,
          resetsAt: "2026-12-15T06:00:00.000Z",
        },
      ],
    });

    const geminiStatus = evaluateProviderSlotQuota({
      slot: makeSlot({ model: "gemini-4-neon" }),
      priorityIndex: 0,
      provider,
      nowMs,
      wakeAtMs,
    });
    expect(geminiStatus.eligibility).toBe("exhausted");
    expect(geminiStatus.sessionRemainingPercent).toBe(0);
    expect(geminiStatus.longWindowRemainingPercent).toBe(50);
    expect(geminiStatus.nextEligibleAt).toBe("2026-12-10T04:00:00.000Z");

    const claudeStatus = evaluateProviderSlotQuota({
      slot: makeSlot({ model: "claude-opus-4-6" }),
      priorityIndex: 1,
      provider,
      nowMs,
      wakeAtMs,
    });
    expect(claudeStatus.eligibility).toBe("eligible");
    expect(claudeStatus.sessionRemainingPercent).toBe(90);
    expect(claudeStatus.longWindowRemainingPercent).toBe(75);

    const gptStatus = evaluateProviderSlotQuota({
      slot: makeSlot({ model: "gpt-5.4" }),
      priorityIndex: 2,
      provider,
      nowMs,
      wakeAtMs,
    });
    expect(gptStatus.eligibility).toBe("eligible");
    expect(gptStatus.sessionRemainingPercent).toBe(90);
  });

  it("prefers explicit modelIds metadata over heuristic group matching", () => {
    const provider = makeProvider({
      windows: [
        {
          id: "bucket-a",
          kind: "session",
          label: "Bucket A",
          modelIds: ["gemini-4-neon"],
          usedPercent: 100,
          resetsAt: "2026-12-10T04:00:00.000Z",
        },
        {
          id: "bucket-b",
          kind: "session",
          label: "Bucket B",
          modelIds: ["claude-sonnet-4"],
          usedPercent: 15,
          resetsAt: "2026-12-10T04:00:00.000Z",
        },
      ],
    });

    const gemini = evaluateProviderSlotQuota({
      slot: makeSlot({ model: "gemini-4-neon" }),
      priorityIndex: 0,
      provider,
      nowMs,
      wakeAtMs,
    });
    expect(gemini.eligibility).toBe("exhausted");

    const claude = evaluateProviderSlotQuota({
      slot: makeSlot({ model: "claude-sonnet-4" }),
      priorityIndex: 1,
      provider,
      nowMs,
      wakeAtMs,
    });
    expect(claude.eligibility).toBe("eligible");
    expect(claude.sessionRemainingPercent).toBe(85);
  });

  it("evaluates full pool via evaluateAllProviderQuotas with runtime blocks", () => {
    const config = makeConfig({
      providerPool: [
        makeSlot({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        }),
        makeSlot({ providerInstanceId: ProviderInstanceId.make("codex"), model: "gpt-6-luna" }),
      ],
    });
    const providers = [
      makeProvider({
        instanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 20 }],
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 10 }],
      }),
    ];

    const statuses = evaluateAllProviderQuotas({
      config,
      providers,
      nowMs,
      wakeAtMs,
      runtimeBlocks: new Map([["antigravity", ms("2026-12-10T03:00:00.000Z")]]),
    });

    expect(statuses).toHaveLength(2);
    expect(statuses[0]?.eligibility).toBe("exhausted");
    expect(statuses[0]?.nextEligibleAt).toBe("2026-12-10T03:00:00.000Z");
    expect(statuses[1]?.eligibility).toBe("eligible");
  });
});

describe("NightDispatcher", () => {
  const slot0 = makeSlot({
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-4-neon",
  });
  const slot1 = makeSlot({
    providerInstanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-luna",
  });
  const slot2 = makeSlot({
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus-4-6",
  });

  function makeStatus(
    slot: NightshiftProviderSlot,
    priorityIndex: number,
    eligibility: NightshiftProviderQuotaStatus["eligibility"],
    nextEligibleAt?: string,
  ): NightshiftProviderQuotaStatus {
    return {
      providerInstanceId: slot.providerInstanceId,
      model: slot.model,
      enabled: slot.enabled,
      priorityIndex,
      eligibility,
      reason: eligibility,
      ...(nextEligibleAt !== undefined ? { nextEligibleAt } : {}),
    };
  }

  it("picks highest-priority eligible slot in waterfall mode and falls through only when higher slots are ineligible", () => {
    const config = makeConfig({
      dispatchMode: "waterfall",
      maxConcurrentTasks: 2,
      providerPool: [slot0, slot1, slot2],
    });

    const allEligible = [
      makeStatus(slot0, 0, "eligible"),
      makeStatus(slot1, 1, "eligible"),
      makeStatus(slot2, 2, "eligible"),
    ];
    expect(selectPickerProvider(config, allEligible)?.providerInstanceId).toBe("antigravity");
    // Even with 1 active task on slot0, waterfall stays on slot0 while eligible.
    expect(
      selectNextProviderSlot({
        config,
        statuses: allEligible,
        activeCountByProvider: new Map([["antigravity", 1]]),
      })?.providerInstanceId,
    ).toBe("antigravity");

    // Global maxConcurrentTasks cap reached -> returns null.
    expect(
      selectNextProviderSlot({
        config,
        statuses: allEligible,
        activeCountByProvider: new Map([["antigravity", 2]]),
      }),
    ).toBeNull();

    // Slot 0 exhausted, slot 1 reserved -> falls through to slot 2.
    const fallthrough = [
      makeStatus(slot0, 0, "exhausted", "2026-12-10T04:00:00.000Z"),
      makeStatus(slot1, 1, "reserved", "2026-12-10T05:00:00.000Z"),
      makeStatus(slot2, 2, "eligible"),
    ];
    expect(selectPickerProvider(config, fallthrough)?.providerInstanceId).toBe("claudeAgent");
    expect(
      selectNextProviderSlot({
        config,
        statuses: fallthrough,
        activeCountByProvider: new Map(),
      })?.providerInstanceId,
    ).toBe("claudeAgent");
  });

  it("balances active load in parallel mode and tie-breaks by priorityIndex", () => {
    const config = makeConfig({
      dispatchMode: "parallel",
      maxConcurrentTasks: 3,
      providerPool: [slot0, slot1, slot2],
    });
    const statuses = [
      makeStatus(slot0, 0, "eligible"),
      makeStatus(slot1, 1, "eligible"),
      makeStatus(slot2, 2, "eligible"),
    ];

    expect(
      selectNextProviderSlot({
        config,
        statuses,
        activeCountByProvider: new Map(),
      })?.providerInstanceId,
    ).toBe("antigravity");

    expect(
      selectNextProviderSlot({
        config,
        statuses,
        activeCountByProvider: new Map([["antigravity", 1]]),
      })?.providerInstanceId,
    ).toBe("codex");

    expect(
      selectNextProviderSlot({
        config,
        statuses,
        activeCountByProvider: new Map([
          ["antigravity", 1],
          ["codex", 1],
        ]),
      })?.providerInstanceId,
    ).toBe("claudeAgent");

    // Global concurrency cap reached.
    expect(
      selectNextProviderSlot({
        config,
        statuses,
        activeCountByProvider: new Map([
          ["antigravity", 1],
          ["codex", 1],
          ["claudeAgent", 1],
        ]),
      }),
    ).toBeNull();
  });

  it("reclaims higher-priority slot after reset only in waterfall mode", () => {
    const waterfallConfig = makeConfig({
      dispatchMode: "waterfall",
      providerPool: [slot0, slot1, slot2],
    });
    const parallelConfig = makeConfig({
      dispatchMode: "parallel",
      providerPool: [slot0, slot1, slot2],
    });

    const resetRecovered = [
      makeStatus(slot0, 0, "eligible"),
      makeStatus(slot1, 1, "eligible"),
      makeStatus(slot2, 2, "eligible"),
    ];

    expect(
      findHigherPriorityReclaimSlot({
        config: waterfallConfig,
        statuses: resetRecovered,
        currentProviderInstanceId: "codex",
      })?.providerInstanceId,
    ).toBe("antigravity");

    expect(
      findHigherPriorityReclaimSlot({
        config: waterfallConfig,
        statuses: resetRecovered,
        currentProviderInstanceId: "antigravity",
      }),
    ).toBeNull();

    expect(
      findHigherPriorityReclaimSlot({
        config: parallelConfig,
        statuses: resetRecovered,
        currentProviderInstanceId: "codex",
      }),
    ).toBeNull();

    const slot0StillExhausted = [
      makeStatus(slot0, 0, "exhausted", "2026-12-10T04:00:00.000Z"),
      makeStatus(slot1, 1, "eligible"),
      makeStatus(slot2, 2, "eligible"),
    ];
    expect(
      findHigherPriorityReclaimSlot({
        config: waterfallConfig,
        statuses: slot0StillExhausted,
        currentProviderInstanceId: "claudeAgent",
      })?.providerInstanceId,
    ).toBe("codex");
    expect(
      findHigherPriorityReclaimSlot({
        config: waterfallConfig,
        statuses: slot0StillExhausted,
        currentProviderInstanceId: "codex",
      }),
    ).toBeNull();
  });

  it("computes earliest next reset wake strictly between nowMs and wakeAtMs", () => {
    const nowMs = ms("2026-12-10T01:00:00.000Z");
    const wakeAtMs = ms("2026-12-10T07:30:00.000Z");

    const statuses = [
      makeStatus(slot0, 0, "exhausted", "2026-12-10T05:00:00.000Z"),
      makeStatus(slot1, 1, "reserved", "2026-12-10T03:15:00.000Z"),
      makeStatus(slot2, 2, "exhausted", "2026-12-10T09:00:00.000Z"),
    ];
    expect(computeNextResetWakeMs(statuses, nowMs, wakeAtMs)).toBe(ms("2026-12-10T03:15:00.000Z"));

    // Boundary values equal to nowMs or wakeAtMs are excluded.
    const boundaries = [
      makeStatus(slot0, 0, "exhausted", "2026-12-10T01:00:00.000Z"),
      makeStatus(slot1, 1, "exhausted", "2026-12-10T07:30:00.000Z"),
    ];
    expect(computeNextResetWakeMs(boundaries, nowMs, wakeAtMs)).toBeNull();
  });
});

describe("detectRateLimitMessage", () => {
  const nowMs = ms("2026-12-10T01:00:00.000Z");
  const utc = DateTime.zoneMakeNamedUnsafe("UTC");

  it("detects Antigravity, Codex, and Claude rate-limit errors", () => {
    expect(
      detectRateLimitMessage("Error: RESOURCE_EXHAUSTED on Gemini bucket", nowMs, utc).hit,
    ).toBe(true);
    expect(detectRateLimitMessage("You are out of quota for this model.", nowMs, utc).hit).toBe(
      true,
    );
    expect(detectRateLimitMessage("Hit your 5-hour limit. Please wait.", nowMs, utc).hit).toBe(
      true,
    );
    expect(
      detectRateLimitMessage("You've hit your usage limit. Try again later.", nowMs, utc).hit,
    ).toBe(true);
    expect(
      detectRateLimitMessage("Claude AI usage limit reached. Resets 3am (UTC)", nowMs, utc).hit,
    ).toBe(true);
    expect(detectRateLimitMessage("All unit tests passed with 0 warnings.", nowMs, utc)).toEqual({
      hit: false,
    });
  });

  it("parses ISO timestamps, relative durations, and clock reset times", () => {
    expect(
      detectRateLimitMessage(
        "RESOURCE_EXHAUSTED: quota limit reached, resets at 2026-12-10T04:30:00Z",
        nowMs,
        utc,
      ),
    ).toEqual({
      hit: true,
      resetsAtMs: ms("2026-12-10T04:30:00.000Z"),
    });

    expect(
      detectRateLimitMessage("Quota limit reached. Please try again in 45 minutes.", nowMs, utc),
    ).toEqual({
      hit: true,
      resetsAtMs: nowMs + 45 * 60_000,
    });

    expect(
      detectRateLimitMessage("Claude AI usage limit reached. Resets 3am (UTC)", nowMs, utc),
    ).toEqual({
      hit: true,
      resetsAtMs: ms("2026-12-10T03:00:00.000Z"),
    });

    expect(detectRateLimitMessage("Hit your 5-hour limit, resets 03:30", nowMs, utc)).toEqual({
      hit: true,
      resetsAtMs: ms("2026-12-10T03:30:00.000Z"),
    });

    // When clock reset time already passed today, rolls to tomorrow.
    const lateNightMs = ms("2026-12-10T23:00:00.000Z");
    expect(
      detectRateLimitMessage("Claude AI usage limit reached. Resets 3am", lateNightMs, utc),
    ).toEqual({
      hit: true,
      resetsAtMs: ms("2026-12-11T03:00:00.000Z"),
    });
  });
});
