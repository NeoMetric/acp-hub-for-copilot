# AHP One Agent, Pickers and Autopilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Execution:** subagent-driven, per the user's standing preference.

**Goal:** The AHP path offers one "ACP Hub" agent with every model, Manual / Allow all permissions,
Interactive / Autopilot modes, a mid-chat agent switch with a text handoff, and runs every
registered agent (Antigravity and manifest agents included) with no code per agent and no client
knowledge in the server.

**Architecture:**
- The AHP host (`src/hosts/ahp`) owns the two pickers as session config, under names fixed per
  session: the client's reported names, or neutral ones. Each turn hands the run service a
  `TurnPolicy` that reads the chat's current values.
- The run service (`src/engine/agentRuns`) applies the policy: it sets the agent's own mode from
  registry data, answers permission requests itself under Allow all, and runs the Autopilot loop
  (a hidden `task_complete` hub tool and nudges) in its existing follow-up loop.
- The host switches agents by closing the chat's run and opening one on the new agent, with the
  earlier conversation as text on the first prompt.

**Tech Stack:** TypeScript (Node16, CommonJS), vitest, ACP over stdio, AHP 1.1.0 over WebSocket.

**Spec:** `docs/superpowers/specs/2026-12-02-ahp-one-agent-and-pickers-design.md`

## Global Constraints

- **Frozen files.** The chat-completions path must not change in any way. Never edit:
  - `src/engine/chat/**`, `src/engine/acp/**`;
  - `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/codexHome.ts`,
    `src/adapters/google.ts` (call its exports; do not edit it);
  - `src/core/adapter.ts`, `src/core/accounts.ts`, `src/core/presets.ts`;
  - the `/v1/chat/completions` code in `src/hosts/http`, and `src/hosts/http/server.ts`.

  `src/hosts/http/wire.ts` takes additive changes only. `src/composition/headless.ts` takes only
  AHP wiring. `test/unit/chatPathFrozen.test.ts` must pass unchanged after every task.
- **No cross imports.** AHP-path code (`src/hosts/ahp`, `src/engine/agentRuns`,
  `src/adapters/native`) imports nothing from `src/engine/chat` or `src/hosts/http/server.ts`, and
  the reverse holds. `test/unit/pathBoundary.test.ts` keeps its allow-list unchanged. Copy small
  helpers rather than share.
- **Client neutrality.** No `vscode`, `copilot` or VS Code conventions in server code. VS Code's
  picker names appear only in `src/hosts/vscode`.
- **Neutral levels.** Approval: `'manual' | 'allowAll'` (default `'manual'`). Mode:
  `'interactive' | 'autopilot'` (default `'interactive'`).
- **Neutral keys.** Without a client report the session config keys are `approval` (values
  `manual`, `allowAll`) and `agentMode` (values `interactive`, `autopilot`).
- **Autopilot limits.** At most `10` nudges per user turn. Nudged stop reasons: `end_turn`,
  `max_tokens`, `max_turn_requests`. Never nudged: `cancelled`, `refusal`, anything else.
- **Hub-written model text** is limited to three neutral texts: the `task_complete` description,
  the nudge, and the handoff framing line. No client names in any of them.
- **Everything under `~/.acp-hub`**; `/v1/runs` stays dormant; nothing builds on it.
- **Style.** Simple, obvious code; data over code; no per-agent `if` or `switch` for pickers or
  Autopilot.
- **Commits** end with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
  Stage explicit paths only, never `git add -A`.

## Review Focus

- **Two clients, two naming schemes.** A session created under one client's picker names keeps
  them after another client reports different names; its values still read. Pinned in Task 1.
- **No allow option under Allow all.** A permission request whose options hold no `allow_always`
  or `allow_once` goes to the user as under Manual, never auto-rejected and never left hanging.
  Pinned in Task 3.
