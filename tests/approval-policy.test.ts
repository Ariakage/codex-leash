import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  decideCommandApproval,
  decideFileChangeApproval,
  highRiskReason,
  isWithinWorkspace,
} from "../src/approval-policy.js";
import type {
  CommandExecutionRequestApprovalParams,
  FileChangeRequestApprovalParams,
} from "../src/generated/v2/index.js";

const WORKSPACE = "/tmp/codex-leash-policy-workspace";

function commandParams(
  overrides: Partial<CommandExecutionRequestApprovalParams>,
): CommandExecutionRequestApprovalParams {
  return {
    kind: "command",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    startedAtMs: 0,
    environmentId: null,
    approvalId: null,
    command: "",
    cwd: null,
    commandActions: null,
    networkApprovalContext: null,
    reason: null,
    proposedExecpolicyAmendment: null,
    proposedNetworkPolicyAmendments: null,
    ...overrides,
  };
}

function fileChangeParams(
  overrides: Partial<FileChangeRequestApprovalParams>,
): FileChangeRequestApprovalParams {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    startedAtMs: 0,
    reason: null,
    grantRoot: null,
    ...overrides,
  };
}

describe("workspace containment", () => {
  test("absolute paths inside the workspace count", () => {
    expect(isWithinWorkspace("/tmp/codex-leash-policy-workspace", WORKSPACE)).toBe(true);
    expect(isWithinWorkspace(`${WORKSPACE}/src/a.ts`, WORKSPACE)).toBe(true);
  });

  test("relative paths resolve against the workspace", () => {
    expect(isWithinWorkspace("src/a.ts", WORKSPACE)).toBe(true);
    expect(isWithinWorkspace("../escape.ts", WORKSPACE)).toBe(false);
  });

  test("sibling and parent directories are outside", () => {
    expect(isWithinWorkspace("/tmp/other-project", WORKSPACE)).toBe(false);
    expect(isWithinWorkspace("/etc/passwd", WORKSPACE)).toBe(false);
  });

  test("symlinked roots do not spuriously exclude a path", async () => {
    // A real directory under /tmp (a symlink to /private/tmp on macOS):
    // a path expressed through the alias must still count as inside.
    const dir = await mkdtemp(join("/tmp", "codex-leash-policy-"));
    try {
      const aliased = realpathSync(dir);
      expect(isWithinWorkspace(join(aliased, "src", "a.ts"), dir)).toBe(true);
      expect(isWithinWorkspace(join(dir, "src", "a.ts"), dir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("high-risk command detection", () => {
  test("workspace build and test commands are safe", () => {
    expect(highRiskReason("bun test", WORKSPACE)).toBeNull();
    expect(highRiskReason("cargo test", WORKSPACE)).toBeNull();
    expect(highRiskReason("zig build", WORKSPACE)).toBeNull();
    expect(highRiskReason("pytest -q tests/", WORKSPACE)).toBeNull();
    expect(highRiskReason("git add -A", WORKSPACE)).toBeNull();
    expect(highRiskReason("git push origin main", WORKSPACE)).toBeNull();
    expect(highRiskReason("rm -rf build/", WORKSPACE)).toBeNull();
    expect(highRiskReason("ls /etc", WORKSPACE)).toBeNull();
    expect(highRiskReason("cat /etc/hosts", WORKSPACE)).toBeNull();
  });

  test("privilege escalation declines", () => {
    expect(highRiskReason("sudo rm build/tmp", WORKSPACE)).toBe("runs with sudo");
  });

  test("forced pushes decline", () => {
    expect(highRiskReason("git push --force origin main", WORKSPACE)).toBe(
      "force-pushes to a remote",
    );
    expect(highRiskReason("git push -f origin main", WORKSPACE)).toBe(
      "force-pushes to a remote",
    );
    expect(highRiskReason("git push --force-with-lease origin main", WORKSPACE)).toBe(
      "force-pushes to a remote",
    );
  });

  test("recursive force deletes decline outside the workspace and at roots", () => {
    expect(highRiskReason("rm -rf /", WORKSPACE)).toBe("recursive force delete of /");
    expect(highRiskReason("rm -rf ~", WORKSPACE)).toBe("recursive force delete of ~");
    expect(highRiskReason("rm -fr /tmp/other-project", WORKSPACE)).toBe(
      "recursive force delete outside the workspace (/tmp/other-project)",
    );
    expect(highRiskReason("rm -rf /etc/foo", WORKSPACE)).toBe(
      "recursive force delete outside the workspace (/etc/foo)",
    );
    expect(highRiskReason("rm -rf ./build", WORKSPACE)).toBeNull();
    expect(highRiskReason("rm -f file.txt", WORKSPACE)).toBeNull();
    expect(highRiskReason("rm -rf build/", WORKSPACE)).toBeNull();
    expect(highRiskReason("cp notes.txt /dev/null", WORKSPACE)).toBeNull();
    expect(highRiskReason("tee /dev/null < log", WORKSPACE)).toBeNull();
    expect(highRiskReason("git commit -m 'push the fix'", WORKSPACE)).toBeNull();
    expect(highRiskReason("git -C . push origin main", WORKSPACE)).toBeNull();
    expect(highRiskReason("echo done > result.txt", WORKSPACE)).toBeNull();
    expect(highRiskReason("bun test && bun run build", WORKSPACE)).toBeNull();
  });

  test("every probed bypass from the adversarial review is closed", () => {
    // Prefix-benign compound commands
    expect(highRiskReason("bun test && rm -rf /", WORKSPACE)).toContain("recursive force delete");
    expect(highRiskReason("true && sudo rm -rf /etc", WORKSPACE)).toBe("runs with sudo");
    expect(highRiskReason("git status; git push -f origin main", WORKSPACE)).toContain("force-pushes");
    // Quoted and variable paths
    expect(highRiskReason('rm -rf "/etc"', WORKSPACE)).toContain("outside the workspace");
    expect(highRiskReason("rm -rf '/etc'", WORKSPACE)).toContain("outside the workspace");
    expect(highRiskReason("rm -rf ${HOME}/notes", WORKSPACE)).toContain("variable");
    expect(highRiskReason("rm -rf ~/notes", WORKSPACE)).toContain("home-relative");
    expect(highRiskReason("rm -rf ~/", WORKSPACE)).toContain("home-relative");
    expect(highRiskReason("rm -rf ../sibling-project", WORKSPACE)).toContain("escaping the workspace");
    // Privilege wrappers beyond tokens[0]
    expect(highRiskReason("env sudo rm -rf /", WORKSPACE)).toBe("runs with sudo");
    expect(highRiskReason("nice sudo rm -rf /etc", WORKSPACE)).toBe("runs with sudo");
    expect(highRiskReason("/usr/bin/sudo rm -rf /etc", WORKSPACE)).toBe("runs with sudo");
    expect(highRiskReason("su root -c 'rm -rf /etc'", WORKSPACE)).toBe("switches user via su");
    // Interpreter indirection
    expect(highRiskReason("bash -c 'rm -rf /etc'", WORKSPACE)).toContain("uninspectable code");
    expect(highRiskReason("sh -c 'rm -rf /'", WORKSPACE)).toContain("uninspectable code");
    expect(highRiskReason("zsh -c 'git push -f'", WORKSPACE)).toContain("uninspectable code");
    expect(highRiskReason("python -c 'import shutil; shutil.rmtree(\"/etc\")'", WORKSPACE)).toContain("uninspectable code");
    expect(highRiskReason("osascript -e 'do shell script \"rm -rf /etc\"'", WORKSPACE)).toContain("uninspectable code");
    // Mass-delete primitives
    expect(highRiskReason("find / -delete", WORKSPACE)).toContain("mass removal");
    expect(highRiskReason("find /etc -name '*.conf' -delete", WORKSPACE)).toContain("mass removal");
    expect(highRiskReason("ls /etc | xargs rm -rf", WORKSPACE)).toContain("xargs");
    // git push behind options and +refspec
    expect(highRiskReason("git -C /elsewhere push -f", WORKSPACE)).toContain("force-pushes");
    expect(highRiskReason("git --git-dir=/elsewhere push --force", WORKSPACE)).toContain("force-pushes");
    expect(highRiskReason("git push origin +main", WORKSPACE)).toContain("+refspec");
    // cd and redirection escapes
    expect(highRiskReason("cd /etc && touch pwned", WORKSPACE)).toContain("changes directory outside");
    expect(highRiskReason("echo pwned > /etc/passwd", WORKSPACE)).toContain("redirects into the system directory");
    expect(highRiskReason("cat img.raw | dd of=/dev/sda", WORKSPACE)).toContain("raw device");
    expect(highRiskReason("cp payload /dev/sda", WORKSPACE)).toContain("raw device");
  });

  test("uninspectable approvals decline instead of accepting", () => {
    const noCommand = decideCommandApproval(commandParams({ command: null }), WORKSPACE);
    expect(noCommand.decision).toBe("decline");
    expect(noCommand.report?.reason).toContain("without an inspectable command");

    const stdinKind = decideCommandApproval(
      commandParams({ kind: "writeStdin", command: null }),
      WORKSPACE,
    );
    expect(stdinKind.decision).toBe("decline");

    const humanKind = decideCommandApproval(
      commandParams({ kind: "humanCommand", command: "rm -rf /" }),
      WORKSPACE,
    );
    expect(humanKind.decision).toBe("decline");
    expect(humanKind.report?.reason).toContain("without an inspectable command");
  });

  test("raw device writes decline", () => {
    expect(highRiskReason("mkfs.ext4 /dev/sda1", WORKSPACE)).toBe(
      "writes to raw devices or filesystems",
    );
    expect(highRiskReason("dd if=/dev/zero of=/dev/sda", WORKSPACE)).toContain(
      "raw device",
    );
  });

  test("modifying system directories declines; reading them does not", () => {
    expect(highRiskReason("chmod 777 /etc/hosts", WORKSPACE)).toBe(
      "modifies the system directory /etc",
    );
    expect(highRiskReason("cp payload /usr/local/bin/tool", WORKSPACE)).toBe(
      "modifies the system directory /usr",
    );
    expect(highRiskReason("rm /Library/whatever", WORKSPACE)).toBe(
      "modifies the system directory /Library",
    );
    expect(highRiskReason("cat /etc/hosts", WORKSPACE)).toBeNull();
  });
});

describe("command approval decisions", () => {
  test("an in-workspace build command is accepted without a report", () => {
    const decision = decideCommandApproval(
      commandParams({ command: "bun test", cwd: WORKSPACE }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("accept");
    expect(decision.report).toBeUndefined();
  });

  test("a high-risk command is declined with a report", () => {
    const decision = decideCommandApproval(
      commandParams({ command: "git push -f origin main", cwd: WORKSPACE }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("decline");
    expect(decision.report?.reason).toContain("force-pushes");
  });

  test("a command running outside the workspace is declined", () => {
    const decision = decideCommandApproval(
      commandParams({ command: "cargo build", cwd: "/tmp/somewhere-else" }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("decline");
    expect(decision.report?.reason).toContain("outside the workspace");
  });

  test("a command with no cwd falls back to command-only screening", () => {
    const decision = decideCommandApproval(
      commandParams({ command: "pytest", cwd: null }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("accept");
  });
});

describe("file change approval decisions", () => {
  test("a grantRoot inside the workspace is accepted", () => {
    const decision = decideFileChangeApproval(
      fileChangeParams({ grantRoot: `${WORKSPACE}/src` }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("accept");
    expect(decision.report).toBeUndefined();
  });

  test("a grantRoot outside the workspace is declined with a report", () => {
    const decision = decideFileChangeApproval(
      fileChangeParams({ grantRoot: "/etc" }),
      WORKSPACE,
    );
    expect(decision.decision).toBe("decline");
    expect(decision.report?.reason).toContain("outside the workspace");
    expect(decision.report?.reason).toContain("/etc");
  });

  test("a missing grantRoot stays accepted (write within the thread cwd)", () => {
    const decision = decideFileChangeApproval(fileChangeParams({ grantRoot: null }), WORKSPACE);
    expect(decision.decision).toBe("accept");
  });
});
