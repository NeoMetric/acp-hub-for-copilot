# Agent host tool names Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every tool group in Settings → Agent host opens to its tool names, with Claude's and Codex's names read from the agent.

**Architecture:** A native-adapter tool scan per agent (Claude `/context` init, Codex `debug prompt-input`) runs beside the existing app scan in `AgentHostTools`, which sorts the live names into the catalogue's groups. The page draws a chevron per row and keeps the open rows in its own state.

**Tech Stack:** TypeScript, Node child processes, vitest, the control page's HTML strings and `media/sidebar.css`.

**Spec:** `docs/superpowers/specs/2026-12-04-agent-host-tool-names-design.md`

## Global Constraints

- AHP path only (`src/adapters/native`, `src/engine/agentRuns`) plus the shared control page; the chat-completions path is untouched. `test/unit/pathBoundary.test.ts` stays green.
- No model call and no tokens: Claude runs `-p /context --output-format stream-json --verbose --no-session-persistence --setting-sources user,project,local` in the account's workspace folder; Codex runs `debug prompt-input` with the account's `CODEX_HOME`.
- The hub's own MCP server (`TOOL_SERVER_NAME`) never shows as an agent MCP group.
- A failed tool scan keeps the last good names and shows its reason like the app scan does.
- Switches stay on catalogue groups only; Other and MCP server groups are read-only.

## Review Focus

- A scan process that hangs or is aborted must leave no process behind (timeout and abort tests, as for the app scan).
- The Claude init line can arrive after other stream lines, split across chunks: the parser reads complete lines only.
- A catalogue group none of whose names is live keeps its hand-written names (hosted Codex tools, Claude plan tools).
- An open row stays open across redraws (scan finishing, switch flips) and a row that disappears leaves no stale state that breaks drawing.
- Names are escaped in the page (a tool name is agent-supplied text).

---

### Task 1: Scan runner and parsers

**Files:**
- Create: `src/adapters/native/toolScan.ts`, `test/fixtures/fake-tool-cli.cjs`
- Test: `test/unit/native/toolScan.test.ts`

