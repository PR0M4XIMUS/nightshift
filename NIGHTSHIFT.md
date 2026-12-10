# Nightshift

> **Unofficial Fork Notice:** Nightshift is an unofficial fork based on the MIT-licensed T3 Code source code (see [`LICENSE`](./LICENSE) and [`TRADEMARK.md`](./TRADEMARK.md)). It uses original Nightshift branding and is **not** affiliated with, endorsed by, or maintained by T3 Tools, Inc.

Nightshift adds an autonomous overnight **Night Mode** orchestrator on top of the local agent workbench, designed to mine backlog ideas, burn expiring provider quota safely while you sleep, and leave reviewable worktrees waiting in the morning.

---

## Coexistence with Stock `t3code-bin`

Nightshift is fully isolated from upstream `t3code-bin` so both can be installed and run side-by-side with zero file, port, or database conflicts:

| Surface             | Stock `t3code-bin`                       | Nightshift (`nightshift-git`)                               |
| ------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| App bundle          | `/usr/lib/t3code/`                       | `/usr/lib/nightshift/`                                      |
| Server CLI          | `/usr/bin/t3`                            | `/usr/bin/nightshift`                                       |
| Desktop launcher    | `/usr/bin/t3code`                        | `/usr/bin/nightshift-desktop`                               |
| Desktop entry       | `/usr/share/applications/t3code.desktop` | `/usr/share/applications/nightshift.desktop`                |
| App icon            | `t3code`                                 | `/usr/share/icons/hicolor/scalable/apps/nightshift.svg`     |
| User flags file     | `~/.config/t3code-flags.conf`            | `~/.config/nightshift-flags.conf`                           |
| Default data dir    | `~/.t3` (`T3CODE_HOME`)                  | `~/.nightshift` (`NIGHTSHIFT_HOME`)                         |
| Default server port | `3773`                                   | `3783`                                                      |
| Auto-updater        | Upstream releases                        | Disabled by default (`NIGHTSHIFT_DISABLE_AUTO_UPDATE=true`) |

Override the data directory for any run with `NIGHTSHIFT_HOME=/path/to/dir` or `--base-dir /path/to/dir`.

---

## One-Shot Project Import from `~/.t3`

To copy existing project registrations from a stock T3 Code profile into `~/.nightshift` without mutating `~/.t3`, preview with `--dry-run` first and then apply:

```bash
node scripts/import-from-t3.ts --dry-run
node scripts/import-from-t3.ts
```

This is a one-shot migration helper; after import, Nightshift maintains its own SQLite state under `~/.nightshift`.

---

## Provider Priority Waterfall & Smart Split Reserve Math

Night Mode dispatches work across an ordered **provider pool** (`waterfall` mode by default, or `parallel`):

1. **Antigravity** (`antigravity` / `gemini-4-neon`, `thought_level: "high"`)
2. **Codex** (`codex` / `gpt-6-luna`, `reasoningEffort: "high"`)

When a higher-priority slot hits its reserve floor or rate limit, Nightshift checkpoints progress and hands the task off to the next eligible slot. To add **Claude Code** later, append or reorder a Claude provider slot in the Night Mode provider pool configuration and set its reserve floors.

### Smart Split Reserve Floors

Every provider slot enforces three percentage floors relative to your configured `wakeTime` (default `07:30`):

- **2% 5-hour burn floor (`sessionResetBurnFloorPercent`):** When a provider's 5-hour session window resets _before_ `wakeTime`, Nightshift may burn down to **2%** remaining so expiring quota is not wasted.
- **15% 5-hour keep floor (`sessionKeepFloorPercent`):** When the 5-hour session window will _not_ reset before `wakeTime`, Nightshift stops at **15%** remaining to preserve morning interactive headroom.
- **20% weekly/monthly floor (`longWindowFloorPercent`):** Weekly or monthly quota windows always stop at **20%** remaining unless that long window itself resets before `wakeTime`.

---

## Idea Sources

Night Mode's miner gathers and scores candidate tasks across configurable sources (default `lookbackDays: 21`):

- **T3 / Nightshift threads (`t3Threads`):** Recent conversation threads with unfinished follow-ups or parked ideas.
- **Read-only OpenCode database (`opencodeDb`):** Opens `~/.local/share/opencode/opencode.db` strictly read-only to mine prior OpenCode sessions without touching or locking OpenCode state.
- **Repository TODOs (`repoTodos`):** Scans allowlisted repos and `extraScanRepoRoots` for actionable `TODO` / `FIXME` items.
- **GitHub issues (`issues`):** Reads open issues via `gh` for allowlisted repositories.
- **Optional Markdown notes (`markdownNotes`):** Disabled by default; enable and add directories to `markdownDirs` to mine local notes or scratchpads.

You can pin explicit high-priority prompts or dismiss mined candidates before starting a run.

---

## Safety Boundaries

Night Mode is constrained by layered guardrails so unattended runs stay reversible:

- **Opt-in repo allowlist (`allowedProjectIds`):** Empty by default. Nightshift will not modify existing repositories unless you explicitly allowlist them.
- **Isolated Git worktrees:** Existing-repo work runs inside dedicated Git worktrees on `nightshift/<slug>` branches, leaving your active working tree and default branch untouched.
- **Greenfield sandbox (`greenfieldRoot`):** Standalone prototypes and greenfield ideas are created under `~/sleepy/` rather than inside active project directories.
- **Hard command denies:** Destructive, privilege-escalating, or external-mutation commands (such as `git push`, force resets, recursive deletes outside worktrees, `sudo`, and secret exfiltration patterns) are blocked unconditionally during Night Mode runs.

---

## Building & Installing on Arch Linux

The Arch package (`nightshift-git`) lives in [`packaging/arch/`](./packaging/arch/) and installs cleanly alongside `t3code-bin`.

### Prerequisites

Install build dependencies (or let `makepkg -s` resolve them):

```bash
sudo pacman -S --needed base-devel git nodejs pnpm rust cargo pkgconf libsecret imagemagick
```

### Build and Install

From the remote `nightshift/main` branch:

```bash
cd packaging/arch
makepkg -si
```

To build directly from your current local Git checkout without pushing first:

```bash
cd packaging/arch
NIGHTSHIFT_LOCAL_REPO=1 makepkg -si
```

### Running After Install

- Desktop app (Wayland/Hyprland Ozone flags applied automatically): `nightshift-desktop` (or launch **Nightshift** from your app launcher)
- Server / CLI: `nightshift` (serves on port `3783` with data in `~/.nightshift`)
- Optional custom Chromium/Electron flags: `~/.config/nightshift-flags.conf`
