---
name: codex-worker
description: Orchestrate the codex-leash MCP server to dispatch feature-level work to Codex — reuse feature_tag for prompt-cache hits, write English task prompts with goal/scope/boundaries/acceptance, and reset threads only when switching modules or when context grows too long.
---

# codex-worker — using the codex-leash MCP

`codex-leash` exposes two tools to run Codex as a development worker:
`codex_work` (dispatch a task) and `codex_reset` (drop the cached thread for a
module). The MCP server injects the same rules at initialize time; this skill
adds the reasoning behind them.

## When to use codex_work

Dispatch work that has a **concrete goal**: develop a feature, fix a bug, add
or update tests, refactor across files. Codex may plan and explore within the
dispatched bounds and collaborate with you — you do not need to pre-locate
files or line numbers, though known context helps it start faster.

Do **not** dispatch unbounded exploration ("find where the bug is in this
project"). Locate the problem yourself first, then dispatch the fix.

## The four rules that matter

1. **Reuse the same `feature_tag` within a module.** All development, bug
   fixes, and test work for one module must pass the identical tag. The server
   maps `(cwd, feature_tag)` to a Codex thread and resumes it, which keeps the
   conversation — and the prompt cache prefix — warm. A fresh tag means a
   cold thread and a cold cache.
2. **Write the task `prompt` in English.** Cover: the concrete goal, known
   relevant files or module scope, boundaries not to touch, and acceptance
   test commands. Ask for the change summary, changed files, and test results
   only — no long explanations.
3. **Pick `effort` by difficulty.** `low` for boilerplate, unit tests, small
   fixes; `medium` for regular development (the default); `high` for complex
   algorithms or cross-file refactors. Higher tiers pass through as the model
   supports them.
4. **Call `codex_reset` only at module boundaries** — when a module's work is
   fully done, or when its context has grown too long. Resetting mid-module
   throws away the warm thread and the cache.

## Client configuration (required)

MCP client libraries default to a short request timeout — the official
TypeScript SDK uses **60 seconds**, which a real Codex turn easily exceeds.
Raise the request timeout for `codex_work` calls to **at least 300 seconds**
or long tasks will die mid-turn with a timeout error. In the v1 TypeScript SDK
the call is `client.callTool(params, resultSchema?, options?)` — the timeout
goes in `options`, the **third** argument.

## Reading the result

`codex_work` returns the thread id, whether the thread was reused, Codex's
change summary (Markdown), the changed-file list, and — on failure or an
approval rejection — a concise error reason. If the result reports an
approval was declined, the task touched something outside the dispatched
bounds: narrow the scope or adjust the prompt instead of retrying blindly.

## Quick reference

| Situation | Call |
| --- | --- |
| Develop / fix / test in a module | `codex_work` with the module's standing `feature_tag` |
| Switch to a brand-new module | `codex_work` with a new `feature_tag` (no reset needed) |
| Module finished, or context too long | `codex_reset`, then `codex_work` opens a fresh thread |
| Result says an approval was declined | Re-read the boundaries; re-dispatch with corrected scope |
