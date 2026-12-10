import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const DEFAULT_INHIBIT_REASON = "Nightshift autonomous run";

export interface NightSleepInhibitorCommandSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly awaitStdoutReady: boolean;
}

export interface NightSleepInhibitorHandle {
  readonly active: boolean;
  readonly pid?: number;
}

export function buildNightSleepInhibitorCommand(
  platform: NodeJS.Platform,
  serverPid: number,
  reason?: string,
): NightSleepInhibitorCommandSpec | undefined {
  const why = reason?.trim() || DEFAULT_INHIBIT_REASON;
  switch (platform) {
    case "linux":
      return {
        command: "systemd-inhibit",
        args: [
          "--what=sleep:idle",
          "--who=Nightshift",
          `--why=${why}`,
          "--mode=block",
          // systemd-inhibit spawns this command only after logind grants the lock.
          "sh",
          "-c",
          'echo && while kill -0 "$0" 2>/dev/null; do sleep 5; done',
          String(serverPid),
        ],
        awaitStdoutReady: true,
      };
    case "darwin":
      return {
        command: "caffeinate",
        args: ["-i", "-w", String(serverPid)],
        awaitStdoutReady: false,
      };
    default:
      return undefined;
  }
}

export const acquireNightSleepInhibitor = Effect.fn("nightshift.acquireNightSleepInhibitor")(
  function* (
    reason?: string,
  ): Effect.fn.Return<
    NightSleepInhibitorHandle,
    never,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > {
    const platform = yield* HostProcess.Platform;
    const spec = buildNightSleepInhibitorCommand(platform, process.pid, reason);
    if (spec === undefined) {
      return { active: false };
    }

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spec.command, spec.args, {
          detached: false,
          shell: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      )
      .pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("nightshift sleep inhibitor could not start", {
            command: spec.command,
            cause,
          }),
        ),
        Effect.orElseSucceed(() => null),
      );

    if (child === null) {
      return { active: false };
    }

    const pid = Number(child.pid);
    const held = yield* Ref.make(false);
    yield* Effect.addFinalizer(() =>
      Effect.when(Effect.logInfo("nightshift released sleep inhibitor", { pid }), Ref.get(held)),
    );

    const stderrFiber = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.orElseSucceed(() => ""),
      Effect.forkScoped,
    );

    if (!spec.awaitStdoutReady) {
      yield* Ref.set(held, true);
      yield* Effect.logInfo("nightshift holding sleep inhibitor", {
        command: spec.command,
        pid,
      });
      yield* child.exitCode.pipe(
        Effect.andThen((exitCode) =>
          Effect.logWarning("nightshift sleep inhibitor exited early", {
            command: spec.command,
            pid,
            exitCode: Number(exitCode),
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
      return { active: true, pid };
    }

    const readyOutcome = yield* child.stdout.pipe(
      Stream.take(1),
      Stream.runHead,
      Effect.map((chunk) => (Option.isSome(chunk) ? ("ready" as const) : ("closed" as const))),
      Effect.orElseSucceed(() => "closed" as const),
      Effect.timeoutOption("2 seconds"),
    );

    if (Option.isSome(readyOutcome) && readyOutcome.value === "ready") {
      yield* Ref.set(held, true);
      yield* Effect.logInfo("nightshift holding sleep inhibitor", {
        command: spec.command,
        pid,
      });
      return { active: true, pid };
    }

    const exitCode = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.orElseSucceed(() => -1),
      Effect.timeoutOption("500 millis"),
    );
    const stderr = yield* Fiber.join(stderrFiber).pipe(
      Effect.timeoutOption("250 millis"),
      Effect.map((value) => Option.getOrElse(value, () => "").trim()),
    );

    yield* Effect.logWarning("nightshift sleep inhibitor did not acquire lock", {
      command: spec.command,
      pid,
      exitCode: Option.getOrUndefined(exitCode),
      stderr,
    });
    return { active: false };
  },
);
