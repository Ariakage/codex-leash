export const INSTRUCTIONS_MAX_CHARS = 600;

export const INSTRUCTIONS = [
  "Division of labor: codex_work may own feature-level development and may also plan, collaborating with the caller as needed; dispatch with a concrete goal, scope hints, and acceptance commands, never an unbounded whole-repo hunt.",
  "Cache rule: reuse the exact same feature_tag for all work within one module; call codex_reset only when switching to a brand-new module or when context has grown too long.",
  "Write task prompts in English. Require Codex to reply with only the change summary, changed files, and test results — no long explanations.",
].join("\n");

export const CODEX_WORK_DESCRIPTION =
  "Dispatch a feature-level development, fix, or test task to Codex; it may plan and explore within the dispatched bounds and collaborate with the caller. Reuse the same feature_tag within a module to hit the prompt cache.";

export const CODEX_RESET_DESCRIPTION =
  "Reset the thread mapping for a (cwd, feature_tag): call when a module's work is fully done or its context has grown too long, so the next codex_work starts a fresh thread.";

export const CODEX_WORK_FIELDS = {
  cwd: "Absolute path of the target project.",
  feature_tag: "Module/feature tag (e.g. `auth-fix`). Pass the exact same value for consecutive work to reuse the Codex thread and prompt cache.",
  prompt: "Task instructions in English, covering: 1) the concrete goal (a feature or a single change), 2) known relevant files or module scope, 3) boundaries not to touch, 4) acceptance test commands.",
  effort: "Reasoning effort: low for boilerplate, unit tests, or small fixes; medium for regular development; high for complex algorithms or cross-file refactors; higher tiers pass through as supported.",
  allowed_files: "List of file paths Codex may modify, bounding the change scope to prevent drift.",
} as const;

export const CODEX_RESET_FIELDS = {
  cwd: CODEX_WORK_FIELDS.cwd,
  feature_tag: CODEX_WORK_FIELDS.feature_tag,
} as const;
