# Usage Tool Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give agents on both the chat-completions and AHP paths a `usage` tool that returns every enabled account's plan-limit windows in one call, so a model can pick a model or account with room left.

**Architecture:** A neutral reader in `src/engine/usage/planUsage.ts` turns the existing usage stores into a snapshot and starts cheap background refreshes. Composition builds it once and hands it to both paths. The AHP path offers it as a switchable hub tool group "Usage"; the chat-completions path keeps its own copy of the tool, behind the chat-completions setting `usageTool`, answered in the server and kept outside the client's tool set.

**Tech Stack:** TypeScript, Node, vitest (`npm test`), `tsc` (`npm run typecheck`), eslint (`npm run lint`).

**Spec:** `docs/superpowers/specs/2026-12-04-usage-tool-design.md`

## Global Constraints

- `AGENTS.md` rules hold: the paths stay apart (`test/unit/pathBoundary.test.ts`); the server stays client-neutral; the AHP path reads no agent or common setting.
- `src/engine/usage/planUsage.ts` imports nothing from `src/engine/chat`, `src/engine/agentRuns`, `src/hosts/ahp` or `src/adapters/native`.
- With `usageTool` off (or no `readUsage` dep), the chat-completions path is byte-for-byte as today: same tools registered, same `updateTools` lists, same session prompt and prompt hash.
- The tool never awaits a refresh and never starts an agent process.
- The answer carries no `extraWindows`, `lastModelCall`, `cacheMisses`, keys or tokens.
- Tool name `usage`. Group id `usage`, label `Usage`, switchable (`required: false`).
- Description text, identical on both paths (copied, not shared): `Reports the plan limits of every account the hub serves: for each account, how much of each limit window is used and when it resets. Use it to choose a model or account with room left. Accounts without plan limits say so. Pass accounts to report only those account ids.`
- Input schema, identical on both paths: `{ type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' }, description: 'Account ids to report; every account when left out.' } } }`; `readOnly: true`.
- Freshness: `PLAN_USAGE_FRESH_MS = 60_000`, defined in `planUsage.ts` (not imported from `engine/chat`).
- The working tree holds the owner's uncommitted work (`CHANGELOG.md`, `src/hosts/ahp/sessions.ts`, `src/hosts/ahp/turnFlow.ts`, `src/hosts/ahp/clientExecutions.ts`, two AHP tests). Never stage or revert those; commit only the files each task names with `git add -- <paths>`.

## Review Focus

1. **A client that sends its own `usage` tool on chat completions**: the client's tool must win, both in the list sent to the bridge and in `executeTool` (the call goes to the client). Test added in Task 4.
2. **A title request (no client tools) on chat completions with `usageTool` on**: no tool registered, `systemPromptAppend` undefined, as today. Test added in Task 4.
3. **The setting flipped while a chat is open**: no reopen, no saved-session invalidation; `openedTools` and `toolsHash` see only client tools. Test added in Task 4.
4. **An agent account that has never run since the hub started**: the tool returns `status: "idle"` immediately and no process starts. Test added in Task 5.
5. **Malformed input** (`accounts` not an array, or holding non-strings): an error result (`isError: true`) naming the problem, on both paths, not a throw that kills the call. Tests added in Tasks 2 and 3.

---

### Task 1: The shared reader

**Files:**
- Create: `src/engine/usage/planUsage.ts`
- Test: `test/unit/planUsage.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const PLAN_USAGE_FRESH_MS = 60_000;
  /** Structurally matches UsageState; declared here so this module imports nothing from a path. */
  export interface PlanUsageState {
  	readonly status: 'unsupported' | 'idle' | 'loading' | 'ok' | 'unavailable' | 'error';
  	readonly reading?: { readonly windows: readonly UsageWindow[]; readonly note?: string };
  	readonly error?: string;
  	readonly fetchedAt?: number;
  	readonly signedIn?: boolean;
  }
  export interface PlanUsageAccount {
  	readonly id: string;
  	readonly name: string;
  	readonly kind: 'agent' | 'provider';
  	state(): PlanUsageState;
  	/** Whether a refresh is cheap right now: never starts a process, never an onDemandOnly source. */
  	canRefresh(): boolean;
  	refresh(): Promise<void>;
  }
  export type PlanUsageStatus = PlanUsageState['status'] | 'signedOut' | 'unknown';
  export interface PlanUsageEntry {
  	readonly account: string;
  	readonly name?: string;
  	readonly kind?: 'agent' | 'provider';
  	readonly status: PlanUsageStatus;
  	readonly windows: readonly UsageWindow[];
  	readonly note?: string;
  	readonly error?: string;
  	readonly ageSeconds?: number;
  }
  export interface PlanUsageDeps { accounts(): readonly PlanUsageAccount[]; log: Log; now?(): number }
  export class PlanUsage {
  	constructor(deps: PlanUsageDeps);
  	read(only?: readonly string[]): PlanUsageEntry[];
  }
  ```
  `UsageWindow` from `src/core/adapter`, `Log` from `src/core/logging`.

