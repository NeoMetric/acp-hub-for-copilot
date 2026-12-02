# AHP tools page and context usage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the AHP path, send the client a context-usage meter, and give the control page an Agent host tab where the user switches each account's agent tools and Codex account apps off.

**Architecture:** Usage: the AHP turn translator turns `usage_update` into `chat/usage`, and the root state's models carry window sizes (saved numbers, overridden by sizes learned from `usage_update`). Tools: a catalogue in `registry/agents.json` (data), a per-account tools service in `src/engine/agentRuns` that stores switches, scans Codex apps through `codex app-server`, and restarts the account's AHP process when idle; native adapters merge the switched-off fragments into their own mechanism. The control page reaches the service through an optional port on `ControlService`, so the frozen `src/hosts/http/server.ts` is untouched.

**Tech Stack:** TypeScript, Node, vitest, plain HTML strings + `media/sidebar.css` for the page.

**Spec:** `docs/superpowers/specs/2026-12-02-ahp-tools-and-usage-design.md` (mockup: `docs/superpowers/specs/2026-12-02-ahp-tools-mockup.html`, concept A, without the Defaults sub-tab).

## Global Constraints

- The chat-completions path (`POST /v1/chat/completions`) must not change in any way. Never edit `src/engine/chat/**`, `src/engine/acp/**`, `src/adapters/claude.ts`, `codex.ts`, `codexHome.ts`, `google.ts`, `src/core/adapter.ts`, `accounts.ts`, `presets.ts`, `src/hosts/http/server.ts`, or the chat-completions code in `src/hosts/http`. `src/hosts/http/wire.ts` takes additive changes only. `src/composition/headless.ts` takes AHP wiring only.
- `test/unit/chatPathFrozen.test.ts` passes unchanged after every task. `test/unit/pathBoundary.test.ts` keeps its allow-list unchanged; no import between the AHP path (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`) and the chat path. Copy small helpers rather than share them.
- Client-neutral: no VS Code or Copilot names, conventions or text in server code (`src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http`, `src/hosts/ahp`, `src/ui`, and the `src/core` they import). Page copy says "client", never a product name.
- The hub writes no new text for the model.
- Data over code: no per-agent branches in shared code. Agent differences live in `registry/agents.json` and `src/adapters/native`.
- Everything stays under `~/.acp-hub`. `/v1/runs` is dormant; don't build on it.
- Page design follows `DESIGN.md` (Single Signal): orange only for "this needs you" (new apps), green only for the Running dot, flat panels, Geist Mono only for tool names and ids, inline stroke SVG icons, 2px ink focus ring.
- Commits end with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`. Stage explicit paths only.

## Review Focus

1. **A Codex account that isn't signed in.** The scan returns no apps. Expected: the panel shows built-in rows and no app group, and no baseline is saved, so signing in later doesn't mark every app "New". (Task 5 test.)
2. **A switch flipped while a turn runs.** Expected: the turn finishes untouched; the account's process restarts once afterwards. Several flips during one turn give one restart. (Task 5 test.)
3. **The user's own `CODEX_CONFIG` with `features` or `apps` set.** Expected: the switched-off fragment deep-merges into it; the user's other keys survive, and `model_reasoning_summary` still defaults to `concise`. (Task 3 test.)
4. **A switched-off group whose tools the agent doesn't have (renamed in a CLI update).** Expected: nothing fails; Claude ignores unknown names, Codex ignores unknown feature flags. (Task 3 test: an unknown name passes through without error.)
5. **A `usage_update` that arrives for a model the root state doesn't list.** Expected: `chat/usage` is still sent; no `root/agentsChanged` loop, and no crash. (Task 1 test.)

---

### Task 1: Context usage on the AHP path

**Files:**
- Modify: `src/hosts/ahp/turns.ts` (`TurnContext`, `TranslatorHooks`, `update()`)
- Modify: `src/hosts/ahp/rootState.ts` (`rootAgentsOf`)
- Create: `src/hosts/ahp/contextWindows.ts`
- Modify: `src/hosts/ahp/host.ts` (hook the windows into the translator and `refreshRoot`), and where `TurnContext` is built (`src/hosts/ahp/turnFlow.ts` or `sessions.ts`) to add the model
- Modify: `src/engine/agentRuns/subagentTools.ts` (`SubagentModel`)
- Modify: `src/composition/headless.ts` (the `models:` reader passes the saved numbers)
- Test: `test/unit/ahp/turns.test.ts`, `test/unit/ahp/rootState.test.ts`, `test/unit/ahp/contextWindows.test.ts`

**Interfaces:**
- Produces: `SubagentModel` gains `readonly maxInputTokens?: number; readonly maxOutputTokens?: number`.
- Produces: `class ContextWindows { learn(model: string, size: number): boolean /* true when it changed */; of(model: string): number | undefined }` in `src/hosts/ahp/contextWindows.ts`.
- Produces: `rootAgentsOf(runs: RunService, windows?: ContextWindows)`. Each model gets `maxPromptTokens`/`maxOutputTokens` from the saved numbers when present, and `maxContextWindow` from `windows.of(id)` when known.
- Produces: `TurnContext.model?: string`; `TranslatorHooks.usage?(model: string, size: number): void`.

- [ ] **Step 1: Write the failing tests**
  - `turns.test.ts` › "sends the context use as chat/usage": an `update` event `{sessionUpdate:'usage_update', used: 29835, size: 475000}` on a turn whose context has `model: 'codex/gpt'` emits `{type:'chat/usage', turnId, usage:{inputTokens:29835, outputTokens:0, model:'codex/gpt'}}` and calls `hooks.usage('codex/gpt', 475000)`.
  - `turns.test.ts` › "ignores a usage update without numbers": `{sessionUpdate:'usage_update'}` emits nothing.
  - `contextWindows.test.ts`: `learn('m', 100)` → `true`, again `learn('m', 100)` → `false`, `learn('m', 200)` → `true`, `of('m')` → `200`, `of('x')` → `undefined`.
  - `rootState.test.ts` › "carries the saved window numbers": a model `{id:'claude/default', agent:'claude', name:'Default', maxInputTokens: 968000, maxOutputTokens: 32000}` yields `maxPromptTokens: 968000, maxOutputTokens: 32000`, and no `maxContextWindow`; with `windows.learn('claude/default', 200000)` it also has `maxContextWindow: 200000`. A model with no numbers has none of the three keys.
  - Review Focus 5 (`turns.test.ts`): a `usage_update` for a model the root state doesn't list still emits `chat/usage`; the host's hook calls `refreshRoot` at most once per changed size (assert through a host-level test or a hook spy, whichever the existing host tests support).
- [ ] **Step 2: Run and see them fail:** `npx vitest run test/unit/ahp/turns.test.ts test/unit/ahp/rootState.test.ts test/unit/ahp/contextWindows.test.ts`
- [ ] **Step 3: Implement.** Add the `usage_update` case to `update()`. Add the model to `TurnContext` where the turn is built (the chat's current model id). In `host.ts`, own one `ContextWindows`, pass `usage: (model, size) => { if (windows.learn(model, size)) this.refreshRoot(); }` to the translator hooks, and pass `windows` to `rootAgentsOf` in `refreshRoot` and the initial state. In `headless.ts`, the `models:` reader copies `entry.info.maxInputTokens`/`maxOutputTokens` when they are numbers.
- [ ] **Step 4: Run the tests above, then the gate** (see the end of the plan). Expected: PASS.
- [ ] **Step 5: Commit** `feat(ahp): send the context use and the model windows`

### Task 2: The tool catalogue

**Files:**
- Modify: `src/core/vendors.ts` (`RegistryAgent.tools?`), `registry/agents.json` (`tools` blocks for `claude`, `codex`, `google`)
- Create: `src/engine/agentRuns/toolCatalogue.ts`
- Test: `test/unit/agentRuns/toolCatalogue.test.ts`

**Interfaces:**
- Produces (in `src/core/vendors.ts`):
  ```ts
  export interface ToolGroupSpec { id: string; label: string; names: string[]; required?: boolean; off?: Record<string, unknown> }
  export interface ToolCatalogueSpec { groups: ToolGroupSpec[]; apps?: { label: string; off: Record<string, unknown> } }
  // RegistryAgent gains: tools?: ToolCatalogueSpec;
  ```
- Produces (in `toolCatalogue.ts`):
  - `catalogueOf(typeId: string): ToolCatalogueSpec | undefined` (reads through `registryAgentOf`).
  - `groupState(group: ToolGroupSpec): 'required' | 'switchable' | 'readOnly'` (`required` wins; no `off` → `readOnly`).
  - `offFragment(catalogue: ToolCatalogueSpec, offGroups: readonly string[], offApps: readonly string[]): Record<string, unknown>`: deep-merges the `off` of every switched-off, switchable group, and the catalogue's `apps.off` once per off app with every `"{id}"` key or string replaced by the app id. Arrays are joined without duplicates; objects merge recursively; a later scalar wins. Required, read-only and unknown ids are skipped.
  - `deepMerge(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown>` (same rules; exported for Task 3).

- [ ] **Step 1: Write the failing tests** in `toolCatalogue.test.ts`:
  - "joins disallowed tools of two groups": groups `web` (`off: {disallowedTools:['WebFetch','WebSearch']}`) and `nb` (`off: {disallowedTools:['NotebookEdit']}`), off `['web','nb']` → `{disallowedTools:['WebFetch','WebSearch','NotebookEdit']}`.
  - "nests feature switches": `off` fragments `{features:{view_image:false}}` and `{features:{sleep_tool:false}}` → `{features:{view_image:false, sleep_tool:false}}`.
  - "fills the app id": apps `off: {apps:{'{id}':{enabled:false}}}`, off apps `['connector_a','connector_b']` → `{apps:{connector_a:{enabled:false}, connector_b:{enabled:false}}}`.
  - "skips required, read-only and unknown groups".
  - "the registry entries are well formed": for `claude`, `codex`, `google`, every group has a non-empty `id`, `label` and `names`, ids are unique, and no group is both `required` and has `off`.
  - `deepMerge({features:{a:true}, x:1}, {features:{b:false}})` → `{features:{a:true,b:false}, x:1}`.
- [ ] **Step 2: Run and see them fail:** `npx vitest run test/unit/agentRuns/toolCatalogue.test.ts`
- [ ] **Step 3: Implement** the types, the functions, and the three `tools` blocks with the groups, names and fragments in spec section 4. Check every name against `C:\Users\cnmid\.copilot\session-state\542b0f1c-e9b2-4e31-9aff-0558213e89e6\files\recon\{claude,codex,antigravity}.md`. Codex `apps`: `{ "label": "Apps from your ChatGPT account", "off": { "apps": { "{id}": { "enabled": false } } } }`. Google: groups without `off`.
- [ ] **Step 4: Run the tests, then the gate.** Expected: PASS, and `chatPathFrozen.test.ts` unchanged (the chat path never reads `tools`).
- [ ] **Step 5: Commit** `feat(agentRuns): a tool catalogue per agent in the registry`

### Task 3: Native adapters take the switched-off fragment

**Files:**
- Modify: `src/adapters/native/index.ts`, `src/adapters/native/claude.ts`, `src/adapters/native/codex.ts`
- Modify: `src/engine/agentRuns/nativeAgents.ts` (dep `toolConfigOf`, wrap the adapter)
- Test: `test/unit/native/profiles.test.ts`, `test/unit/agentRuns/nativeAgents.test.ts`

**Interfaces:**
- Consumes: `deepMerge` (Task 2).
- Produces: `nativeAdapterOf(adapter: AgentAdapter, toolConfig?: () => Record<string, unknown>): AgentAdapter`. Each native profile gains an optional `applyTools` placement; the shared wrapper calls it, so `index.ts` holds no per-agent branch beyond the `HOOKS` table:
  - Claude: `sessionParams` deep-merges the fragment into `_meta.claudeCode.options` (so `disallowedTools` lands there; `allowedTools` stays as it is).
  - Codex: `mergeConfig` deep-merges the fragment into the parsed `CODEX_CONFIG` before `JSON.stringify`, after the user's config is read and before `model_reasoning_summary ??= 'concise'`.
  - Google: no placement (read-only).
  - The getter is read on every call, so a restart or a new session picks up the latest fragment.
- Produces: `NativeAgentsDeps.toolConfigOf?(id: string): Record<string, unknown>`; `NativeAgents.agentOf` passes `() => deps.toolConfigOf?.(id) ?? {}` to `nativeAdapterOf`.

- [ ] **Step 1: Write the failing tests** in `profiles.test.ts`:
  - "Claude puts switched-off tools in the session options": with fragment `{disallowedTools:['WebFetch']}`, `sessionParams({...})._meta.claudeCode.options.disallowedTools` equals `['WebFetch']`, and `allowedTools` still equals `['mcp__<TOOL_SERVER_NAME>__*']`.
  - "Codex merges switches into the user's CODEX_CONFIG" (Review Focus 3): env `CODEX_CONFIG='{"features":{"apps":true},"profile":"x"}'`, fragment `{features:{view_image:false}, apps:{c1:{enabled:false}}}` → parsed result `{features:{apps:true, view_image:false}, apps:{c1:{enabled:false}}, profile:'x', model_reasoning_summary:'concise'}`.
  - "an empty fragment leaves the params as before": both adapters' output equals today's output with no fragment (this pins the AHP behaviour when nothing is off).
  - Review Focus 4: a fragment with an unknown name `{disallowedTools:['NoSuchTool']}` passes through unchanged and nothing throws.
  - `nativeAgents.test.ts` › "launches with the account's current tool config": a `toolConfigOf` that returns a different fragment after a change is seen by the next `mergeConfig`/`sessionParams` call.
- [ ] **Step 2: Run and see them fail:** `npx vitest run test/unit/native/profiles.test.ts test/unit/agentRuns/nativeAgents.test.ts`
- [ ] **Step 3: Implement.** Copy nothing from the chat adapters; the native files already own their hooks.
- [ ] **Step 4: Run the tests, then the gate.** `chatPathFrozen.test.ts` must pass unchanged.
- [ ] **Step 5: Commit** `feat(native): agents take the switched-off tools through their own mechanism`

### Task 4: Scanning Codex account apps

**Files:**
- Create: `src/adapters/native/codexApps.ts`
- Modify: `src/adapters/native/index.ts` (export `scanAppsOf(typeId)`)
- Create: `test/fixtures/fake-codex-app-server.cjs`
- Test: `test/unit/native/codexApps.test.ts`

**Interfaces:**
- Produces: `export interface ScannedApp { readonly id: string; readonly name: string; readonly tools: number }`.
- Produces: `scanCodexApps(options: { command: string; args: string[]; env: Record<string, string>; cwd?: string; timeoutMs: number }): Promise<ScannedApp[]>`. It spawns the command (the real one is the `codex` binary with `['app-server']`), sends newline-delimited JSON-RPC `initialize` (`clientInfo: {name:'acp-hub', title:'ACP Hub', version}`, `capabilities: {experimentalApi: true, requestAttestation: false}`), then the `initialized` notification, then `app/installed {}` and `mcpServerStatus/list {detail:'toolsAndAuthOnly'}`. It counts the `codex_apps` server's tools per `_meta.connector_id`, names each app from `_meta.connector_name` (falling back to `app/installed`'s `runtimeName`, then the id), sorts by tool count (most first), closes stdin, and kills the process if it hasn't exited 2 s later. It rejects with a readable error on timeout, a JSON-RPC error, or an early exit. It never calls `app/list`.
- Produces: `scanAppsOf(typeId: string): ((ctx: LaunchContext, timeoutMs: number) => Promise<ScannedApp[]>) | undefined`. Codex's resolves the `codex` binary the way codex-acp does (read `codex-acp/dist/index.js` to find how it locates `@openai/codex-<platform>`), sets `CODEX_HOME` to `ensureCodexHome(ctx.storageDir)` (the native `codex.ts` already imports it) plus the account environment, and calls `scanCodexApps`.

- [ ] **Step 1: Write the fixture.** `fake-codex-app-server.cjs` reads JSON lines on stdin and answers by mode in `process.env.FAKE_MODE`: `ok` (two apps: `connector_gh` "GitHub" with 3 tools, `connector_pets` "Pets" with 1; plus one tool of another server, which must be ignored), `noauth` (`mcpServerStatus/list` → `{data:[]}`), `hang` (never answers), `crash` (exits 1 after `initialize`), `error` (answers `mcpServerStatus/list` with a JSON-RPC error).
- [ ] **Step 2: Write the failing tests** in `codexApps.test.ts`: "groups the app tools by connector" → `[{id:'connector_gh', name:'GitHub', tools:3}, {id:'connector_pets', name:'Pets', tools:1}]`; "an account that isn't signed in has no apps" → `[]`; "a scan that hangs times out" (timeoutMs 300) → rejects with a message naming the timeout, and the child process is gone; "a crash and an error reject"; "the process is gone after a good scan".
- [ ] **Step 3: Run and see them fail:** `npx vitest run test/unit/native/codexApps.test.ts`
- [ ] **Step 4: Implement** `codexApps.ts` and `scanAppsOf`.
- [ ] **Step 5: Run the tests, then the gate.**
- [ ] **Step 6: Commit** `feat(native): scan Codex account apps without a model call`

### Task 5: The tools service

**Files:**
- Create: `src/engine/agentRuns/agentHostTools.ts`
- Modify: `src/engine/agentRuns/RunService.ts` (`whenAgentIdle`)
- Modify: `src/composition/headless.ts` (create the service, give `NativeAgents` its `toolConfigOf`, scan after startup, expose it on the composition)
- Test: `test/unit/agentRuns/agentHostTools.test.ts`, `test/unit/engine/runService.test.ts`

**Interfaces:**
- Consumes: `catalogueOf`, `groupState`, `offFragment` (Task 2); `scanAppsOf`, `ScannedApp` (Task 4); `NativeAgents.restart` and `toolConfigOf` (Task 3).
- Produces: `RunService.whenAgentIdle(agentKey: string): Promise<void>`: resolves at once when no run of that agent key has a running turn, else when the last such turn ends.
- Produces (in `agentHostTools.ts`):
  ```ts
  export interface AgentHostToolsView { panels: ToolPanelView[] }
  export interface ToolPanelView {
    accountId: string; title: string; total?: number; foundAt?: number; scans: boolean; scanning: boolean; scanError?: string;
    groups: Array<{ id: string; label: string; names: string[]; state: 'required' | 'switchable' | 'readOnly'; on: boolean }>;
    apps?: { label: string; items: Array<{ id: string; name: string; tools: number; on: boolean; isNew: boolean }> };
    offCount: number;
  }
  export interface AgentHostToolsDeps {
    accounts(): Array<{ id: string; typeId: string; title: string }>; // enabled accounts, in Agents-tab order
    state: StateStore;               // stored under key `ahp.tools.<accountId>`: { offGroups: string[]; offApps: string[]; seenApps?: string[] }
    launchOf(accountId: string): Promise<LaunchContext | undefined>;
    restart(accountId: string): Promise<void>;
    whenIdle(accountId: string): Promise<void>;
    log: Log;
    now?(): number;
    scanTimeoutMs?: number;          // default 20_000
  }
  export class AgentHostTools {
    constructor(deps: AgentHostToolsDeps);
    view(): AgentHostToolsView;
    onDidChange(listener: () => void): () => void;
    toolConfigOf(accountId: string): Record<string, unknown>;
    setGroup(accountId: string, groupId: string, on: boolean): Promise<void>;
    setApp(accountId: string, appId: string, on: boolean): Promise<void>;
    scan(accountId?: string): Promise<void>;   // all scanning accounts when omitted
    markSeen(): Promise<void>;
    newApps(): Array<{ accountId: string; title: string; names: string[] }>;
  }
  ```
  - `setGroup`/`setApp` ignore required, read-only and unknown ids, save, fire the change, then `await whenIdle(id)` and `restart(id)`. Flips that land while an earlier one waits share that wait and give a single restart.
  - `scan`: an account whose type has no `scanAppsOf` is skipped. A scan with at least one app and no saved `seenApps` saves all ids as the baseline and marks none new; one with zero apps saves no baseline (Review Focus 1). The result is kept in memory with `foundAt`. A failure sets `scanError` and keeps the previous result.
  - `total` = the catalogue's tool names count plus the scanned apps' tool counts; `offCount` = the names of switched-off groups plus the tools of switched-off apps.

- [ ] **Step 1: Write the failing tests** in `agentHostTools.test.ts`, with a fake `scanApps` injected through a test seam (constructor option `scanAppsOf?`), a memory `StateStore`, and spy `restart`/`whenIdle`:
  - "lists one panel per account with its catalogue": two Codex accounts give two panels titled with their account names.
  - "switching a group off stores it, merges its fragment and restarts once": `toolConfigOf` after `setGroup('codex','images',false)` equals the `images` group's `off`; `restart` was called once.
  - "a flip during a running turn waits for it" (Review Focus 2): `whenIdle` returns a pending promise; two flips → no restart yet; resolve → exactly one restart.
  - "required and read-only groups can't be switched off".
  - "the first scan is the baseline; a later new app is new"; "an empty scan sets no baseline" (Review Focus 1); "markSeen clears new apps".
  - "a failed scan keeps the last result and shows its reason".
  - `runService.test.ts` › "whenAgentIdle waits for the agent's running turn" and "resolves at once when none runs".
- [ ] **Step 2: Run and see them fail:** `npx vitest run test/unit/agentRuns/agentHostTools.test.ts test/unit/engine/runService.test.ts`
- [ ] **Step 3: Implement** the service and `whenAgentIdle`. In `headless.ts`, build the accounts list from `prefixOwners()` of kind `agent` whose native agent is enabled and whose type has a catalogue (title: the agent's display name, plus the account name when the type has more than one account), pass `toolConfigOf` to `NativeAgents`, start `tools.scan()` after the existing startup work without blocking it (errors logged), and add `agentHostTools` to the returned composition.
- [ ] **Step 4: Run the tests, then the gate.**
- [ ] **Step 5: Commit** `feat(agentRuns): per-account tool switches and the Codex app scan`

### Task 6: The control page

**Files:**
- Modify: `src/ui/render.ts` (`PageView`, `PageViews`, `renderNav`, a new `renderAgentHost`), `src/ui/page.ts` (view switching), `src/ui/messages.ts` (`ControlState.agentHost?`, `FromWebview` actions), `src/ui/controlPage.ts` (actions, state), `src/ui/attention.ts` (new apps), `media/sidebar.css`
- Modify: `src/engine/control/ControlService.ts` (optional `agentHostTools` option; `ControlSurface.agentHostTools?(): AgentHostToolsPort | undefined`)
- Modify: `src/composition/headless.ts` (pass the service to `ControlService`)
- Modify: `src/ui/docs.ts` (one short section on the Agent host tab)
- Check: `src/sidebar/relay.ts` passes the new message types through (change it only if it filters them)
- Test: `test/unit/ui/render.test.ts` (or the existing render test file), `test/unit/controlPage.test.ts` (or the existing one)

**Interfaces:**
- Consumes: `AgentHostToolsView` and the `AgentHostTools` methods (Task 5). Define `AgentHostToolsPort` in `ControlService.ts` as the subset the page needs: `view()`, `onDidChange()`, `setGroup()`, `setApp()`, `scan()`, `markSeen()`, `newApps()`.
- Produces: `PageView` gains `'agentHost'`; `PageViews` gains `agentHost?: boolean`. The tabs read, in order: `Agents`, `Chat completions` (the `models` view, relabelled only), `Agent host` (when `agentHost`), `Usage`, `Docs`, `Server settings`.
- Produces: `FromWebview` gains `{ type: 'showAgentHost' }`, `{ type: 'setToolGroup'; accountId: string; groupId: string; on: boolean }`, `{ type: 'setToolApp'; accountId: string; appId: string; on: boolean }`, `{ type: 'rescanApps'; accountId: string }`. Opening the Agent host view calls `markSeen()`.
- Produces: `ControlState.agentHost?: AgentHostToolsView`.

- [ ] **Step 1: Write the failing tests:**
  - "the tabs follow the paths": `renderNav('agents', {models:true, usage:true, server:true, agentHost:true})` labels are `['Agents','Chat completions','Agent host','Usage','Docs','Server settings']`; without `agentHost` there is no `Agent host` tab.
  - "a panel shows its groups": a Codex panel renders a `role="switch"` per switchable group with `aria-checked` matching `on`, a disabled checked switch and a "Required" tag for a required group, tool names in a `.mono` element, the app group's label, and a footer that names the off count and says "Tools your client sends are chosen in the client."
  - "a read-only agent has no switches": a Google panel has no `role="switch"` and says its tools can't be switched off yet.
  - "a scan error shows in the app group"; "a scan in progress says so".
  - "new apps raise the attention line": with `newApps()` returning one, the attention line names the app and has a Review button with `data-action="showAgentHost"`, in the signal style; with none, the line is unchanged.
  - `controlPage.test.ts`: `setToolGroup` calls the port's `setGroup` with the same arguments; `showAgentHost` calls `markSeen`; a malformed action (missing `accountId`) is rejected like the existing ones.
  - Page copy contains no `VS Code`, `Copilot` or `editor` (the neutrality scan in `pathBoundary.test.ts` covers `src/ui` if it already lists it; otherwise assert in this test).
- [ ] **Step 2: Run and see them fail.**
- [ ] **Step 3: Implement**, following the mockup's concept A without the sub-tab row: title "Agent host", the lead from spec section 3, panels in a grid that stacks in a narrow panel (container query, the page's existing pattern), tool names dropped below the narrow breakpoint, "Look again" with an inline stroke SVG, and "found HH:MM". Use the existing tokens and button classes; add only the switch, the row and the tag styles to `media/sidebar.css`.
- [ ] **Step 4: Run the tests, then the gate.** Then run the Impeccable detector once: `C:\Users\cnmid\.copilot\skills\impeccable\scripts\impeccable.cmd detect --json --changed`, and fix what it reports for the new UI.
- [ ] **Step 5: Commit** `feat(ui): an Agent host tab with each account's tools`

### Task 7: Live check with the user

Not for a subagent. The controller does it with the user, in the test env `C:\Users\cnmid\AppData\Local\Temp\hub-e2e5-5e764f` (build `npm run package:native`, install and reload as in the previous plan's Task 8).

- [ ] The meter fills on Claude and Codex chats, and Codex's window corrects itself after the first turn.
- [ ] The Agent host tab lists Claude, Codex (with its apps and "found HH:MM") and Antigravity (read-only).
- [ ] Switch off Codex's InVideo and Claude's Web; the next turn's tool list no longer has them (ask the agent, or read the run log).
- [ ] Check Codex web search and image generation switches; drop any that don't remove the tool from `registry/agents.json`.
- [ ] Copilot chat completions unchanged.
- [ ] Add a "Live check" section to the spec with the results; commit `docs: AHP tools and usage live check`.

## The gate (run by the controller after every task)

1. `npm run typecheck`
2. `npm run lint`
3. the task's tests
4. `npx vitest run` (known flakes: `sidebarRelay.test.ts`, `migrations/server/2026-11-29-account-folders.test.ts`, `googleCli.test.ts` AgyInstaller, `subagents.test.ts` "stopping the parent's turn", `turnFlow.test.ts` "shows an agent edit with its diff"; rerun once before treating a failure as real)
