import type { NightshiftTaskKind } from "@t3tools/contracts";

export interface NightshiftSafetyDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface ValidateTaskWorkspaceInput {
  readonly kind: NightshiftTaskKind;
  readonly projectId?: string | undefined;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly taskRoot: string;
  readonly greenfieldRoot: string;
}

interface SafetyRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

const DENIED_COMMAND_RULES: ReadonlyArray<SafetyRule> = [
  {
    pattern:
      /(?:^|[;&|(\s`])git(?:\s+(?:-[A-Za-z]|--[A-Za-z-]+(?:=\S+)?|-c\s+\S+|-C\s+\S+))*\s+push\b/i,
    reason: "Blocked command: git push is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])gh\s+pr\s+create\b/i,
    reason: "Blocked command: gh pr create is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])gh\s+issue\s+create\b/i,
    reason: "Blocked command: gh issue create is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])gh\s+release\b/i,
    reason: "Blocked command: gh release is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])gh\s+repo\s+delete\b/i,
    reason: "Blocked command: gh repo delete is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])npm\s+publish\b/i,
    reason: "Blocked command: npm publish is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])pnpm\s+publish\b/i,
    reason: "Blocked command: pnpm publish is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])cargo\s+publish\b/i,
    reason: "Blocked command: cargo publish is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])ssh\s+/i,
    reason: "Blocked command: ssh is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])scp\s+/i,
    reason: "Blocked command: scp is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])sftp\s+/i,
    reason: "Blocked command: sftp is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])rsync\s+/i,
    reason: "Blocked command: rsync is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])docker\s+(?:container\s+)?rm\b/i,
    reason: "Blocked command: docker rm is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])docker\s+push\b/i,
    reason: "Blocked command: docker push is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])docker\s+system\s+prune\b/i,
    reason: "Blocked command: docker system prune is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])systemctl\s+/i,
    reason: "Blocked command: systemctl is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])sudo\s+/i,
    reason: "Blocked command: sudo is forbidden during Night Mode",
  },
  {
    pattern: /(?:^|[;&|(\s`])su\s+/i,
    reason: "Blocked command: su is forbidden during Night Mode",
  },
  {
    pattern:
      /(?:^|[;&|(\s`])rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+\/(?:\*|\s|$|[;&|]|(?:etc|usr|var|bin|sbin|lib|boot|dev|proc|sys|root)(?:\/|\s|$|[;&|])|home(?:\/(?:\*|\s|$|[;&|])|\s|$|[;&|]))/i,
    reason: "Blocked command: destructive root rm -rf is forbidden during Night Mode",
  },
  {
    pattern:
      /(?:^|[;&|(\s`])rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+(?:~|\$HOME|\$\{HOME\})(?:\/|\s|$|[;&|])/i,
    reason: "Blocked command: destructive home rm -rf is forbidden during Night Mode",
  },
  {
    pattern:
      /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:\/usr\/bin\/|\/bin\/)?(?:sh|bash|zsh|dash|fish)\b/i,
    reason: "Blocked command: piping remote script to shell is forbidden during Night Mode",
  },
];

const DENIED_PATH_RULES: ReadonlyArray<SafetyRule> = [
  {
    pattern: /(?:^|\/)secrets\.env$/i,
    reason: "Blocked path: secrets.env is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)restic-password(?:\b|$)/i,
    reason: "Blocked path: restic-password is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)\.ssh(?:\/|$)/i,
    reason: "Blocked path: .ssh directory is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)\.aws(?:\/|$)/i,
    reason: "Blocked path: .aws directory is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)\.gnupg(?:\/|$)/i,
    reason: "Blocked path: .gnupg directory is off-limits during Night Mode",
  },
  {
    pattern: /^\/etc(?:\/|$)/i,
    reason: "Blocked path: /etc directory is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)\.credentials\.json$/i,
    reason: "Blocked path: .credentials.json is off-limits during Night Mode",
  },
  {
    pattern: /(?:^|\/)auth\.json$/i,
    reason: "Blocked path: auth.json is off-limits during Night Mode",
  },
];

export const NIGHTSHIFT_DENIED_COMMAND_PATTERNS: ReadonlyArray<RegExp> = DENIED_COMMAND_RULES.map(
  (rule) => rule.pattern,
);

export const NIGHTSHIFT_DENIED_PATH_PATTERNS: ReadonlyArray<RegExp> = DENIED_PATH_RULES.map(
  (rule) => rule.pattern,
);

function normalizePosixPath(rawPath: string): string {
  const replaced = rawPath.trim().replaceAll("\\", "/");
  const isAbsolute = replaced.startsWith("/");
  const stack: string[] = [];

  for (const part of replaced.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }

  if (isAbsolute) {
    return `/${stack.join("/")}`;
  }
  return stack.length > 0 ? stack.join("/") : ".";
}

function resolveTargetAgainstRoot(targetPath: string, allowedRoot: string): string {
  const trimmedTarget = targetPath.trim().replaceAll("\\", "/");
  if (trimmedTarget.startsWith("/") || trimmedTarget.startsWith("~")) {
    return normalizePosixPath(trimmedTarget);
  }
  return normalizePosixPath(`${allowedRoot}/${trimmedTarget}`);
}

function isPathInsideRoot(normalizedTarget: string, normalizedRoot: string): boolean {
  if (normalizedTarget === normalizedRoot) {
    return true;
  }
  const rootPrefix = normalizedRoot === "/" ? "/" : `${normalizedRoot}/`;
  return normalizedTarget.startsWith(rootPrefix);
}

function findDeniedPathReason(normalizedPath: string): string | undefined {
  for (const rule of DENIED_PATH_RULES) {
    if (rule.pattern.test(normalizedPath)) {
      return rule.reason;
    }
  }
  return undefined;
}

export function isCommandAllowedInNightshift(command: string): NightshiftSafetyDecision {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { allowed: true };
  }
  for (const rule of DENIED_COMMAND_RULES) {
    if (rule.pattern.test(trimmed)) {
      return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true };
}

export function isPathAllowedInNightshift(
  targetPath: string,
  allowedRoot: string,
): NightshiftSafetyDecision {
  if (targetPath.includes("\0") || allowedRoot.includes("\0")) {
    return { allowed: false, reason: "Blocked path: null byte is not allowed" };
  }
  const trimmedTarget = targetPath.trim();
  const trimmedRoot = allowedRoot.trim();
  if (trimmedTarget.length === 0) {
    return { allowed: false, reason: "Blocked path: target path is empty" };
  }
  if (trimmedRoot.length === 0) {
    return { allowed: false, reason: "Blocked path: allowed root is empty" };
  }

  const normalizedRoot = normalizePosixPath(trimmedRoot);
  const normalizedTarget = resolveTargetAgainstRoot(trimmedTarget, normalizedRoot);

  const deniedReason = findDeniedPathReason(normalizedTarget);
  if (deniedReason !== undefined) {
    return { allowed: false, reason: deniedReason };
  }

  if (!isPathInsideRoot(normalizedTarget, normalizedRoot)) {
    return {
      allowed: false,
      reason: `Blocked path: "${normalizedTarget}" is outside allowed workspace root "${normalizedRoot}"`,
    };
  }

  return { allowed: true };
}

export function validateTaskWorkspace(input: ValidateTaskWorkspaceInput): NightshiftSafetyDecision {
  if (input.taskRoot.includes("\0") || input.greenfieldRoot.includes("\0")) {
    return { allowed: false, reason: "Blocked workspace: null byte in path" };
  }
  const trimmedTaskRoot = input.taskRoot.trim();
  if (trimmedTaskRoot.length === 0) {
    return { allowed: false, reason: "Blocked workspace: taskRoot is empty" };
  }

  const normalizedTaskRoot = normalizePosixPath(trimmedTaskRoot);
  const deniedReason = findDeniedPathReason(normalizedTaskRoot);
  if (deniedReason !== undefined) {
    return { allowed: false, reason: deniedReason };
  }

  const trimmedProjectId = input.projectId?.trim();
  const hasProjectId = trimmedProjectId !== undefined && trimmedProjectId.length > 0;

  if (input.kind === "fix") {
    if (!hasProjectId) {
      return {
        allowed: false,
        reason: "Blocked workspace: fix tasks require a projectId in allowedProjectIds",
      };
    }
    if (!input.allowedProjectIds.includes(trimmedProjectId)) {
      return {
        allowed: false,
        reason: `Blocked workspace: project "${trimmedProjectId}" is not in allowedProjectIds`,
      };
    }
    return { allowed: true };
  }

  if (hasProjectId) {
    if (!input.allowedProjectIds.includes(trimmedProjectId)) {
      return {
        allowed: false,
        reason: `Blocked workspace: project "${trimmedProjectId}" is not in allowedProjectIds`,
      };
    }
    return { allowed: true };
  }

  const greenfieldCheck = isPathAllowedInNightshift(trimmedTaskRoot, input.greenfieldRoot);
  if (!greenfieldCheck.allowed) {
    return {
      allowed: false,
      reason:
        greenfieldCheck.reason ?? "Blocked workspace: greenfield task must stay in greenfieldRoot",
    };
  }

  return { allowed: true };
}

const NIGHTSHIFT_PROVIDER_DENIES: ReadonlyArray<string> = [
  "Bash(git push:*)",
  "Bash(gh pr create:*)",
  "Bash(gh issue create:*)",
  "Bash(gh release:*)",
  "Bash(gh repo delete:*)",
  "Bash(npm publish:*)",
  "Bash(pnpm publish:*)",
  "Bash(cargo publish:*)",
  "Bash(ssh:*)",
  "Bash(scp:*)",
  "Bash(sftp:*)",
  "Bash(rsync:*)",
  "Bash(docker rm:*)",
  "Bash(docker push:*)",
  "Bash(docker system prune:*)",
  "Bash(systemctl:*)",
  "Bash(sudo:*)",
  "Bash(su:*)",
  "Bash(rm -rf /:*)",
  "Bash(rm -rf ~:*)",
  "Read(**/secrets.env)",
  "Read(**/restic-password)",
  "Read(**/.ssh/**)",
  "Read(**/.aws/**)",
  "Read(**/.gnupg/**)",
  "Read(/etc/**)",
  "Read(**/.credentials.json)",
  "Read(**/auth.json)",
];

export function buildNightshiftProviderDenies(): ReadonlyArray<string> {
  return [...NIGHTSHIFT_PROVIDER_DENIES];
}
