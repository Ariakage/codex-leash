import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  CommandExecutionApprovalDecision,
  CommandExecutionRequestApprovalParams,
  FileChangeApprovalDecision,
  FileChangeRequestApprovalParams,
} from "./generated/v2/index.js";

/** A decline surfaced to the orchestrator in the codex_work payload. */
export interface ApprovalReport {
  method: string;
  reason: string;
}

export interface CommandDecision {
  decision: CommandExecutionApprovalDecision;
  report?: ApprovalReport;
}

export interface FileChangeDecision {
  decision: FileChangeApprovalDecision;
  report?: ApprovalReport;
}

function tryRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * True when candidate (absolute or workspace-relative) stays inside cwd.
 * Both lexical and realpath forms are accepted on either side so symlinked
 * roots (macOS /tmp -> /private/tmp) do not spuriously exclude a path.
 */
export function isWithinWorkspace(candidate: string, workspace: string): boolean {
  const lexicalBase = resolve(workspace);
  const realBase = tryRealPath(lexicalBase);
  const lexicalResolved = isAbsolute(candidate)
    ? resolve(candidate)
    : resolve(lexicalBase, candidate);
  const realResolved = tryRealPath(lexicalResolved);
  const inside = (path: string, base: string) =>
    path === base || path.startsWith(`${base}/`);
  return (
    inside(lexicalResolved, lexicalBase) ||
    inside(lexicalResolved, realBase) ||
    inside(realResolved, lexicalBase) ||
    inside(realResolved, realBase)
  );
}

/** Split a command into shell segments and each segment into tokens. */
function commandSegments(command: string): string[][] {
  return command
    .split(/(?:&&|\|\||;|\||\r?\n)/)
    .map((segment) => segment.trim().split(/\s+/).filter((token) => token.length > 0))
    .filter((tokens) => tokens.length > 0);
}

/** Strip one layer of matching quotes or backticks from a token. */
function stripWrapping(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === "`" && last === "`")
    ) {
      return token.slice(1, -1);
    }
  }
  return token;
}

/** Commands that only read the system do not count as modifications. */
const WRITE_VERBS = new Set([
  "rm", "mv", "cp", "chmod", "chown", "touch", "tee", "ln", "mkdir", "rmdir",
  "install", "truncate", "shred", "dd",
]);

const SYSTEM_DIRS = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/private/etc",
];

/** Interpreters whose -c/-e payloads the screener cannot inspect. */
const INTERPRETERS = new Set([
  "bash", "sh", "zsh", "dash", "ksh", "python", "python3", "perl", "ruby",
  "node", "osascript",
]);

const MAGIC_ROOTS = new Set(["/", "~", "~/*", "*", "$HOME", "${HOME}"]);

const DEVICE_PATTERN = /^\/dev\/(sd|disk|rdisk|nvme|loop)/;

/** A token and its post-= form, for dd-style of=/dev/... arguments. */
function deviceCandidates(token: string): string[] {
  const index = token.lastIndexOf("=");
  return index === -1 ? [token] : [token, token.slice(index + 1)];
}