- [ ] **Step 1: Write the failing tests** in `test/unit/planUsage.test.ts`, with a fake `PlanUsageAccount` (`refresh` a `vi.fn` returning a never-settling promise) and `now: () => 1_000_000`:
  - `lists every account in order with windows, note and age`: `ok` state with `fetchedAt: 990_000` → `{ account, name, kind, status: 'ok', windows, note, ageSeconds: 10 }`.
  - `never carries cache figures`: a state object that also has `extraWindows`, `lastModelCall` and `cacheMisses` → `Object.keys(entry)` contains none of them.
  - `reports signedOut when the last read proved the account signed out`: `{ status: 'error', error: 'x', signedIn: false }` → `status: 'signedOut'`.
  - `reports idle with no windows for an account never read`: `{ status: 'idle' }` → `{ status: 'idle', windows: [] }` with no `ageSeconds`.
  - `returns without waiting for a refresh, and starts one only for a stale or missing reading it may refresh`: fresh (`fetchedAt: 950_000`), stale (`fetchedAt: 900_000`), missing, and stale with `canRefresh() === false` → `read()` returns synchronously; `refresh` called once each for stale and missing only.
  - `does not start a second refresh while one is loading`: `{ status: 'loading' }` → `refresh` not called.
  - `filters to the given ids and reports an unknown id`: `read(['b', 'nope'])` → `[b's entry, { account: 'nope', status: 'unknown', windows: [] }]`.
  - `logs a refresh that fails, never throws`: `refresh` rejects → `read()` returns; `log` called with level `'warn'` after a tick.

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run test/unit/planUsage.test.ts`
  Expected: FAIL, module not found.

- [ ] **Step 3: Implement `PlanUsage` in `src/engine/usage/planUsage.ts`**
  `read` maps `accounts()` (or the filter, in the order given) to entries. Status: `signedIn === false` → `signedOut`, else `state.status`. `ageSeconds = Math.floor((now - fetchedAt) / 1000)` when `fetchedAt` is set. A refresh starts when `status !== 'loading'`, `canRefresh()`, and `fetchedAt` is missing or older than `PLAN_USAGE_FRESH_MS`; its rejection is caught and logged `warn` with the account id.

- [ ] **Step 4: Run the tests**
  Run: `npx vitest run test/unit/planUsage.test.ts test/unit/pathBoundary.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add -- src/engine/usage/planUsage.ts test/unit/planUsage.test.ts
  git commit -m "feat(usage): a plan-usage reader both paths can share"
  ```

### Task 2: The AHP Usage group

**Files:**
- Create: `src/engine/agentRuns/usageToolGroup.ts`
- Test: `test/unit/engine/usageToolGroup.test.ts`
- Modify: `test/unit/engine/runService.test.ts` (one test near the other hub-group tests, ~line 1140)

**Interfaces:**
- Consumes: `PlanUsageEntry` (Task 1, type only); `HubToolGroup` from `./hubToolGroups`.
- Produces:
  ```ts
  export const USAGE_TOOL = 'usage';
  export function usageToolGroup(read: (only?: readonly string[]) => readonly PlanUsageEntry[]): HubToolGroup;
  ```
  Group: `id: 'usage'`, `label: 'Usage'`, `required: false`, `names: [USAGE_TOOL]`, `toolsFor: () => [definition]` at every depth.

- [ ] **Step 1: Write the failing tests** in `usageToolGroup.test.ts`:
  - `offers the usage tool at every depth`: `toolsFor` with depth 0 and depth 3 → one tool named `usage`, `readOnly: true`, description and schema equal to the Global Constraints text.
  - `answers with the reader's entries as JSON`: `call('usage', {}, call)` → `content[0].text` parses to the reader's array; `read` called with `undefined`.
  - `passes the accounts filter through`: input `{ accounts: ['a'] }` → `read` called with `['a']`.
  - `refuses malformed accounts with an error result`: `{ accounts: 'a' }` and `{ accounts: [1] }` → `isError: true`, `read` not called.

  In `runService.test.ts`:
  - `offers the Usage group to a run and leaves it out once switched off`: register `usageToolGroup(() => [])` on a `scripted('mock', [MODE_OPTION], { hubGroupsOff: () => off })` service; first run's bridge tools include `usage`; with `off = ['usage']` the next run's don't; Autopilot and Subagents tools come first in both.

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run test/unit/engine/usageToolGroup.test.ts test/unit/engine/runService.test.ts -t "usage|Usage"`
  Expected: FAIL, module not found.

- [ ] **Step 3: Implement `usageToolGroup`** with the definition from Global Constraints; the result is `{ content: [{ type: 'text', text: JSON.stringify(entries) }] }`.

- [ ] **Step 4: Run the tests**
  Run: `npx vitest run test/unit/engine/usageToolGroup.test.ts test/unit/engine/runService.test.ts test/unit/engine/hubToolGroups.test.ts test/unit/pathBoundary.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add -- src/engine/agentRuns/usageToolGroup.ts test/unit/engine/usageToolGroup.test.ts test/unit/engine/runService.test.ts
  git commit -m "feat(ahp): a switchable Usage hub tool group"
  ```

### Task 3: The chat-completions tool and its setting

**Files:**
- Create: `src/engine/chat/usageTool.ts`
- Modify: `registry/agents.json` (`commonSettings`, after `dumpRequests`)
- Modify: `test/unit/adapters/claude.test.ts:42`, `test/unit/adapters/codex.test.ts:49`, and any other test that lists every setting key (find with `npx vitest run` after the registry change)
- Test: `test/unit/engine/usageTool.test.ts`

**Interfaces:**
- Consumes: `PlanUsageEntry` (Task 1, type only).
- Produces:
  ```ts
  export const CHAT_USAGE_TOOL = 'usage';
  export const chatUsageToolDef: ToolDef;
  export function answerUsage(read: (only?: readonly string[]) => readonly PlanUsageEntry[], input: unknown): ToolResult;
  ```
  Registry entry: `{ "key": "usageTool", "type": "boolean", "label": "Usage tool", "description": "Give the agent a tool that reports the plan limits of every account, so it can pick a model or account with room left.", "default": true }`.

- [ ] **Step 1: Write the failing tests** in `usageTool.test.ts`: the same four cases as Task 2's group tests, against `chatUsageToolDef` and `answerUsage` (definition text and schema equal to Global Constraints; JSON answer; filter passed through; malformed `accounts` → `isError: true`, `read` not called).

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run test/unit/engine/usageTool.test.ts`
  Expected: FAIL, module not found.