- **`task_complete` through a tool catalog.** With Antigravity's tool search on, the call's name is
  known only after its first update. A call already shown must not be left as a running card.
  Pinned in Task 4.
- **Cancel during Autopilot.** Cancelling a turn while a nudge prompt runs ends the turn as
  cancelled, with no further nudge. Pinned in Task 4.
- **A switch to an agent that cannot open** (turned off, signed out): the turn fails with the
  agent's message, the old run stays closed, and the next turn opens cleanly. Pinned in Task 5.

---

### Task 1: Picker names and values in the AHP session

**Files:**
- Modify: `src/core/clientFolders.ts`, `src/hosts/http/wire.ts` (additive), `src/hosts/http/clientFoldersRoute.ts`
- Create: `src/hosts/ahp/pickers.ts`
- Modify: `src/hosts/ahp/sessions.ts`, `src/hosts/ahp/sessionStore.ts`
- Modify: `src/hosts/vscode/ahpHost.ts`
- Test: `test/unit/clientFolders.test.ts`, `test/unit/ahp/pickers.test.ts` (new), `test/unit/ahp/sessions.test.ts`, `test/unit/ahpHost.test.ts`

**Interfaces:**
- Produces (`src/core/clientFolders.ts`):
  - `interface PickerNames { readonly approval: { readonly key: string; readonly manual: string; readonly allowAll: string }; readonly mode: { readonly key: string; readonly interactive: string; readonly autopilot: string } }`
  - `function pickerNamesOf(value: unknown): PickerNames | undefined` — `undefined` unless every key and value is a non-empty string, the two keys differ, neither key is `folder`, and each idea's two values differ.
  - `ClientFolders.setPickers(clientId: string, pickers: PickerNames | undefined): void`; `ClientFolders.latestPickers(): PickerNames | undefined` (pickers of the most recent report that has some). `report(clientId, [])` also forgets the client's pickers.
- Produces (`src/hosts/http/wire.ts`): `ClientFoldersWire.pickers?: PickerNames` (same shape, declared in the wire file).
- Produces (`src/hosts/ahp/pickers.ts`):
  - re-exports `ApprovalLevel` and `AgentMode`, which are declared in a new `src/engine/agentRuns/turnPolicy.ts` (`type ApprovalLevel = 'manual' | 'allowAll'`; `type AgentMode = 'interactive' | 'autopilot'`; types only in this task) so the engine never imports the host.
  - `const NEUTRAL_PICKERS: PickerNames`
  - `function pickerProperties(names: PickerNames): SessionConfigSchema['properties']` — two string enums, `sessionMutable: true`, `chatMutable: true`, defaults `names.approval.manual` and `names.mode.interactive`.
  - `function approvalOf(names: PickerNames, chat: Record<string, unknown> | undefined, session: Record<string, unknown> | undefined): ApprovalLevel`
  - `function modeOf(names: PickerNames, chat: Record<string, unknown> | undefined, session: Record<string, unknown> | undefined): AgentMode`
- Produces (`Sessions`): `approvalOf(chat: string): ApprovalLevel`, `modeOf(chat: string): AgentMode` — read the chat's `config.values`, then the session's, then the default, through the session's stored names.
- Produces (`StoredSession`): `pickers?: PickerNames` (absent on old records means `NEUTRAL_PICKERS`).

- [ ] **Step 1: Write the failing tests**

`test/unit/ahp/pickers.test.ts`:
- `pickerProperties(NEUTRAL_PICKERS)` has keys `approval` and `agentMode`, enums `['manual', 'allowAll']` and `['interactive', 'autopilot']`, both `sessionMutable` and `chatMutable`.
- `approvalOf(NEUTRAL_PICKERS, { approval: 'allowAll' }, { approval: 'manual' })` is `'allowAll'` (chat wins).
- `approvalOf(NEUTRAL_PICKERS, {}, { approval: 'allowAll' })` is `'allowAll'` (session next).
- `approvalOf(NEUTRAL_PICKERS, { approval: 'yes please' }, undefined)` is `'manual'` (an unknown value never allows all).
- With names `{ approval: { key: 'autoApprove', manual: 'default', allowAll: 'autoApprove' }, mode: { key: 'mode', interactive: 'interactive', autopilot: 'autopilot' } }`, `modeOf(names, { mode: 'autopilot' }, undefined)` is `'autopilot'` and `approvalOf(names, { autoApprove: 'autoApprove' }, undefined)` is `'allowAll'`.

