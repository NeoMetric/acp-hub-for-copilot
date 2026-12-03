# AHP hub tool groups and session tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every AHP agent run the hub's own tools through one generic group mechanism (Autopilot, Subagents, Sessions), show the groups in Settings → Agent host, and add nine session tools copied from VS Code's agent host.

**Architecture:** `RunService` owns a registry of hub tool groups; it registers Autopilot and Subagents itself, and the AHP host registers Sessions when it starts. A run's hub tools come from the registry minus the groups the account switched off. The Sessions group lives in `src/hosts/ahp` and drives `Sessions`/`TurnFlow` through new public methods; `TurnFlow` gains a server-side way to start a turn, which `create_session`, the new `createChat` handler and queued messages all use.

**Tech Stack:** TypeScript, Node, vitest, `@microsoft/agent-host-protocol` 1.1.0.

**Spec:** `docs/superpowers/specs/2026-12-03-ahp-hub-tool-groups-and-session-tools-design.md`

## Global Constraints

- `AGENTS.md` is binding: the chat-completions path (`POST /v1/chat/completions`) must stay byte-for-byte the same; `test/unit/pathBoundary.test.ts` must keep passing.
- No client knowledge in the server: no `agent-host-session://`, `openLink`, `connectionAuthority`, no VS Code names. Results name hub URIs only (`ahp-session:/…`, `ahp-chat:/…`).
- Nothing on `/ahp` outside `@microsoft/agent-host-protocol` 1.1.0: no new methods, actions, fields or `_meta` keys.
- No per-agent code for hub tools. A new ACP agent gets every group with no change to the hub.
- Hub group switches live in the state key `ahp.tools.<accountId>`, field `offHubGroups: string[]`. Switching one never restarts the agent's process.
- Group ids are exactly `autopilot`, `subagents`, `sessions`. Labels: `Autopilot`, `Subagents`, `Sessions`. Autopilot and Subagents are required; Sessions is switchable and on by default.
- Limits copied from VS Code: spawn depth 3; at most 50 chats or sessions made per session; `get_session_context` `transcriptLimit` default 10, max 50; reply pages of 8000 characters; chat titles at most 200 characters.
- The VS Code source to copy tool names, titles, schemas and descriptions from is `C:\Users\cnmid\.copilot\session-state\a888f3b7-0ed1-4c7a-a192-55e4d27af14a\files\vscode-src\sessionServerTools.ts` (definitions around lines 40–380). Copy, then make neutral as the spec §3 says.
- Commits end with the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Tests: `npx vitest run <file>`; typecheck `npm run typecheck`; lint `npm run lint`.

## Review Focus

1. **A hub tool call arrives while no turn runs on the caller's run** (a late call after cancel): the group returns an error result and changes nothing. Pinned in Task 1.
2. **`create_session` with `workspace` that isn't an existing folder, or a relative path**: refused with an error result, no session made. Pinned in Task 5.
3. **A queued message lands on a read-only (subagent) chat or a chat whose session was disposed**: nothing starts, nothing throws. Pinned in Task 3.
4. **`send_message` to a chat whose turn is running**: the message stays queued and starts when that turn completes, not twice. Pinned in Task 3 and Task 6.
5. **Two hub groups offering the same tool name** (a later group registered with `task`): registration throws, so a run never has two routes for one name. Pinned in Task 1.

---

### Task 1: Hub tool group registry in the engine

**Files:**
- Create: `src/engine/agentRuns/hubToolGroups.ts`
- Modify: `src/engine/agentRuns/RunService.ts` (deps, `create` around lines 214–330, `askPermission`, `callSubagentTool` around 874, `Run` interface)
- Test: `test/unit/engine/hubToolGroups.test.ts` (new), `test/unit/engine/runService.test.ts`