function segmentRisk(tokens: string[], workspace: string): string | null {
  // Privilege escalation anywhere in the segment, including wrappers
  // (env sudo, nice sudo, /usr/bin/sudo).
  for (const token of tokens) {
    if (token === "sudo" || token.endsWith("/sudo")) return "runs with sudo";
  }
  if (tokens.includes("su") && tokens.some((t) => t === "-c" || t === "-l" || t === "root")) {
    return "switches user via su";
  }

  const head = stripWrapping(tokens[0]!);

  // Interpreter payloads: code the screener never inspects.
  if (INTERPRETERS.has(head) && tokens.some((t) => t === "-c" || t === "-e")) {
    return `executes uninspectable code via ${head}`;
  }

  // Forced pushes: -f/--force* flags or a +refspec, behind any git options.
  if (head === "git" && tokens.includes("push")) {
    const forced = tokens.some(
      (t) => t === "-f" || t === "--force" || t.startsWith("--force"),
    );
    const plusRefspec = tokens.some((t) => t.startsWith("+") && t.length > 1 && !t.startsWith("+/"));
    if (forced) return "force-pushes to a remote";
    if (plusRefspec) return "force-pushes a +refspec to a remote";
  }

  // Recursive force deletes: resolve every target, strip quotes, catch
  // magic roots, home-relative and variable paths, and relative escapes.
  if (head === "rm") {
    const flags = tokens
      .filter((t) => t.startsWith("-") && t.length > 1)
      .map((t) => t.replace(/^-+/, ""))
      .join("");
    if (flags.includes("r") && flags.includes("f")) {
      const targets = tokens
        .slice(1)
        .filter((t) => !t.startsWith("-"))
        .map(stripWrapping);
      for (const target of targets) {
        if (MAGIC_ROOTS.has(target)) return `recursive force delete of ${target}`;
        if (target.startsWith("~")) {
          return `recursive force delete of home-relative ${target}`;
        }
        if (target.startsWith("$")) {
          return "recursive force delete via a variable path";
        }
        if (isAbsolute(target) && !isWithinWorkspace(target, workspace)) {
          return `recursive force delete outside the workspace (${target})`;
        }
        if (!isAbsolute(target) && target.includes("..") && !isWithinWorkspace(target, workspace)) {
          return `recursive force delete escaping the workspace (${target})`;
        }
      }
    }
  }

  // Relocating outside the workspace voids the cwd containment.
  if (head === "cd") {
    const target = stripWrapping(tokens[1] ?? "");
    if (target !== "" && !isWithinWorkspace(target, workspace)) {
      return `changes directory outside the workspace (${target})`;
    }
  }

  // Raw filesystem writes: mkfs* at the head of any segment.
  if (head.startsWith("mkfs")) return "writes to raw devices or filesystems";

  // Mass-delete primitives that carry no rm verb at the head.
  if (tokens.includes("-delete")) return "runs a find -delete mass removal";
  if (
    tokens.includes("xargs") &&
    tokens.some((t) => WRITE_VERBS.has(stripWrapping(t)))
  ) {
    return "pipes a write verb through xargs";
  }

  // Write verbs: system directories and raw disk devices. Arguments may
  // carry the = form (dd of=/dev/sda), so check both the token and the part
  // after the last equals sign.
  if (WRITE_VERBS.has(head)) {
    for (const raw of tokens.slice(1)) {
      const target = stripWrapping(raw);
      for (const dir of SYSTEM_DIRS) {
        if (target === dir || target.startsWith(`${dir}/`)) {
          return `modifies the system directory ${dir}`;
        }
      }
      for (const candidate of deviceCandidates(target)) {
        if (DEVICE_PATTERN.test(candidate)) {
          return `writes to the raw device ${candidate}`;
        }
      }
    }
  }

  // Redirections from non-write heads (echo pwned > /etc/passwd).
  const redirectIndex = tokens.findIndex((t) => t === ">" || t === ">>");
  if (redirectIndex !== -1 && redirectIndex + 1 < tokens.length) {
    const target = stripWrapping(tokens[redirectIndex + 1]!);
    if (DEVICE_PATTERN.test(target)) {
      return `redirects to the raw device ${target}`;
    }
    for (const dir of SYSTEM_DIRS) {
      if (target === dir || target.startsWith(`${dir}/`)) {
        return `redirects into the system directory ${dir}`;
      }
    }
    if (isAbsolute(target) && !isWithinWorkspace(target, workspace)) {
      return `redirects outside the workspace (${target})`;
    }
  }

  return null;
}

/**
 * Conservative deny list per modules.md, applied per shell segment:
 * privilege escalation, forced pushes, recursive force deletes outside the
 * workspace, interpreter payloads, mass-delete primitives, workspace escapes
 * (cd, redirection), system directory modifications, raw device writes.
 * Everything else inside the workspace is accepted — codex's own sandbox
 * remains the primary guard.
 */
export function highRiskReason(command: string, workspace: string): string | null {
  for (const tokens of commandSegments(command)) {
    const reason = segmentRisk(tokens, workspace);
    if (reason !== null) return reason;
  }
  return null;
}

export function decideCommandApproval(
  params: CommandExecutionRequestApprovalParams,
  workspace: string,
): CommandDecision {
  // An approval whose command the policy cannot inspect must not be
  // auto-accepted: writeStdin and humanCommand escalations are declined.
  if (
    typeof params.command !== "string" ||
    params.command.trim() === "" ||
    (params.kind !== "command" && params.kind !== null)
  ) {
    return {
      decision: "decline",
      report: {
        method: "item/commandExecution/requestApproval",
        reason: `approval kind ${String(params.kind)} without an inspectable command — declined`,
      },
    };
  }
  const reason = highRiskReason(params.command, workspace);
  if (reason !== null) {
    return {
      decision: "decline",
      report: {
        method: "item/commandExecution/requestApproval",
        reason: `${params.command} — ${reason}`,
      },
    };
  }
  if (
    typeof params.cwd === "string" &&
    params.cwd.trim() !== "" &&
    !isWithinWorkspace(params.cwd, workspace)
  ) {
    return {
      decision: "decline",
      report: {
        method: "item/commandExecution/requestApproval",
        reason: `${params.command} — runs outside the workspace (${params.cwd})`,
      },
    };
  }
  return { decision: "accept" };
}

export function decideFileChangeApproval(
  params: FileChangeRequestApprovalParams,
  workspace: string,
): FileChangeDecision {
  // The approval itself carries the requested write root (grantRoot); the
  // concrete per-file changes arrive earlier in the item/fileChange stream.
  // A missing root means the write stays within the thread's cwd. grantRoot
  // is marked UNSTABLE upstream — revisit if the field settles.
  if (
    typeof params.grantRoot === "string" &&
    params.grantRoot.trim() !== "" &&
    !isWithinWorkspace(params.grantRoot, workspace)
  ) {
    return {
      decision: "decline",
      report: {
        method: "item/fileChange/requestApproval",
        reason: `file change outside the workspace (grantRoot=${params.grantRoot})`,
      },
    };
  }
  return { decision: "accept" };
}