`test/unit/clientFolders.test.ts`: `pickerNamesOf` refuses a missing value, equal keys, key `folder`; `latestPickers()` returns the latest report's names and forgets them after `report(id, [])`.

`test/unit/ahp/sessions.test.ts`:
- `resolveSessionConfig` with no report offers `approval` and `agentMode`; with reported names offers those keys instead.
- `createSession` with `config: { approval: 'allowAll' }` stores `allowAll` in the session's values; an invalid value falls back to the default.
- **Two clients:** a session created after client A reports names keeps A's keys after client B reports others, and `sessions.approvalOf(chat)` still reads a `chat/configChanged` under A's key.
- A stored record without `pickers` restores with the neutral names.

`test/unit/ahpHost.test.ts`: the folder report the extension sends carries `pickers` with `autoApprove` (`default` / `autoApprove`) and `mode` (`interactive` / `autopilot`).

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/unit/ahp/pickers.test.ts test/unit/clientFolders.test.ts test/unit/ahp/sessions.test.ts test/unit/ahpHost.test.ts`
Expected: FAIL (missing exports and properties).

- [ ] **Step 3: Implement**

- `clientFoldersRoute.ts`: when the body has `pickers`, validate it with `pickerNamesOf`; invalid answers 400 `The pickers field is not valid.`; valid or absent calls `setPickers` after `report`.
- `sessions.ts`: `sessionConfigOf` stays for the folder; `resolveConfig` and `create` add `pickerProperties(names)` and their defaults, with `names = clientFolders.latestPickers() ?? NEUTRAL_PICKERS`. `create` copies the chosen picker values from `params.config` when the enum holds them. The entry keeps `names` and `persist` writes them; `restoreOne` reads them back.
- Labels and descriptions, neutral: approval title `Approvals`, labels `Manual` / `Allow all`, descriptions `Asks before tools run, when the agent asks` / `Runs every tool without asking`; mode title `Mode`, labels `Interactive` / `Autopilot`, descriptions `Works with you turn by turn` / `Keeps working until the task is done`.
- `ahpHost.ts`: add the VS Code names above to the `ClientFoldersWire` body it already sends.

- [ ] **Step 4: Run the tests to verify they pass**

Run: the Step 2 command. Expected: PASS. Then `npx vitest run test/unit/chatPathFrozen.test.ts test/unit/pathBoundary.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/clientFolders.ts src/hosts/http/wire.ts src/hosts/http/clientFoldersRoute.ts src/hosts/ahp/pickers.ts src/engine/agentRuns/turnPolicy.ts src/hosts/ahp/sessions.ts src/hosts/ahp/sessionStore.ts src/hosts/vscode/ahpHost.ts test/unit/clientFolders.test.ts test/unit/ahp/pickers.test.ts test/unit/ahp/sessions.test.ts test/unit/ahpHost.test.ts
git commit -m "feat(ahp): approval and mode pickers, named by the client or neutral"
```

---

### Task 2: One "ACP Hub" agent

**Files:**
- Modify: `src/hosts/ahp/rootState.ts`, `src/hosts/ahp/sessions.ts`, `src/hosts/ahp/turnFlow.ts`
- Test: `test/unit/ahp/sessions.test.ts`, `test/unit/ahp/turnFlow.test.ts`, a root-state test where the existing ones live (`test/unit/ahp/endpoint.test.ts` or a new `test/unit/ahp/rootState.test.ts`)

**Interfaces:**
- Produces: `const HUB_PROVIDER = 'hub'` in `src/hosts/ahp/rootState.ts`. `rootAgentsOf(runs)` returns exactly one `AgentInfo`: `{ provider: 'hub', displayName: 'ACP Hub', description: '', models }`, each model `{ id: model.id, name: '<prefix>/<model name>', provider: 'hub' }`, where `<prefix>` is the part of `model.id` before the first `/`.
- Session and chat `provider` is always `'hub'`.

- [ ] **Step 1: Write the failing tests**
- Root state with models `claude/sonnet` (`Sonnet`), `codex/gpt-6` (`GPT-6`), `claude-2/opus` (`Opus`) has one agent, `hub`, with names `claude/Sonnet`, `codex/GPT-6`, `claude-2/Opus` in that order.
- `createSession` with `provider: 'hub'` or with no provider succeeds; with `provider: 'claude'` fails with `-32002`.
- A stored session whose provider is `claude` restores with provider `hub` on the session, its summary and its chats.
- A turn with no `message.model` runs on the first model of `runs.models()`.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/unit/ahp`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement** the root agent, the provider check, the restore mapping (one assignment in `restoreOne`), and `open()` choosing `message.model?.id ?? this.runs.models()[0]?.id ?? ''`. Update existing tests that create sessions with `provider: 'mock'` to `'hub'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/unit/ahp test/unit/chatPathFrozen.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** — `feat(ahp): one ACP Hub agent with every model`

---

### Task 3: Turn policy: permissions from registry data and the hub

**Files:**
- Modify: `src/engine/agentRuns/turnPolicy.ts` (from Task 1), `src/engine/agentRuns/RunService.ts`
- Modify: `src/core/vendors.ts` (`RegistryAgent.sessionModes?`), `registry/agents.json`
- Modify: `src/hosts/ahp/turnFlow.ts`
- Test: `test/unit/engine/runService.test.ts`, `test/unit/ahp/turnFlow.test.ts`

**Interfaces:**
- Consumes: `ApprovalLevel`, `AgentMode` (Task 1); `Sessions.approvalOf(chat)`, `Sessions.modeOf(chat)` (Task 1).
- Produces (`turnPolicy.ts`): `interface TurnPolicy { approval(): ApprovalLevel; mode(): AgentMode }`; `const DEFAULT_POLICY: TurnPolicy` (manual, interactive).
- Produces (`RunService`): `begin(runId, input, emit, signal, policy?: TurnPolicy)` and `prompt(..., policy?: TurnPolicy)`. A run with a `parentId` and no policy gets one whose `approval()` reads the parent run's current turn policy (`'manual'` when none) and whose `mode()` is always `'interactive'`.
- Produces (`RegistryAgent`): `sessionModes?: { manual?: Record<string, string>; allowAll?: Record<string, string> }` — ACP config option id to value.

- [ ] **Step 1: Write the registry data**

The values were checked against the installed adapters before planning: Claude's adapter (0.94) offers a `mode` config option with `default` and `bypassPermissions`; Codex's offers `mode` with `read-only`, `workspace-write`, `agent` and `agent-full-access`; Antigravity's (1.5.3) offers `mode` with `default`, `accept-edits` and `plan`, and no allow-all.

```json
"claude": { "sessionModes": { "manual": { "mode": "default" }, "allowAll": { "mode": "bypassPermissions" } } }
"codex":  { "sessionModes": { "manual": { "mode": "workspace-write" }, "allowAll": { "mode": "agent-full-access" } } }
"google": { "sessionModes": { "manual": { "mode": "default" } } }
```

- [ ] **Step 2: Write the failing tests** (`runService.test.ts`, with a fake `AgentApi` that records `setConfigOption` calls and offers a `mode` option)
- First turn with `approval() === 'allowAll'` sets each `allowAll` option once before prompting; a second turn with the same level sets nothing; a turn after the level changed to `manual` sets the `manual` options.
- An option id the session does not offer, or a value it does not list, is skipped without a call, and the turn still runs.
- An agent with no `sessionModes` gets no `setConfigOption` call for any level.
- Under `allowAll`, a permission request with options `allow_once`, `allow_always`, `reject_once` is answered with `allow_always` and no `request` event is emitted; with only `allow_once`, it answers `allow_once`.
- **Review Focus:** under `allowAll`, a request whose options hold only `reject_once` is emitted as a `request` event, as under Manual.
- **Mid-turn change:** a policy that flips to `allowAll` between two permission requests in one turn forwards the first and answers the second itself.
- A child run (opened through the `task` tool) of a parent turn under `allowAll` auto-approves its own request.

`turnFlow.test.ts`: after `session/configChanged` with `{ approval: 'allowAll' }`, the mock agent's `permission` prompt completes with `allow_once` and no `chat/toolCallReady` is sent.

- [ ] **Step 3: Run them to verify they fail**

Run: `npx vitest run test/unit/engine/runService.test.ts test/unit/ahp/turnFlow.test.ts`
Expected: FAIL.

- [ ] **Step 4: Implement**
- `Turn` gains `policy: TurnPolicy`; `Run` gains `appliedApproval?: ApprovalLevel`.
- At the start of `runTurn`, when `run.appliedApproval !== policy.approval()`, apply `registryAgentOf(run.target.key)?.sessionModes?.[level]` option by option with `setConfigOption`, keep the returned config options, log a skip at `debug`, then set `appliedApproval`.
- `askPermission` checks `turn.policy.approval()` first.
- `TurnFlow.begin` passes `{ approval: () => this.sessions.approvalOf(chat), mode: () => this.sessions.modeOf(chat) }`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run test/unit/engine test/unit/ahp test/unit/chatPathFrozen.test.ts test/unit/pathBoundary.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit** — `feat(runs): Manual and Allow all on every agent, from registry data`

---

### Task 4: Autopilot

**Files:**
- Create: `src/engine/agentRuns/autopilot.ts`
- Modify: `src/engine/agentRuns/RunService.ts`, `src/hosts/http/wire.ts` (additive), `src/hosts/ahp/turns.ts`
- Test: `test/unit/agentRuns/autopilot.test.ts` (new), `test/unit/engine/runService.test.ts`, `test/unit/ahp/turns.test.ts`

**Interfaces:**
- Consumes: `TurnPolicy` (Task 3).
- Produces (`autopilot.ts`):
  - `const TASK_COMPLETE = 'task_complete'`; `const TASK_COMPLETE_TOOL: ToolDef` (input `{ summary?: string }`).
  - `const MAX_NUDGES = 10`; `const NUDGE_TEXT: string`; `const NUDGE_NOTICE = 'Autopilot: the task is not marked complete; continuing.'`
  - `function shouldNudge(state: { mode: AgentMode; isChild: boolean; completed: boolean; stopReason: string; nudges: number; toolCallsSinceNudge: number }): boolean` — true only when mode is `autopilot`, not a child, not completed, the stop reason is nudged, `nudges < MAX_NUDGES`, and (`nudges === 0` or `toolCallsSinceNudge > 0`).
- Produces (`wire.ts`): `RunEventWire` gains `{ type: 'notice'; text: string }`.
- Produces (`TurnTranslator`): a `notice` event becomes a `chat/responsePart` with `{ kind: 'systemNotification', content: text }`.

Exact text:
- `TASK_COMPLETE_TOOL.description`: `Call this once the whole task is done and verified, after a short text summary of what you did. Do not call it while steps remain, after an error you have not resolved, or with changes you have not checked.`
- `NUDGE_TEXT`: `The task is not marked complete yet. Do not repeat your previous answer; continue from where you stopped. If you were planning, start doing the work. Decide open questions yourself instead of asking, and work around errors. When the task is truly done, write a short summary and call task_complete.`

- [ ] **Step 1: Write the failing tests**

`autopilot.test.ts`: `shouldNudge` for each rule: interactive → false; child → false; completed → false; `cancelled` and `refusal` → false; `end_turn`, `max_tokens`, `max_turn_requests` → true on the first stop; `nudges: 10` → false; `nudges: 1, toolCallsSinceNudge: 0` → false; `nudges: 1, toolCallsSinceNudge: 2` → true.

`runService.test.ts` (fake agent scripted per prompt):
- Every run offers `task_complete` among its hub tools, also at the depth limit.
- Autopilot: a first prompt ending `end_turn` without the tool gets one more prompt whose text is `NUDGE_TEXT`, and a `notice` event with `NUDGE_NOTICE` precedes it; the run log records the nudge as a prompt.
- A prompt that calls `task_complete` ends the turn with no nudge; the call's updates are not emitted.
- An answer to a nudge with no tool calls ends the turn.
- An agent that calls a tool on every answer is nudged exactly 10 times, then the turn ends.
- Interactive: no nudge, and a `task_complete` call is hidden and ends nothing early.
- A child run in Autopilot's parent is never nudged.
- **Review Focus:** cancelling the turn while a nudge prompt runs ends it with stop reason `cancelled` and sends no further prompt.
- **Review Focus:** a catalog call whose first update was emitted before it was known as `task_complete` keeps being emitted, so its card completes; one known from its first update is hidden throughout.

`turns.test.ts`: a `notice` event adds a `systemNotification` response part.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/unit/agentRuns/autopilot.test.ts test/unit/engine/runService.test.ts test/unit/ahp/turns.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**
- `create` adds `TASK_COMPLETE_TOOL` to the hub tools at every depth; `callSubagentTool` answers `task_complete` itself (`turn.completed = true`, result text `Marked complete.`) before the subagent branch.
- `Turn` gains `completed`, `nudges`, `toolCalls` (count of `tool_call` updates), and `shown: Set<string>`; `pushUpdate` drops an update whose `hubTool` is `task_complete` unless its id is in `shown`, and adds every emitted tool call id to `shown`.
- The follow-up loop in `runTurn`: after `subagents.nextNotice` returns nothing, call `shouldNudge`; if true, push the notice, record and send the nudge, count it and continue the loop; otherwise end.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/unit/agentRuns test/unit/engine test/unit/ahp test/unit/chatPathFrozen.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** — `feat(runs): Autopilot, the hub's own loop for every agent`