**Interfaces:**
- Produces, in `hubToolGroups.ts`:
  ```ts
  export interface HubToolOffer { readonly depth: number; readonly agentKey: string; readonly nativeSubagents: boolean; readonly models: ReadonlyArray<SubagentModel>; }
  export interface HubToolCall { readonly runId: string; readonly model: string; readonly depth: number; readonly toolCallId?: string; readonly signal: AbortSignal; confirm(title: string, detail: string): Promise<boolean>; }
  export interface HubToolGroup {
  	readonly id: string; readonly label: string; readonly required: boolean;
  	/** Every tool name the group may offer, for the Settings page. */
  	readonly names: readonly string[];
  	/** Tools that ask the user themselves through `HubToolCall.confirm`. */
  	readonly confirms?: readonly string[];
  	toolsFor(offer: HubToolOffer): readonly ToolDef[];
  	call(name: string, input: unknown, call: HubToolCall): Promise<ToolResult>;
  }
  export class HubToolGroups {
  	register(group: HubToolGroup): () => void; // throws on a duplicate id or a name another group has
  	list(): readonly HubToolGroup[];            // registration order
  	onDidChange(listener: () => void): () => void;
  }
  ```
- Produces on `RunService`: `readonly hubGroups: HubToolGroups`; `RunServiceDeps.hubGroupsOff?(accountKey: string): readonly string[]`.
- Group ids `autopilot` and `subagents` are registered by the `RunService` constructor, in that order.

- [ ] **Step 1: Write the failing tests**

In `test/unit/engine/hubToolGroups.test.ts`:
- `registers in order and lists`: register `a` then `b` → `list().map(g => g.id)` is `['a','b']`; the returned disposer removes `a`.
- `refuses a duplicate id or a tool name another group has`: second `register` with id `a` throws; a group whose `names` includes a name of `a` throws.

