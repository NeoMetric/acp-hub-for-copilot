# Settings by Path Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The AHP path reads no agent settings, and the control page moves every setting out of the Agents page into one Settings tab with a Chat completions · Agent host · Server switch.

**Architecture:** On the server, the AHP launch context gets `settings: {}` and the native adapter copy drops `toolPresentation`; Claude's native session always asks for thinking. On the page, a new `src/ui/settingsView.ts` renders the Settings tab from pieces `render.ts` already has (per-type setting fields, restored-chat fields, models, server panels, agent-host tool panels); `page.ts` gains a `settings` view with a position.

**Tech Stack:** TypeScript, plain HTML strings, one stylesheet (`media/sidebar.css`), vitest.

**Spec:** `docs/superpowers/specs/2026-12-03-settings-by-path-design.md`

## Global Constraints

- The chat-completions path stays byte-for-byte the same; every chat-completions setting keeps its key (`agents.<id>.<key>`), default and stored value.
- AHP code (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`) never reads `agents.<id>.*`. It keeps reading the restored-chat server settings (`resume.*`) through `readHandoffOptions`, unchanged.
- `test/unit/pathBoundary.test.ts` keeps passing; no server file names a client.
- Top bar tabs, in order: `Agents`, `Usage` (when the host has usage), `Settings`, `Docs`. No `Chat completions`, `Agent host` or `Server settings` tab.
- Settings switch positions, in order: `Chat completions`, `Agent host` (only when the host has an agent host), `Server` (always).
- Path lines (exact copy):
  - Chat completions: `These apply to requests on /v1/chat/completions. Chats that run through the agent host are not affected.` (with `/v1/chat/completions` in `<code>`)
  - Agent host: `These apply to chats that run through the agent host. Each agent runs on its CLI's defaults; chat completions is not affected. A change applies from each chat's next message: the agent restarts once no turn is running, and an open chat reloads its session once, which starts its cache over.`
  - Server: `These apply to the server and to both paths.`
- Restored chats panel caption (exact copy): `How much of an earlier conversation is carried forward: on chat completions, when a saved chat restarts its session; on the agent host, when a chat switches to another agent.`
- Look and behaviour follow `DESIGN.md`: reuse `.seg`, `.panel`, `.panel-head`, `.grid-2`, `.tools-grid`, `.caption`; no new colours; the switch works at 300 px.

## Review Focus

1. A host with no agent host and no server (no `agentHost`, no `server` in the page state) still reaches every chat-completions setting and the restored-chat settings through Settings → Chat completions and Settings → Server. Test in Task 3.
2. Opening Settings → Agent host by any route (switch button, attention-line "Review", a stale `showAgentHost` action) sends `{ type: 'showAgentHost' }` once, so new apps are marked seen. Test in Task 4.
3. A half-typed port survives switching positions and coming back (the page keeps `draftPort`). Test in Task 4.
4. A visible agent type with no non-per-account settings gets no empty panel in Settings → Chat completions. Test in Task 3.
5. An agent that is not removable or not installed has no ⋯ menu with an empty list; the menu appears only when it holds Uninstall. Test in Task 2.

---

### Task 1: The AHP path reads no settings

**Files:**
- Modify: `src/composition/headless.ts` (the `NativeAgents` and `AgentHostTools` wiring, around lines 500-545)
- Modify: `src/adapters/native/index.ts` (`nativeAdapterOf`)
- Modify: `src/adapters/native/claude.ts` (`sessionParams`)
- Test: `test/unit/engine/headlessWiring.test.ts`, `test/unit/native/profiles.test.ts`

**Interfaces:**
- Produces: AHP launch contexts carry `settings: {}`; `nativeAdapterOf(adapter).toolPresentation === undefined`.

- [ ] **Step 1: Write the failing tests**

In `headlessWiring.test.ts`, `it('starts AHP agents with no settings, while chat completions keeps reading them')`:
give the mock adapter one setting spec (`{ key: 'probe', label: 'Probe', description: '', type: 'boolean', default: false }`), store `true` for it in `config.json` at the key the chat path reads (`agents.mock.probe` under `acpHub`), and spy on `launch` to record `ctx.settings`. Run one chat-completions request (`serviceOf('mock')!.respond(...)`) and assert the recorded settings contain `probe: true`. Then `const native = composition.nativeAgents.agentOf('mock')!; await native.client();` and assert `native.settings` is `{}`.

In `profiles.test.ts`:
- `it('never presents client tools through the catalog on AHP')`: `expect(nativeAdapterOf(googleAdapter, () => ({})).toolPresentation).toBeUndefined()`, and the same for Claude and Codex.
- `it('always asks Claude for thinking text on AHP, whatever the chat-completions setting says')`: `optionsOf(nativeAdapterOf(claudeAdapter, () => ({})).sessionParams?.({ ...input, settings: { showThinking: false } }))` has `thinking: { type: 'adaptive', display: 'summarized' }`; with `ephemeral: true` it has no `thinking`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/unit/engine/headlessWiring.test.ts test/unit/native/profiles.test.ts`
Expected: the three new tests FAIL (settings carry `probe`, Google keeps `toolPresentation`, thinking missing when `showThinking: false`).

- [ ] **Step 3: Implement**

- `headless.ts`: add `const resolveAhpLaunch = async (adapter: AgentAdapter): Promise<LaunchContext | undefined> => { const launch = await resolveLaunch(adapter); return launch && { ...launch, settings: {} }; };` and pass it to `NativeAgents` (`resolveLaunch`) and to `AgentHostTools` (`launchOf`). The chat services keep `resolveLaunch`.
- `nativeAdapterOf`: add `toolPresentation: { value: undefined, enumerable: true }` to the copied descriptors.
- `claude.ts` `sessionParams`: replace the `booleanSetting(..., 'showThinking', true)` branch with an unconditional `else` for non-ephemeral sessions; drop the now-unused `booleanSetting` import.

- [ ] **Step 4: Run the tests and the boundary test**

Run: `npx vitest run test/unit/engine/headlessWiring.test.ts test/unit/native/profiles.test.ts test/unit/pathBoundary.test.ts test/unit/adapters/google.test.ts test/unit/engine/chatService.test.ts`
Expected: all PASS (the chat-path `toolPresentation` tests in `google.test.ts` and `chatService.test.ts` unchanged).

- [ ] **Step 5: Commit**

```bash
git add src/composition/headless.ts src/adapters/native/index.ts src/adapters/native/claude.ts test/unit/engine/headlessWiring.test.ts test/unit/native/profiles.test.ts
git commit -m "fix(ahp): start agents with no settings, no tool catalog and thinking always on"
```

### Task 2: Agent cards without settings

**Files:**
- Modify: `src/ui/render.ts` (`renderAgentCard`, `renderCards`, `renderAgentSettings`, `renderSettingsButton`, `renderUninstall`, `renderGlobalSettings`, `GLOBAL_SETTINGS_ID`)
- Modify: `src/ui/page.ts` (`renderAgents`, the `toggleSettings` action, `openSettings`)
- Test: `test/unit/sidebarRender.test.ts`

**Interfaces:**
- Produces: `renderCards(agents: AgentCardState[], accountUi?: AccountUi): string`; `export function renderSetting(agentId: string | undefined, setting: SettingView, disabled?: boolean): string` (now exported, body unchanged).
- Removes: `renderGlobalSettings`, `GLOBAL_SETTINGS_ID`, `renderSettingsButton`, `renderAgentSettings`, the page's `openSettings` set and `toggleSettings` action. Provider cards keep their own `toggleProviderSettings` (connection settings are account setup).

- [ ] **Step 1: Write the failing tests** (in a `describe('agent cards')` block)

- `it('has no Settings button, no settings drawer and no settings for all agents')`: `renderCards([claudeType])` contains no `data-action="toggleSettings"`, no `class="drawer"`, and no `Settings for all ACP agents`.
- `it('offers Uninstall in the card menu of a removable installed agent')`: output contains a `details.menu-anchor` in the card head whose menu holds `<button role="menuitem" data-action="uninstall" data-agent="claude"` with text `Uninstall agent`; disabled while `busy`.
- `it('has no card menu when there is nothing to uninstall')`: for `removable: false` and for `install: 'not-installed'`, no `menu-anchor` in the card head.
- `it('notes the memory use of many accounts on the card')`: with more extra accounts than `ACCOUNT_NOTE_THRESHOLD`, the card contains `Each account runs its own processes, so many accounts use more memory.`; with fewer, it does not.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/unit/sidebarRender.test.ts`
Expected: the four new tests FAIL.

- [ ] **Step 3: Implement**

The card head becomes the title, the scope switch, then `renderMore(displayName, [uninstall item])` when `removable && install === 'installed'`. The memory note sits after the account list. The foot keeps install and Add account only. `renderCards` drops the global-settings button and section. In `page.ts`, `renderAgents` calls `renderCards(agents, { ...accountUi })`; delete `openSettings` and the `toggleSettings` branch. Update or delete existing tests that assert the drawer or the global-settings button.

- [ ] **Step 4: Run the page tests**

Run: `npx vitest run test/unit/sidebarRender.test.ts test/unit/controlPage.test.ts test/unit/serverPage.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/render.ts src/ui/page.ts test/unit/sidebarRender.test.ts
git commit -m "feat(ui): agent cards show agents and accounts only; Uninstall moves to the card menu"
```

### Task 3: The Settings view

**Files:**
- Create: `src/ui/settingsView.ts`
- Modify: `src/ui/render.ts` (`renderNav`, `PageView`, `renderServerSettings`, `renderAgentHost`)
- Modify: `media/sidebar.css` (only if the switch row needs a wrap rule at 300 px)
- Test: create `test/unit/settingsView.test.ts`; update the nav tests in `test/unit/sidebarRender.test.ts`

**Interfaces:**
- Consumes: `renderSetting` (Task 2), `renderModels`, `AgentCardState`, `SettingView`, `AgentHostToolsView`.
- Produces:
  - In `render.ts`: `export type PageView = 'agents' | 'usage' | 'settings' | 'docs'`; `renderNav(view: PageView, available: PageViews): string` with tab actions `showAgents`, `showUsage`, `showSettings`, `showDocs`; `export function renderServerPanels(server: ServerView, draftPort: string | undefined, error?: string): string` (today's `renderServerSettings` without its page head); `export function renderAgentHostPanels(view: AgentHostToolsView): string` (today's `renderAgentHost` without its page head and lead caption). `renderServerSettings` and `renderAgentHost` are removed.
  - In `settingsView.ts`:
    ```ts
    export type SettingsPosition = 'chat' | 'agentHost' | 'server';
    export interface SettingsPageInput {
    	readonly position: SettingsPosition;
    	/** The agent type entries the Agents page shows (accountOf undefined, visible). */
    	readonly agents: readonly AgentCardState[];
    	/** The restored-chat settings (`resume.*`), today's `globalSettings`. */
    	readonly restored: readonly SettingView[];
    	/** `renderModels(...)` output, when the host has models. */
    	readonly models?: string;
    	readonly agentHost?: AgentHostToolsView;
    	/** `renderServerPanels(...)` output, when the host has a server. */
    	readonly server?: string;
    }
    export function settingsPositionsOf(hasAgentHost: boolean): SettingsPosition[];
    export function renderSettingsPage(input: SettingsPageInput): string;
    ```
  - Switch buttons: `<button data-action="showSettingsAt" data-position="chat|agentHost|server" aria-pressed="true|false">` inside `<div class="seg" role="group" aria-label="Settings for">`, labels `Chat completions`, `Agent host`, `Server`.

- [ ] **Step 1: Write the failing tests** (`settingsView.test.ts`)

- `it('heads the page Settings with the switch, and the chat position names its path')`: one `<h1>Settings</h1>`; the `.seg` holds `Chat completions`, `Agent host`, `Server` in that order when `agentHost` is given, the pressed one matching `position`; the chat position contains the chat path line.
- `it('leaves Agent host out of the switch without an agent host')`: no `data-position="agentHost"`; `settingsPositionsOf(false)` is `['chat', 'server']`.
- `it('shows a panel per agent type with today's fields and none for an agent with no settings')`: an agent with `toolSearch` and `showThinking` gets a `.panel` titled with its display name holding `data-agent="<id>" data-key="toolSearch"` and `data-key="showThinking"`; a per-account setting (`perAccount: true`) is not drawn; an agent whose settings are all per-account or empty gets no panel.
- `it('puts the models below the agent panels when the host has them')`: the `models` string appears after the last agent panel; absent when not given.
- `it('shows the tool panels and the agent-host path line at the agent-host position')`: contains the agent-host path line and a `.tools-panel` per `agentHost.panels` entry; no `<h1>Agent host</h1>`.
- `it('shows the server panels and the restored chats at the server position')`: contains the server path line, the `server` string when given, and a panel `Restored chats` with the caption and `data-global="true" data-key="resume.transcriptDetail"`; with `resume.transcriptDetail` `full`, the two limit inputs are `disabled`.
- `it('shows the restored chats at the server position even without a server')`: no `server` given, the panel is still there.

Update the nav tests: `it('offers Agents, Usage, Settings and Docs, in that order')` and `it('offers Settings even when the host fills no other view')`; delete the tests that expect `Chat completions`, `Agent host` or `Server settings` tabs.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/unit/settingsView.test.ts test/unit/sidebarRender.test.ts`
Expected: FAIL (module missing, nav still old).

- [ ] **Step 3: Implement**

`renderSettingsPage` draws `<div class="page-head"><div><h1>Settings</h1></div>${switch}</div>`, the path line as `<p class="caption">`, then the position's body:
- chat: agent panels in `.grid-2`, each `<section class="panel" data-settings-agent="<id>"><div class="panel-head"><h2>${displayName}</h2></div>${fields}</section>` with `renderSetting(id, s)` for each `!s.perAccount` setting; then `models` when given. If `renderModels` output has its own `<h1>`, demote it so the page keeps one `<h1>`.
- agentHost: `renderAgentHostPanels(agentHost)`.
- server: `server` when given, then the Restored chats panel using `renderSetting(undefined, s, full && (s.key === 'resume.transcriptMaxCharacters' || s.key === 'resume.transcriptMaxToolResultCharacters'))` (today's rule from `renderGlobalSettings`).

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/unit/settingsView.test.ts test/unit/sidebarRender.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/settingsView.ts src/ui/render.ts media/sidebar.css test/unit/settingsView.test.ts test/unit/sidebarRender.test.ts
git commit -m "feat(ui): one Settings view with Chat completions, Agent host and Server positions"
```

### Task 4: The page opens Settings

**Files:**
- Modify: `src/ui/page.ts` (`view`, a new `settingsAt`, `draw`, the show actions, `showCard`)
- Test: `test/unit/serverPage.test.ts` (page harness), `test/unit/sidebarRender.test.ts` (`describe('the Agent host page')`)

**Interfaces:**
- Consumes: `renderSettingsPage`, `settingsPositionsOf`, `SettingsPosition` (Task 3); `renderServerPanels`, `renderModels`.
- Produces: page actions `showSettings` (open Settings at the last position, `'chat'` at first), `showSettingsAt` (`data-position`), and `showAgentHost` (kept: opens Settings at `agentHost`; used by the attention line's Review).

- [ ] **Step 1: Write the failing tests**

- `it('opens Settings from the tab, at Chat completions first')`: clicking `[data-action="showSettings"]` draws `<h1>Settings</h1>` with `Chat completions` pressed.
- `it('moves between positions and keeps a half-typed port')`: open Server, type `9000` into the port field, switch to Chat completions and back to Server; the field still holds `9000`.
- `it('marks the apps seen when the Agent host position opens, from the switch or from Review')`: each route sends exactly one `{ type: 'showAgentHost' }` and draws the tool panels.
- `it('falls back to Chat completions when the agent host goes away')`: at `agentHost`, a new state without `agentHost` draws the chat position.
- `it('reaches the settings on a host with no server, agent host, models or usage')`: the nav shows Settings, and the chat and server positions draw.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run test/unit/serverPage.test.ts test/unit/sidebarRender.test.ts`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement**

`let view: PageView = 'agents'` and `let settingsAt: SettingsPosition = 'chat'`. `draw` always renders the top bar (drop the early return that drew only the Agents page when the host fills no other view); the `settings` view calls `renderSettingsPage` with `agents.filter(a => a.accountOf === undefined && a.visible)`, `globalSettings`, `models && renderModels(models, notice, { refreshing, editing })`, `agentHost`, `server && renderServerPanels(server, draftPort, portError)`. A position no longer offered by `settingsPositionsOf(agentHost !== undefined)` draws as `'chat'`. Opening `agentHost` by any action sends `{ type: 'showAgentHost' }`. Remove the `showModels` and `showServer` actions.

- [ ] **Step 4: Run the page tests**

Run: `npx vitest run test/unit/serverPage.test.ts test/unit/sidebarRender.test.ts test/unit/controlPage.test.ts test/unit/modelsPage.test.ts`
Expected: PASS (update `modelsPage.test.ts` if it opened the models tab through `showModels`).

- [ ] **Step 5: Commit**

```bash
git add src/ui/page.ts test/unit/serverPage.test.ts test/unit/sidebarRender.test.ts test/unit/modelsPage.test.ts
git commit -m "feat(ui): the Settings tab and its switch on the control page"
```

### Task 5: Rules, docs and the whole check

**Files:**
- Modify: `AGENTS.md` ("Two paths, kept apart")
- Modify: `src/ui/docs.ts` (Server, Agent host and VS Code sections)
- Modify: `README.md` (lines naming "Server settings" and "Settings for all ACP agents" only)
- Modify: `CHANGELOG.md`
- Test: `test/unit/sidebarRender.test.ts` (`describe('the docs view')`)

- [ ] **Step 1: Update the docs-view test**

`it('explains the server and every server-level setting')` expects `Settings → Server` for the port and `Restored chats (Settings → Server)` for the restored-chat settings, and no `Settings for all ACP agents`.

- [ ] **Step 2: Write the text**

- `AGENTS.md`, under "Two paths, kept apart", the four rules from the spec's `AGENTS.md` section, in the file's voice.
- `docs.ts`: the port and restored-chat settings live in Settings → Server and apply to both paths; the agent-host tools live in Settings → Agent host; model names are set in Settings → Chat completions.
- `README.md`: "Server settings" becomes "Settings → Server"; the "Settings for all ACP agents" sentence becomes: the restored-chat settings live in Settings → Server and apply to both paths; per-agent settings live in Settings → Chat completions and apply to chat completions only.
- `CHANGELOG.md` (Unreleased): the Settings tab and its switch; agent cards show agents and accounts only; Uninstall in the card menu; agent-host chats no longer follow chat-completions settings (Antigravity on the agent host no longer uses the tool catalog, so it keeps at most 35 client tools; Claude on the agent host always shows thinking).

- [ ] **Step 3: Run everything**

Run: `npm run typecheck; npm run lint; npm test`
Expected: all PASS.

- [ ] **Step 4: Look at the page**

Build (`npm run compile`), open the control page in a browser tab at a wide width and at 300 px, light and dark: Agents, each Settings position, switching back and forth. Fix what one look shows before looking again.

- [ ] **Step 5: Commit**

```bash
git add AGENTS.md src/ui/docs.ts README.md CHANGELOG.md test/unit/sidebarRender.test.ts
git commit -m "docs: settings belong to one path; name the new Settings places"
```