**Interfaces:**
- Produces: `interface ScannedTools { names: string[]; servers: Array<{ name: string; tools: string[] }> }`; `runScan(options: RunScanOptions): Promise<string>` where `RunScanOptions = { command; args; env; cwd?; timeoutMs; signal?; done?(stdout: string): boolean; onSpawn?(pid: number): void; killTree?(pid, fallback): void }` — resolves with stdout on exit 0, or as soon as `done(stdout)` is true (then removes the process); rejects on spawn error, non-zero exit, timeout, abort. `claudeToolsOf(stdout: string): ScannedTools | undefined` (the first `system/init` line: built-in names = tools not starting `mcp__`; servers from `mcp__<server>__<tool>` grouped, labelled by the `mcp_servers` entry whose name normalises (non-alphanumerics → `_`) to `<server>`). `codexToolsOf(json: string): ScannedTools` (namespace `ns` with sub-tools → `ns.name`, except the nested `` ### `x` `` headings of `functions.exec`, which are added as `x`; `servers: []`).

- [ ] Step 1: tests — `runScan` resolves stdout of a fixture that prints and exits; resolves early on `done` and the process is gone; times out and leaves no process; abort rejects at once; non-zero exit rejects. `claudeToolsOf` on a two-line stream (a `system/hook` line, then init with `["Bash","Read","mcp__claude_ai_Claude_Docs__read"]` and `mcp_servers:[{name:"claude.ai Claude Docs"}]`) gives `{ names:["Bash","Read"], servers:[{ name:"claude.ai Claude Docs", tools:["read"] }] }`; undefined with no init line. `codexToolsOf` on a trimmed `additional_tools` item gives `["apply_patch","exec_command","functions.exec","functions.wait","clock.sleep","collaboration.spawn_agent"]` in that order.
- [ ] Step 2: run `npx vitest run test/unit/native/toolScan.test.ts` — FAIL (module missing).
- [ ] Step 3: implement; process handling mirrors `scanCodexApps` (kill tree on Windows via the exported `killProcessTree`).
- [ ] Step 4: run the test — PASS.

### Task 2: Agent hooks

**Files:**
- Modify: `src/adapters/native/hooks.ts`, `index.ts`, `claude.ts`, `codex.ts`, `codexApps.ts`
- Test: `test/unit/native/codexApps.test.ts`, `test/unit/native/toolScan.test.ts`

**Interfaces:**
- Produces: `NativeHooks.scanTools?(ctx: LaunchContext, accountEnv: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<ScannedTools>`; `scanToolsOf(typeId: string)` in `index.ts`; `ScannedApp.names: string[]` (sorted); `findClaudeBinary(entryPath: string): string` (resolves `@anthropic-ai/claude-agent-sdk` from the entry, then its `@anthropic-ai/claude-agent-sdk-<platform>-<arch>` package's `claude(.exe)`; throws a "Reinstall the Claude agent" error when missing).
- [ ] Step 1: tests — the app scan's fixture apps carry their tool names; `scanToolsOf` is defined for `claude` and `codex` only; `findClaudeBinary` finds the program in a temp folder laid out as the packages and throws when it is missing.
- [ ] Step 2: run — FAIL.
- [ ] Step 3: implement. Claude: env = `process.env` minus its key variables, plus `accountEnv`; cwd `ctx.workspaceFolder`; `done` = an init line has arrived. Codex: env as `scanApps`; cwd `ctx.workspaceFolder`.
- [ ] Step 4: run `npx vitest run test/unit/native` — PASS.

### Task 3: Names in the panel

**Files:**
- Modify: `src/engine/agentRuns/agentHostTools.ts`, `src/engine/control/ControlService.ts` (the duplicate view types), `src/composition/headless.ts`
- Test: `test/unit/agentRuns/agentHostTools.test.ts`

**Interfaces:**
- Consumes: Task 2's `scanToolsOf`, `ScannedTools`, `ScannedApp.names`.
- Produces: deps `scanToolsOf?(typeId)` and `accountEnvOf?(accountId: string, ctx: LaunchContext): Record<string, string>`; view: groups keep `{ id, label, names, state, on }`, Other is `{ id: 'other', label: 'Other', state: 'readOnly' }`, each MCP server `{ id: 'mcp:<name>', label: <name>, state: 'readOnly' }`, after the catalogue groups; app items gain `names: string[]`; panel gains `toolsFoundAt?: number`. `scans` is true when the agent has either scan.
- [ ] Step 1: tests — live names sort into groups (`collaboration.*` matches `collaboration.spawn_agent`); a group with no live match keeps its hand-written names; unmatched names form Other; servers form read-only groups; with no tool scan the groups are as today; a failed tool scan keeps the last names; Look again runs both scans; app items carry names.
- [ ] Step 2: run — FAIL. Step 3: implement (both scans in `scanOne`, each result stored apart). Step 4: run `npx vitest run test/unit/agentRuns` — PASS.

### Task 4: The arrow on the page

**Files:**
- Modify: `src/ui/render.ts` (`renderToolRow`, `renderToolPanel`, `renderAgentHostPanels(view, open?: ReadonlySet<string>)`), `src/ui/settingsView.ts` (passes `open`), `src/ui/page.ts` (`openToolRows` set, `toggleToolNames` action), `media/sidebar.css`
- Test: `test/unit/sidebarRender.test.ts`, `test/unit/settingsView.test.ts`

**Interfaces:**
- Consumes: Task 3's view.
- Produces: row key `${accountId}:${kind}:${id}` with kind `group|hub|app`; button `<button class="tool-expand" data-action="toggleToolNames" data-key="…" aria-expanded="…" aria-label="Show the tools of <label>">`; open rows render `<div class="tool-names"><code>name</code>…</div>` under the row.
- [ ] Step 1: tests — a closed row has the chevron with `aria-expanded="false"` and no names; an open key renders the names, escaped; a row without names has no chevron; the old one-line `.ids` names are gone.
- [ ] Step 2: run — FAIL. Step 3: implement. Step 4: run `npx vitest run test/unit/sidebarRender.test.ts test/unit/settingsView.test.ts test/unit/controlPage.test.ts` — PASS.

### Task 5: Verify and document

- [ ] Typecheck, lint, full `npx vitest run`.
- [ ] Live: run the real Claude and Codex scans against the installed agents with no tokens spent; render the panel in a browser with the repo's stylesheet and check the arrow at 300 px and wide.
- [ ] `CHANGELOG.md` Unreleased entry; `src/ui/docs.ts` Agent host paragraph mentions the names.