In `test/unit/engine/runService.test.ts` (use the existing `start`, `turnOf`, `messageOf`; prompt `tools` lists the tool names):
- `offers task_complete and the subagent tools exactly as before`: the `tools` listing equals the list before this change (capture it with the current code first and paste it as the expected value).
- `offers a registered group's tools and routes its calls to it`: register a group `extra` with tool `ping` whose `call` returns text `pong:<runId>`; open a run; prompt `emit:[{"call":{"name":"ping","arguments":{}}}]`; the completing update's text is `pong:<runId>`.
- `leaves out a switchable group the account switched off, on the next run only`: deps `hubGroupsOff: () => off` with a mutable `off`; run 1 opened with `off = []` lists `ping`; set `off = ['extra']`; run 1's next `tools` still lists `ping`; a new run does not. A group with `required: true` in `off` is still offered.
- `a hub tool wins over a client tool of the same name`: client tool named `ping` and group tool `ping` → one `ping` listed and the call reaches the group.
- `asks once for a tool that confirms itself, whatever the approval`: group with `confirms: ['ping']` whose `call` returns `String(await call.confirm('Delete', 'x'))`; under `allowAll` policy, one `permission` request event appears (the hub's own); reply allow → text `true`; reply reject on a second run → text `false`. An agent permission request for `ping` itself (`emit` a `permission` step naming `mcp__hub__ping`) is answered by the hub without an event.
- `a late call with no turn running returns an error result` (Review Focus 1): call the bridge executor for `ping` after the turn ended (`server.runs` internals via a group that stores its `call` and re-invokes after `await turn.done`) → `isError: true`, group's `call` not invoked.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/engine/hubToolGroups.test.ts test/unit/engine/runService.test.ts`
Expected: FAIL — module `hubToolGroups` not found; new RunService tests fail.

- [ ] **Step 3: Implement**

- `HubToolGroups` in `hubToolGroups.ts`.
- In `RunService` constructor, register `autopilot` (`required: true`, names `[TASK_COMPLETE]`, `toolsFor` → `[TASK_COMPLETE_TOOL]`, `call` sets the run's `turn.completed = true` and returns `Marked complete.`) and `subagents` (`required: true`, names `SUBAGENT_TOOL_NAMES`, `toolsFor` → `subagentToolsOf(...)` while `offer.depth < MAX_SUBAGENT_DEPTH`, `call` = today's `callSubagentTool` body after the `TASK_COMPLETE` branch). Both close over private run state by looking the run up by `call.runId`.
- In `create`: `hubTools` = for each group in `hubGroups.list()` that is required or not in `deps.hubGroupsOff?.(target.key) ?? []`, its `toolsFor(offer)`. Record `hubGroupOf: ReadonlyMap<string, HubToolGroup>` on the `Run` (replace the `hubToolNames` doc comment; keep `hubToolNames` as the map's keys).
- The bridge executor: `run && run.hubGroupOf.get(name)` → `callHubTool(run, group, name, input, signal)`, else `callClientTool`. `callHubTool` returns `errorResult('No turn is running.')` when `!run.turn`, matches the agent's call id with `matchCall` (as today), builds `HubToolCall` with `confirm` = `this.ask(run, turn, 'permission', …)` with options `[{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Deny', kind: 'reject_once' }]`, `permissionKind: 'other'`, the matched `toolCallId`; resolves `true` only for `allow`.
- `askPermission`: `hidden` is true for `TASK_COMPLETE` **or** any tool in its group's `confirms`.
- Delete `callSubagentTool`; keep `matchCall`.

- [ ] **Step 4: Run to verify they pass, plus the existing suites that touch hub tools**

Run: `npx vitest run test/unit/engine test/unit/ahp test/unit/pathBoundary.test.ts`
Expected: PASS, no existing test changed.

- [ ] **Step 5: Commit**

```bash
git add src/engine/agentRuns/hubToolGroups.ts src/engine/agentRuns/RunService.ts test/unit/engine/hubToolGroups.test.ts test/unit/engine/runService.test.ts
git commit -m "feat(ahp): hub tool groups, with Autopilot and Subagents as the first two"
```

---

### Task 2: "ACP Hub" section in Settings → Agent host

**Files:**
- Modify: `src/engine/agentRuns/agentHostTools.ts`, `src/engine/control/ControlService.ts:103-125` (`ToolPanelView`, `AgentHostToolsPort`), `src/ui/messages.ts:279`, `src/ui/controlPage.ts:187,342-360`, `src/ui/page.ts:631-640`, `src/ui/render.ts:621-668`, `src/composition/headless.ts:507-555`, `media/sidebar.css` only if a new class is unavoidable
- Test: `test/unit/agentRuns/agentHostTools.test.ts`, the existing render test file for `renderAgentHostPanels` (find with `grep -r renderAgentHostPanels test`)

**Interfaces:**
- Consumes: `HubToolGroups.list()` and `onDidChange` (Task 1).
- Produces:
  - `AgentHostToolsDeps.hubGroups?(): ReadonlyArray<{ id: string; label: string; required: boolean; names: readonly string[] }>`
  - `ToolPanelView.hubGroups: Array<{ id: string; label: string; names: string[]; state: 'required' | 'switchable'; on: boolean }>` (both copies of the type)
  - `AgentHostTools.setHubGroup(accountId: string, groupId: string, on: boolean): Promise<void>` and `AgentHostTools.hubGroupsOff(accountId: string): string[]`; `AgentHostToolsPort.setHubGroup` likewise.
  - Control action `{ type: 'setHubGroup'; accountId: string; groupId: string; on: boolean }`; page `data-action="setHubGroup"`.

- [ ] **Step 1: Write the failing tests**

In `agentHostTools.test.ts`:
- `lists an account whose agent has no catalogue, with only the hub groups`: account with `typeId: 'nocat'` → panel present, `groups` `[]`, `hubGroups` from deps.
- `switches a hub group off without restarting`: `setHubGroup(acc, 'sessions', false)` → state `ahp.tools.acc` has `offHubGroups: ['sessions']`, `hubGroupsOff(acc)` is `['sessions']`, `restart` never called, `offCount` grew by the group's `names.length`.
- `ignores switching a required or unknown hub group`: `setHubGroup(acc, 'autopilot', false)` and `'nope'` store nothing.
- `keeps offGroups and offApps when a hub group changes` (read → write preserves the other fields).

In the render test:
- `draws an ACP Hub section with required tags and a sessions switch`: output contains `ACP Hub`, a `Required` tag for Autopilot, and `data-action="setHubGroup"` with `data-group="sessions"`; a panel with `groups: []` has no `Built in` head and no "can’t be switched off" caption.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/agentRuns/agentHostTools.test.ts <render test file>`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `AgentHostTools`: `accounts()` no longer filters on `catalogueOf`; `panelOf` treats a missing catalogue as no groups and no apps; `StoredTools` gains `offHubGroups: string[]` (read with `stringsOf`); `setHubGroup` saves and fires, no `applyChange`; `offCount` and `total` include hub groups. Listen to `hubGroups` changes only through a new optional dep `onHubGroupsChange?(listener): () => void` that calls `fire()`.
- `headless.ts`: drop `!catalogueOf(owner.base)` from `accounts`; pass `hubGroups: () => runs.hubGroups.list()` and `onHubGroupsChange: l => runs.hubGroups.onDidChange(l)`; pass `hubGroupsOff: key => agentHostTools.hubGroupsOff(key)` into `new RunService` (a closure over the later `const`, as `toolConfigOf` already does).
- `render.ts`: after the Built in group (omitted when `panel.groups` is empty), a `.tool-group` headed `ACP Hub` with one `renderToolRow` per hub group; required rows `tag: 'Required'`, `on: true`, `disabled: true`; Sessions row switch attributes `data-action="setHubGroup" data-account=… data-group=… data-on=…`. The read-only caption shows only when there are no switchable built-in groups, no apps **and** no switchable hub group.
- `page.ts`, `messages.ts`, `controlPage.ts`: route `setHubGroup` exactly as `setToolGroup`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit/agentRuns test/unit/ui test/unit/engine/hubToolGroups.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/agentRuns/agentHostTools.ts src/engine/control/ControlService.ts src/ui src/composition/headless.ts test/unit/agentRuns test/unit/ui
git commit -m "feat(ahp): show the hub's tool groups in Settings, with a switch for Sessions"
```

---

### Task 3: Server-started turns and queued messages

**Files:**
- Modify: `src/hosts/ahp/turnFlow.ts`, `src/hosts/ahp/sessions.ts` (`SessionHooks`, `HOOK_OF` lines 120–137)
- Test: `test/unit/ahp/turnFlow.test.ts`

**Interfaces:**
- Produces on `TurnFlow`:
  - `startTurn(chat: string, message: Message, queuedMessageId?: string): string | undefined` — applies a server-origin `chat/turnStarted` (fresh `turnId`, `startedAt` now, `queuedMessageId` when given) and runs it like a client's; returns the `turnId`, or `undefined` when the chat is unknown, read-only, or has an active turn.
  - `queue(chat: string, message: Message): { id: string }` — applies `chat/pendingMessageSet` `{ kind: 'queued', id: randomUUID(), message }`, then `consumeQueued(chat)`.
  - `consumeQueued(chat: string): void` — if the chat has no flow and no `activeTurn`, is not read-only and has `queuedMessages[0]`, `startTurn(chat, first.message, first.id)`.
  - `chatOfRun(runId: string): string | undefined` (public accessor over the existing map).
- Produces on `SessionHooks`: `onPendingMessageSet?: ClientActionHook`, mapped from `'chat/pendingMessageSet'` in `HOOK_OF`.
- Behaviour change in `started`: the first message titles the session only when the chat is the session's `defaultChat`.

- [ ] **Step 1: Write the failing tests** (in `turnFlow.test.ts`, using `open`, `chatIn`, `ask`, `has`, `cancel`)

- `starts a queued message at once on an idle chat`: client dispatches `chat/pendingMessageSet` `{ kind: 'queued', id: 'q1', message: { text: 'hello', origin: { kind: 'user' } } }` → a `chat/turnStarted` with `queuedMessageId: 'q1'` arrives, the turn completes, `chatState(...).queuedMessages` is `undefined`.
- `starts a message queued during a turn after that turn completes, once`: start a slow turn (mock mode that waits, as `cancels the running turn` uses), queue `q2`, finish → exactly one `chat/turnStarted` with `queuedMessageId: 'q2'` (Review Focus 4).
- `a cancelled turn starts no queued message`: queue during a turn, cancel it → no further `chat/turnStarted` within 300 ms; `queuedMessages` still holds the entry.
- `a failed turn starts no queued message`: same with a mock mode that fails the prompt.
- `ignores a queued message on a read-only chat and on a disposed session` (Review Focus 3): call `server.ahp.turns.queue(...)` (expose through the test harness the way `server.ahp.channels` is) on a subagent chat → no turn, no throw; on a chat of a disposed session → no throw.
- `a non-default chat's first message does not rename the session`.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/ahp/turnFlow.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `install()` sets `hooks.onPendingMessageSet = event => this.consumeQueued(event.chat)`.
- `drive` records whether the turn ended normally: no throw, `!flow.cancelled`, and the chat's last turn `state === 'complete'`. In `finally`, after the flow is removed, call `consumeQueued(chat)` only then.
- `startTurn` builds the event `{ session, chat, action } as ClientActionEvent` like the spike (`git show spike/create-session-render -- src/hosts/ahp/turnFlow.ts`), without the spike's `spikeChats` hacks.
- Steering entries are left alone.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit/ahp`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hosts/ahp/turnFlow.ts src/hosts/ahp/sessions.ts test/unit/ahp/turnFlow.test.ts
git commit -m "feat(ahp): consume queued messages and start turns from the server"
```