- [ ] **Step 3: Implement `src/engine/chat/usageTool.ts`** (its own copy; it does not import `usageToolGroup`), and add the registry entry.

- [ ] **Step 4: Update the setting-key lists** in the adapter tests to include `'usageTool'` after `'dumpRequests'`.

- [ ] **Step 5: Run the tests**
  Run: `npx vitest run test/unit/engine/usageTool.test.ts test/unit/adapters test/unit/vendors.test.ts test/unit/pathBoundary.test.ts`
  Expected: PASS.

- [ ] **Step 6: Commit**
  ```bash
  git add -- src/engine/chat/usageTool.ts registry/agents.json test/unit/engine/usageTool.test.ts test/unit/adapters
  git commit -m "feat(chat): the usage tool and its usageTool setting"
  ```

### Task 4: Wire the tool into `ChatService`

**Files:**
- Modify: `src/engine/chat/ChatService.ts` (`ChatServiceDeps` ~49-78, `createChatSession` ~716-805, `applyTools` ~1026, `executeTool` ~1050; a new getter near `openSessions` ~166)
- Modify: `src/engine/chat/types.ts:138` (`ChatSession`)
- Test: `test/unit/engine/chatService.test.ts`

**Interfaces:**
- Consumes: `CHAT_USAGE_TOOL`, `chatUsageToolDef`, `answerUsage` (Task 3).
- Produces:
  - `ChatServiceDeps.readUsage?(only?: readonly string[]): readonly PlanUsageEntry[]`
  - `ChatService.get isRunning(): boolean`: whether its agent process is running (`this.processes.anyRunning()`), read only; used by Task 5.
  - `ChatSession.usageAllowed: boolean` (fixed when the session opens: `readUsage` present, `settings.usageTool !== false`, at least one client tool) and `ChatSession.usageTool: boolean` (`usageAllowed` and no client tool named `usage`, recomputed in `applyTools`).