---

### Task 5: Switching agents mid-chat with a handoff

**Files:**
- Create: `src/engine/agentRuns/handoffOptions.ts`, `src/hosts/ahp/handoff.ts`
- Modify: `src/engine/agentRuns/RunService.ts`, `src/hosts/ahp/sessionStore.ts`, `src/hosts/ahp/turnFlow.ts`, `src/composition/headless.ts` (AHP wiring only), `src/ui/controlPage.ts` (one description)
- Test: `test/unit/ahp/handoff.test.ts` (new), `test/unit/ahp/turnFlow.test.ts`, `test/unit/engine/runService.test.ts`

**Interfaces:**
- Consumes: `HUB_PROVIDER` and the default-model rule (Task 2).
- Produces (`handoffOptions.ts`): `interface HandoffOptions { readonly detail: 'compact' | 'full'; readonly maxCharacters: number; readonly maxToolResultCharacters: number }`; `const DEFAULT_HANDOFF_OPTIONS` (`full`, `40000`, `4000`); `function readHandoffOptions(get: (key: string) => unknown): HandoffOptions` reading `resume.transcriptDetail`, `resume.transcriptMaxCharacters`, `resume.transcriptMaxToolResultCharacters` with the same rules as the chat path (copied, not imported).
- Produces (`RunService`): `RunServiceDeps.handoffOptions?(): HandoffOptions`; `RunService.handoffOptions(): HandoffOptions`; `RunService.agentKeyOf(model: string, account?: string): string | undefined`.
- Produces (`StoredRun`): `agent?: string` (the run target's key).
- Produces (`handoff.ts`): `function handoffOf(turns: readonly Turn[], options: HandoffOptions): string | undefined` over the chat's finished AHP turns; `undefined` when there is nothing to say.

Format (mirrors the chat path): entries `User: <text>` and `Assistant: <markdown text>`; in `full`, each tool call adds `[tool call <name>: <input JSON>]` and its result `[tool result: <text>]`; in `compact`, `[called tools: a, b]` and `[tool results omitted]`, entries kept newest first up to `maxCharacters`, an entry that does not fit keeping its end with a leading `…`. Framing line: `The conversation so far in this chat, held with another assistant (oldest first):`, then the entries inside `<conversation_so_far>` … `</conversation_so_far>`.

- [ ] **Step 1: Write the failing tests**

`handoff.test.ts`: full mode keeps tool inputs and results unclipped; compact names tools, omits results and drops the oldest entries past `maxCharacters`; no turns gives `undefined`; `readHandoffOptions` falls back on a missing or non-positive number and on an unknown detail.

`turnFlow.test.ts` (harness with two mock agents, `mock` and `other`):
- A turn on `mock/mock-1`, then a turn on `other/mock-1`: the first run is closed, a new run is opened on `other` with no resume, and its first prompt starts with the framing line and holds the first turn's text.
- A third turn on `other/mock-1` sends no handoff.
- A same-agent model change (`mock/mock-1` → `mock/mock-2`) keeps the run and sends no handoff.
- A stored run without `agent` is treated as matching.
- **Review Focus:** a switch to a turned-off agent fails the turn with the agent's message; the chat's stored run is cleared; a later turn on `mock/mock-1` opens a fresh run with the handoff.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/unit/ahp/handoff.test.ts test/unit/ahp/turnFlow.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**
- `TurnFlow.begin`: when the stored run has an `agent` and `runs.agentKeyOf(message.model.id)` differs, close the old run, clear the chat's stored run, and open a fresh one with no resume; prepend the handoff text block (from the chat's turns before this one) to the first prompt. `open()` records `agent` in `setRun`.
- `headless.ts`: `handoffOptions: () => readHandoffOptions(key => host.settings.get(key))`.
- `controlPage.ts`: the "Restored chat detail" description becomes `How an earlier chat is restored when it has no saved agent session, or when a chat switches to another agent.`

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/unit/ahp test/unit/engine test/unit/chatPathFrozen.test.ts test/unit/pathBoundary.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** — `feat(ahp): switch agents mid-chat with the earlier conversation`