---

### Task 4: `multipleChats` and the `createChat` handler

**Files:**
- Modify: `src/hosts/ahp/rootState.ts`, `src/hosts/ahp/sessions.ts` (`register`, new `createChat`), `src/hosts/ahp/turnFlow.ts` (`install`)
- Test: `test/unit/ahp/rootState.test.ts`, `test/unit/ahp/sessions.test.ts`

**Interfaces:**
- Consumes: `TurnFlow.startTurn` (Task 3).
- Produces:
  - `Sessions.addPeerChat(session: string, options: { resource: string; title?: string; config?: Record<string, unknown> }): string` — creates a chat with origin `{ kind: 'user' }`, status idle, the session's `workingDirectories`, title `options.title ?? 'New chat'`, and announces it with `session/chatAdded`; returns the chat URI. Throws `RpcError` `INVALID_PARAMS` for an unknown session or a used URI.
  - `SessionHooks.onChatCreated?(session: string, chat: string, initialMessage: Message | undefined): void`, set by `TurnFlow.install` to start the first turn when a message is given.

- [ ] **Step 1: Write the failing tests**

- rootState: `advertises multipleChats on the hub agent` → `rootAgentsOf(...)[0].capabilities` equals `{ multipleChats: {} }`.
- sessions: `createChat adds a plain peer chat` → the session summary's `chats` has the new chat with `origin: { kind: 'user' }` and the given `title`; `session/chatAdded` was sent.
- `createChat with an initialMessage starts its first turn` → `chat/turnStarted` on the new chat, then `chat/turnComplete`; session title unchanged.
- `createChat refuses source, workingDirectories, an unknown provider, an unknown session and a used chat URI` → each an RPC error with code `INVALID_PARAMS` (provider: also `INVALID_PARAMS`, per the spec text), nothing added.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/ahp/rootState.test.ts test/unit/ahp/sessions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** `capabilities: { multipleChats: {} }` in `rootAgentsOf`; `handlers.set('createChat', …)` validating as tested, then `addPeerChat`, then `hooks.onChatCreated`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit/ahp`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hosts/ahp/rootState.ts src/hosts/ahp/sessions.ts src/hosts/ahp/turnFlow.ts test/unit/ahp/rootState.test.ts test/unit/ahp/sessions.test.ts
git commit -m "feat(ahp): advertise multiple chats and handle createChat"
```