- [ ] **Step 1: Write the failing tests** in `chatService.test.ts`, capturing `registerSession` and `updateTools` with `vi.fn` and passing `readUsage: vi.fn(() => [{ account: 'a', status: 'ok', windows: [] }])`. A request with one client tool `{ name: 'read_file', description: 'd', inputSchema: {} }`:
  - `offers the usage tool beside the client's tools when the setting is on`: registered names are `['read_file', 'usage']`; the `updateTools` lists end in `usage`.
  - `registers exactly the client's tools with the setting off`: settings `{ usageTool: false }` → registered `['read_file']`; each `updateTools` list equals the request's tools.
  - `registers exactly the client's tools without a reader`: no `readUsage` dep → `['read_file']`.
  - `offers no tool to a request with no client tools`: `request('chat-title')` (tools `[]`) → registered `[]`; `createSession` called with `systemPromptAppend: undefined`.
  - `lets a client tool named usage win`: client tools `[read_file, usage]` → registered names `['read_file', 'usage']` (one `usage`, the client's definition); calling the captured execute callback with `'usage'` does not call `readUsage`.
  - `answers a usage call in the server`: call the execute callback captured from `registerSession` with `('usage', {}, signal)` → result text parses to `readUsage`'s entries, and the call is not handed over (the result is defined even with no turn running).
  - `keeps the tool out of the tool comparison`: two requests on one chat with the same client tools and the setting on → `createSession` called once (no reopen).

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run test/unit/engine/chatService.test.ts`
  Expected: the new tests FAIL; the others PASS.

- [ ] **Step 3: Implement**
  - In `createChatSession`, register `withHubTools(session flags, tools)` on the bridge; `toolCount`, `openedTools`, `hasPrompt`, `toolsHash`, `systemPromptAppend` and the reuse checks keep using the client `tools`.
  - In `applyTools`, after the `tools.length === 0` return, recompute `usageTool` and pass the appended list to `updateTools`; the `toolsDiffer` / `openedTools` / `toolsHash` lines keep the client list.
  - In `executeTool`, when the session's `usageTool` is set and `name === CHAT_USAGE_TOOL`, log the call at `debug` and return `answerUsage(this.deps.readUsage, input)` instead of handing it over.
  - Builder checks: with `toolPresentation: 'catalog'`, the bridge's catalog calls `execute` with the tool's own name; the ACP `tool_call` update for the hub's call only counts `turn.toolCalls` (`turns.ts:174`) and reaches no client.

- [ ] **Step 4: Run the tests**
  Run: `npx vitest run test/unit/engine test/unit/pathBoundary.test.ts`
  Expected: PASS, with every existing chat-completions test unchanged.

- [ ] **Step 5: Commit**
  ```bash
  git add -- src/engine/chat/ChatService.ts src/engine/chat/types.ts test/unit/engine/chatService.test.ts
  git commit -m "feat(chat): answer the usage tool in the server, outside the client's tool set"
  ```

### Task 5: Composition

**Files:**
- Modify: `src/composition/headless.ts` (after `providerControl` and `control` exist; `ChatService` construction ~306; `runs` ~515; the returned object)
- Test: `test/unit/engine/headlessWiring.test.ts`

**Interfaces:**
- Consumes: `PlanUsage`, `PlanUsageAccount` (Task 1); `usageToolGroup` (Task 2); `ChatServiceDeps.readUsage`, `ChatService.isRunning` (Task 4).
- Produces: `HeadlessGateways.planUsage: PlanUsage` (for tests and any later caller).

Account list, read on every call, in `prefixOwners()` order:
- an agent owner whose adapter is in `adapters` and `isServing(adapter, host.settings)`: `state: () => control.usage(id)`, `canRefresh: () => !!adapter.usage && !adapter.usage.onDemandOnly && services.get(id)?.isRunning === true`, `refresh: () => control.refreshUsage(id, false)`;
- a provider owner with `directory.isEnabled(id)`: `state: () => providerControl.meters(id)`, `canRefresh: () => true`, `refresh: () => providerControl.refreshMeters(id, false)`;
- `name` is the owner's `displayName`, `id` its `key`.

- [ ] **Step 1: Write the failing tests** in `headlessWiring.test.ts`, using `gateway('normal', usage)` with a `usage` source whose `read` is a `vi.fn`:
  - `reports an agent that has not run as idle and starts no process`: `composition.planUsage.read()` → `[{ account: 'mock', kind: 'agent', status: 'idle', windows: [] }]`; after 50 ms `read` was not called and `composition.serviceOf('mock')?.isRunning` is `false`.
  - `refreshes a running agent's stale reading`: run one chat turn through `serviceOf('mock')`, wait for the post-turn read to settle, then `planUsage.read()` → entry `status: 'ok'`.
  - `leaves out a disabled account`: config with `acpHub.agents.mock.enabled: false` → `read()` is `[]`.
  - `gives runs the Usage group`: `composition.runs.hubGroups.list().map(g => g.id)` contains `'usage'` after `'autopilot'` and `'subagents'`.

- [ ] **Step 2: Run to see them fail**
  Run: `npx vitest run test/unit/engine/headlessWiring.test.ts`
  Expected: the new tests FAIL.

- [ ] **Step 3: Implement** the account list above, `const planUsage = new PlanUsage({ accounts, log })`, `readUsage: only => planUsage.read(only)` in each `ChatService`'s deps, and `runs.hubGroups.register(usageToolGroup(only => planUsage.read(only)))` right after `runs` is built. Add `planUsage` to `HeadlessGateways` and the returned object.

- [ ] **Step 4: Run the full checks**
  Run: `npm run typecheck; npm run lint; npm test`
  Expected: all PASS. A failure in a test that covers the owner's uncommitted files is reported, not fixed; those files are not edited.

- [ ] **Step 5: Commit**
  ```bash
  git add -- src/composition/headless.ts test/unit/engine/headlessWiring.test.ts
  git commit -m "feat: hand the plan-usage reader to both paths"
  ```

### Task 6: `AGENTS.md`, README and changelog

**Files:**
- Modify: `AGENTS.md:10`, `AGENTS.md:20`
- Modify: `README.md:127`
- Modify: `CHANGELOG.md` (holds the owner's uncommitted edits)

- [ ] **Step 1: `AGENTS.md:10`**, append after "…not even as a side effect of shared code.": ` The one exception is the hub's usage tool, behind the chat-completions setting usageTool, with neutral text; no other hub tool is added to this path.`

- [ ] **Step 2: `AGENTS.md:20`**: `(Autopilot, Subagents, Sessions)` → `(Autopilot, Subagents, Sessions, Usage)`, and add as a new rule under "Two paths, kept apart": `- Plan-limit readings are account state and are shared by both paths through src/engine/usage, which imports neither path.`

- [ ] **Step 3: `README.md:127`**: in the ACP Hub sentence, name **Usage** (a tool reporting every account's plan limits) beside Sessions as switchable per account; in the Chat completions part, name the **Usage tool** setting.

- [ ] **Step 4: `CHANGELOG.md`**: run `git diff -- CHANGELOG.md` first. Add one line under the unreleased section: agents on both paths can call a `usage` tool to see every account's plan limits (switchable per account on the agent host; the Usage tool setting on chat completions). Do **not** commit `CHANGELOG.md` if it holds the owner's other edits; leave it modified and say so in the hand-off.

- [ ] **Step 5: Commit**
  ```bash
  git add -- AGENTS.md README.md
  git commit -m "docs: the usage tool on both paths"
  ```