---

### Task 6: Every agent on the AHP path

**Files:**
- Create: `src/adapters/native/google.ts`
- Modify: `src/adapters/native/index.ts`
- Test: `test/unit/native/profiles.test.ts`, `test/unit/agentRuns/nativeAgents.test.ts`

**Interfaces:**
- Produces: `googleNativeHooks: Pick<AgentAdapter, 'launch' | 'mergeConfig' | 'sessionParams'>`. `nativeAdapterOf(adapter)` never returns `undefined`: an agent with no profile keeps its own `launch`, `mergeConfig` and `sessionParams`, wrapped with the account environment as the profiles are, with `defaultSessionMode` unset and `disableBuiltInTools` returning `false`.

- [ ] **Step 1: Write the failing tests**
- Google profile launch with settings `{ useAgentBuiltInTools: false, replaceSystemPrompt: true }` returns args with no `--agent=` and writes no custom agent file (point `GEMINI_HOME` at a temp folder and assert it stays empty).
- Google profile `sessionParams({ systemPromptAppend: 'P', disableBuiltInTools: true, ... })` is `{ _meta: { antigravity: { systemPrompt: { append: 'P' } } } }`; with no prompt it is `{}`.
- A manifest adapter (`manifestToAdapter` of a small entry) gets a native adapter whose launch matches its own and whose `disableBuiltInTools()` is `false`.
- `NativeAgents.agentOf('google')` returns an agent.
- The chat-path `googleAdapter.launch` output for the same settings is unchanged (still names the custom agent).

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run test/unit/native/profiles.test.ts test/unit/agentRuns/nativeAgents.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** the profile by calling `googleLaunchSpec(ctx with those two settings forced, process.env, process.platform)` and `googleAdapter.mergeConfig`; add `google` to `HOOKS`; fall back to the adapter's own hooks for any other id.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/unit/native test/unit/agentRuns test/unit/googleCli.test.ts test/unit/chatPathFrozen.test.ts`. Expected: PASS (`googleCli` AgyInstaller is a known flake; rerun once).