---

### Task 5: Sessions group — `create_session`, `get_current_session`, `list_sessions`, `list_models`

**Files:**
- Create: `src/hosts/ahp/sessionTools.ts` (the nine copied definitions as `ToolDef`s, and `SESSION_TOOL_NAMES`)
- Create: `src/hosts/ahp/sessionToolGroup.ts` (the group)
- Modify: `src/hosts/ahp/sessions.ts` (public `openSession`, `records`), `src/hosts/ahp/turnFlow.ts` (`open` reads inherited plugins), `src/hosts/ahp/host.ts` (register / unregister)
- Test: `test/unit/ahp/sessionTools.test.ts` (new)

**Interfaces:**
- Consumes: `HubToolGroup`, `HubToolCall` (Task 1); `TurnFlow.startTurn`, `chatOfRun` (Task 3); `Sessions.addPeerChat` (Task 4).
- Produces:
  - `export function sessionToolGroup(deps: { sessions: Sessions; turns: TurnFlow; channels: ChannelStore; runs: RunService }): HubToolGroup` — id `sessions`, label `Sessions`, `required: false`, `names` = all nine, `confirms: ['delete_session']`, `toolsFor(offer)` → the nine definitions when `offer.depth === 0`, else `[]`.
  - `Sessions.openSession(options: { folder: string; pickers: PickerNames; configValues: Record<string, unknown> }): { session: string; chat: string }` — the body of today's private `create` after validation, used by both `createSession` and the tool; announces `root/sessionAdded`. Refactor `create` to call it.
  - `Sessions.pickersOf(session: string): PickerNames | undefined`.
  - `Sessions.records(): SessionRecord[]` where `SessionRecord = { session: string; title: string; status: string; workingDirectories: string[]; createdAt: string; modifiedAt: string; archived: boolean; chats: Array<{ chat: string; title: string; main: boolean; status: string }> }` (status as the enum's name).
  - `TurnFlow.inheritPlugins(session: string, from: string): void` — `open` loads plugins from `from`'s state when `session` has no active client. In memory only.
- Host: `Host` constructor `this.unregisterSessions = deps.runs.hubGroups.register(sessionToolGroup({...}))`; `Host.dispose()` calls it.

- [ ] **Step 1: Write the failing tests** (new file; reuse the `open`/`chatIn`/`has` helpers from `turnFlow.test.ts` by copying them; call tools with prompt `emit:[{"call":{"name":"<tool>","arguments":{…}}}]`; read the result as the text of the tool call part's content)

- `offers the session tools to a top-level run and not to a subagent`: `tools` prompt lists `create_session` … `delete_session`; a `task` child's `tools` listing does not.
- `switched off for the account, no session tools`: harness `hubGroupsOff: () => ['sessions']` → none listed.
- `create_session currentSession makes a peer chat and starts it`: arguments `{ relationship: 'currentSession', title: 'Side', prompt: 'hello' }` → session `chats` gains a chat with `origin: { kind: 'user' }`, title `Side`; its first turn's message has `origin: { kind: 'agent' }` and completes; session title unchanged; the result text parses as JSON with `session` and `chat` equal to those URIs.
- `create_session independent makes a session in workspace`: `{ relationship: 'independent', workspace: <tmp folder>, prompt: 'hello' }` → a `root/sessionAdded` notification whose `workingDirectories[0]` is that folder's `file:` URL; its default chat ran a turn.
- `refuses workspace for currentSession, a missing folder and a relative path` (Review Focus 2): each `isError`, no chat or session added.
- `inherits Manual from the caller`: caller session set Manual (`setManual`) → new independent session's `approvalOf(defaultChat)` is `'manual'`; peer chat likewise.
- `an independent session's run gets the caller's plugin folders and no client tools`: spy `sessionParams` as `gives the agent the rules and plugin folders` does.
- `refuses at depth 3 and after 50 made in one session`: chain three `create_session` calls through created chats → the fourth `isError`; 50 calls then one more → `isError`.
- `get_current_session and list_sessions`: the current record has `session` = caller's; `list_sessions` with `status`, `workspace`, `includeArchived`, `createdAfter` each filter as named.
- `list_models`: returns the harness `MODELS` grouped by agent.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/ahp/sessionTools.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- `sessionTools.ts`: copy each definition from the VS Code file (Global Constraints) and make it neutral: drop `worktree`, `withPullRequest`, `isolate`/`move` mentions, any link text; `create_session` takes `relationship` (`'currentSession' | 'independent'`, required), `title`, `prompt`, `model`, `workspace` (independent only).
- The group looks up the caller chat with `turns.chatOfRun(call.runId)`; no chat → error result `No chat is answering this run.`
- Depth and breadth live in the group: `depthOf: Map<chat, number>` (a made chat is caller's depth + 1; refuse when caller's ≥ 3), `madeIn: Map<session, number>` (refuse at 50). In memory.
- Approval and mode: copy the caller's effective picker values (chat's `config.values`, else the session's) for `pickers.approval.key` / `pickers.mode.key` into the new chat's `config` or the new session's `configValues`, using the caller session's `pickersOf`.
- Model default: `call.model`.
- Results: one JSON text block.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit/ahp test/unit/engine test/unit/pathBoundary.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hosts/ahp/sessionTools.ts src/hosts/ahp/sessionToolGroup.ts src/hosts/ahp/sessions.ts src/hosts/ahp/turnFlow.ts src/hosts/ahp/host.ts test/unit/ahp/sessionTools.test.ts
git commit -m "feat(ahp): session tools to create, list and inspect hub sessions"
```

---

### Task 6: Sessions group — `send_message`, `get_session_context`, `rename_chat`, `archive_chat`, `delete_session`

**Files:**
- Modify: `src/hosts/ahp/sessionToolGroup.ts`, `src/hosts/ahp/sessions.ts` (public `disposeSession(resource: string): Promise<void>` wrapping today's `dispose`), `src/hosts/ahp/turnFlow.ts` (public `renameChat` wrapper `retitle(chat: string, title: string): void` that renames the chat and, for a default chat, the session)
- Test: `test/unit/ahp/sessionTools.test.ts`

**Interfaces:**
- Consumes: `TurnFlow.queue`, `consumeQueued` (Task 3); `Sessions.records` (Task 5); `HubToolCall.confirm` (Task 1).

- [ ] **Step 1: Write the failing tests**

- `send_message queues on another chat and it runs`: target a peer chat → result has `messageId` and `revision: 1`; the target runs a turn with that `queuedMessageId`. A session URI targets its default chat.
- `send_message replace and cancel the caller's own pending message, checked by expectedRevision`: queue on a busy chat, `replace` with `expectedRevision: 1` → `revision: 2`, the queued text changed; wrong revision → `isError`; `cancel` removes it; after it started → result status `processing` (or `completed` once done).
- `send_message refuses steer and the caller's own chat`.
- `get_session_context bounds and pages`: `transcriptLimit: 99` returns at most 50 turns; a reply longer than 8000 chars returns 8000 and paging with `responseTurnId`/`responseOffset` returns the rest; `detail` `summary`/`digest`/`full` differ as copied.
- `rename_chat`: renaming a default chat renames the session (`session/titleChanged`); a peer chat leaves the session title; 201 chars → `isError`.
- `archive_chat`: a peer chat → `chat/isArchivedChanged`; a default chat or session URI → `session/isArchivedChanged`; the caller's chat or session → `isError`.
- `delete_session asks once and deletes only when allowed`: under Allow all, one confirmation; allow → `root/sessionRemoved`; deny → `isError`, session kept; under Manual, still exactly one confirmation; the caller's own session → `isError` without asking.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/unit/ahp/sessionTools.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the five tools in the group as the spec §3 table says; track the caller's pending messages in the group as `Map<messageId, { chat; from; revision }>`. Archive with `chat/isArchivedChanged` and `session/isArchivedChanged` (both in 1.1.0; the spec says archiving a default chat SHOULD use the session action).

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/unit/ahp`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hosts/ahp/sessionToolGroup.ts src/hosts/ahp/sessions.ts src/hosts/ahp/turnFlow.ts test/unit/ahp/sessionTools.test.ts
git commit -m "feat(ahp): session tools to message, read, rename, archive and delete sessions"
```

---

### Task 7: Rules, docs and the full gate

**Files:**
- Modify: `AGENTS.md` (the AHP model-text rule, line 20), `CHANGELOG.md`, `README.md` (Settings → Agent host section)

- [ ] **Step 1: Edit `AGENTS.md`** line 20 to: "The only model text the hub writes on the AHP path is the descriptions of its own tool groups (Autopilot, Subagents, Sessions), the Autopilot nudge and the handoff framing line, all neutral. A new tool group's text follows the same rule."

- [ ] **Step 2: Add a `CHANGELOG.md` entry** under the unreleased heading: hub tool groups in Settings, nine session tools, queued messages, multiple chats. Add README lines for the ACP Hub section and the Sessions switch.

- [ ] **Step 3: Run the full gate**

Run: `npm run typecheck; npm run lint; npm test`
Expected: all pass. Then `git diff --stat <plan commit>..HEAD` (the commit that added this plan) lists no file under `src/hosts/http`, `src/engine/chat`, `src/adapters/providers` or their tests: the chat-completions path is untouched.

- [ ] **Step 4: Commit**

```bash
git add AGENTS.md CHANGELOG.md README.md
git commit -m "docs: hub tool groups and session tools"
```