- [ ] **Step 5: Commit** — `feat(native): Antigravity and every manifest agent on the AHP path`

---

### Task 7: Neutrality guard, client-free end-to-end test, rules files

**Files:**
- Modify: `test/unit/pathBoundary.test.ts`
- Create: `test/unit/ahp/anyClient.test.ts`
- Modify: `AGENTS.md`, `.github/copilot-instructions.md`

**Interfaces:**
- Consumes: everything above, through the AHP endpoint only.

- [ ] **Step 1: Write the tests**
- `pathBoundary.test.ts`: a new case reads every `.ts` file under `src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native` and fails on `/vscode|copilot/i`, after removing the text `@microsoft/agent-host-protocol`.
- `anyClient.test.ts`, as a bare AHP client against the server harness with the mock agent and no folder report:
  - `resolveSessionConfig` offers `approval` and `agentMode`;
  - after `session/configChanged` `{ approval: 'allowAll', agentMode: 'autopilot' }`, a `permission` prompt is approved without a `chat/toolCallReady`, a `systemNotification` with `Autopilot:` appears, and the turn completes;
  - an `emit:[{"call":{"name":"task_complete","arguments":{"summary":"done"}}}]` prompt completes with no `systemNotification` and no tool call part named `task_complete`.

- [ ] **Step 2: Run them**

Run: `npx vitest run test/unit/pathBoundary.test.ts test/unit/ahp/anyClient.test.ts`
Expected: PASS (both pin behaviour already built; a failure here is a real defect to fix in the owning file).

- [ ] **Step 3: Rules files.** Under "Two paths, kept apart" in `AGENTS.md`, and the matching place in `.github/copilot-instructions.md`, add:
  - an agent's AHP permission behaviour is data in `registry/agents.json` (`sessionModes`), never code per agent; Autopilot is the hub's own loop, the same for every agent;
  - the only model text the hub writes on the AHP path is the `task_complete` description, the Autopilot nudge and the handoff framing line, all neutral.

- [ ] **Step 4: Commit** — `test: keep the AHP path client-free and prove it end to end`

---

### Task 8: Live check (controller, with the user)

- [ ] Build `npm run package:native` and install into the test env as before (see the previous plan's Task 7 for the commands and safety rules).
- [ ] With the user: one ACP Hub agent lists every model as `prefix/Name`; Codex in Manual runs without Guardian Review; Allow all runs without prompts on Claude, Codex and Antigravity; Autopilot keeps each of them going on a multi-step task and stops at `task_complete`; a Claude → Codex switch mid-chat knows the earlier conversation; Antigravity answers with `AGENTS.md` loaded; plus the previous plan's remaining checks (Codex child chat, reload keeps history, Copilot through chat-completions unchanged).
- [ ] Add a "Live check" section to the spec with the results; commit `docs: AHP one agent and pickers live check`.
