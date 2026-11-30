# Agent Runs, plan 2 of 6: Agent Runs API core (server)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server can start a run on an agent with a tool preset, stream everything the agent
does over SSE, ask the client for permissions and client-tool results mid-turn, cancel, and replay a
run's stored events. It is proven against the mock agent and the Claude adapter's preset
translation.

**Architecture:** A new use case, `RunService` (`src/engine/agentRuns/`), sits beside `ChatService`.
- It takes the agent's `AgentApi` from the agent's existing `ChatService`, registers the run's
  client tools on the existing MCP bridge, and opens its own ACP session.
- It forwards the session's updates, permission requests and bridge tool calls as neutral
  `RunEventWire` events.
- New HTTP routes in `src/hosts/http/runsRoute.ts` expose it, and the composition wires it.
- `ChatService` and `/v1/chat/completions` behave exactly as before.

**Tech Stack:** TypeScript (strict), Node 20+ `http`, vitest, the existing ACP client
(`src/engine/acp/agentClient.ts`), the MCP bridge (`src/engine/mcp/bridge.ts`), and the mock agent
`test/fixtures/mock-acp-agent.cjs`.

**Spec:** [docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md](../specs/2026-11-30-native-agent-sessions-design.md).
This plan covers the "Agent Runs API protocol", the built-in "Tool presets", "Permissions and
approvals" (server side) and "History" (server side) sections.

**Deferred to later plans:**
- cross-agent model switch: plan 3;
- `edit` events: plan 4;
- `subagent` events and the hub subagent tool: plan 5;
- user presets, per-preset process lanes, and Codex and Antigravity tool groups: plan 6.

## Global Constraints

- **The server stays client-neutral.** `src/engine/agentRuns/**`, `src/hosts/http/runsRoute.ts`, the
  new parts of `src/hosts/http/wire.ts` and `src/core/presets.ts` must not contain any of these:
  - a VS Code or Copilot name;
  - a VS Code tool name;
  - text written for the model.

  The server never interprets a client tool's name. It reads only the neutral `category` and
  `liveExecute`.
- **`src/core` names no agent** (`test/unit/noAgentBranching.test.ts`). Agent-specific tool lists live
  in `src/adapters/*`.
- **The existing chat route is unchanged:**
  - Permission requests on sessions without a run handler are still auto-approved.
  - When `builtInTools` is absent, adapters behave exactly as today.
  - `replaceSystemPrompt` still applies to chat sessions.
  - All existing tests pass unmodified.
- `API_VERSION` goes from 5 to **6**.
- Run ids come from `crypto.randomUUID()`. Request ids inside a run are `${runId}:${n}`.
- Routes: `POST /v1/runs`, `GET /v1/runs/options`, `POST /v1/runs/{id}/prompt` (SSE),
  `POST /v1/runs/{id}/replies`, `POST /v1/runs/{id}/cancel`, `GET /v1/runs/{id}`. All of them need
  the bearer token, like every other `/v1` route.
- Built-in preset ids: `agent-tools` and `client-tools`.
- Agent-tools preset contents:
  - every tool group of the agent except category `execute`;
  - also except category `subagent` when the adapter's `nativeSubagents` is not `true`;
  - client tools whose category one of those enabled groups already covers are dropped. Client
    `execute` and `other` tools are always kept (`other` is the catch-all, so no group covers it).
- Client-tools preset contents: no built-in groups, and every client tool is offered.
- Commands:
  - targeted: `npx vitest run <file>`;
  - full gate: `npm run typecheck`, `npm run lint`, `npm test`.
  - Every commit carries the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **The client drops the SSE stream mid-turn while a permission or tool request is pending.** The
   server cancels the agent turn, settles the pending request (permission cancelled, tool result an
   error), and accepts the next prompt. Pinned in Task 7.
2. **A reply for an unknown or already-answered request id.** It returns 404 and changes nothing.
   Pinned in Tasks 6 and 7.
3. **A second prompt while a turn is running.** It returns 409, and the running turn continues.
   Pinned in Task 7.
4. **The agent process restarted or was idle-stopped between turns**, so the ACP session is gone. The
   prompt stream ends with an `error` event saying the agent restarted, instead of hanging. Pinned in
   Task 6.
5. **The `agent-tools` preset asked of an agent with no tool groups, or an unknown preset id.**
   `POST /v1/runs` returns 400 and names the presets that agent offers. Pinned in Tasks 2 and 7.

---

### Task 1: Wire contract

**Files:**
- Modify: `src/hosts/http/wire.ts`
- Modify: `test/unit/serverBundle.test.ts`

**Interfaces:**
- Produces (all exported from `src/hosts/http/wire.ts`):

```ts
export const API_VERSION = 6;
export const RUNS_ROUTE = '/v1/runs';
export const RUN_OPTIONS_ROUTE = '/v1/runs/options';
export type ToolCategoryWire = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'subagent' | 'other';
export interface RunClientToolWire { name: string; description: string; inputSchema: Record<string, unknown>; category: ToolCategoryWire; liveExecute?: boolean }
export type RunContentBlockWire =
	| { type: 'text'; text: string }
	| { type: 'image'; data: string; mimeType: string }
	| { type: 'resource_link'; uri: string; name: string }
	| { type: 'resource'; resource: { uri: string; text: string; mimeType?: string } };
export interface RunCreateWire { model: string; account?: string; cwd: string; preset: string; clientTools: RunClientToolWire[]; instructions?: AcpPromptSection[] }
export interface RunCreatedWire { runId: string; agent: string; model: string; preset: string }
export interface RunPromptWire { prompt: RunContentBlockWire[]; model?: string; instructions?: AcpPromptSection[] }
export interface RunPermissionOptionWire { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }
export type RunRequestWire =
	| { kind: 'permission'; id: string; title: string; permissionKind: 'edit' | 'execute' | 'fetch' | 'other'; detail?: string; toolCallId?: string; options: RunPermissionOptionWire[] }
	| { kind: 'client_tool_call'; id: string; name: string; input: unknown };
export type RunEventWire =
	| { type: 'update'; update: Record<string, unknown> }
	| { type: 'request'; request: RunRequestWire }
	| { type: 'end'; stopReason: string }
	| { type: 'error'; message: string };
export type RunReplyWire =
	| { id: string; permission: { optionId: string } | { cancelled: true } }
	| { id: string; toolResult: { content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean } };
export interface RunPresetWire { id: string; name: string }
export interface RunOptionsWire { presets: RunPresetWire[]; agents: Array<{ key: string; displayName: string; presets: string[] }> }
export type RunLogEntryWire = { at: number; turn: number } & ({ type: 'prompt'; prompt: RunContentBlockWire[] } | RunEventWire);
export interface RunLogWire { runId: string; agent: string; model: string; preset: string; entries: RunLogEntryWire[] }
```

- `HealthWire` gains `runs: boolean`.

- [ ] **Step 1: Write the failing guard test.**
  - In `test/unit/serverBundle.test.ts` add `it('names no tool of a client', …)`, with:
    `const CLIENT_TOOL_NAMES = ['run_in_terminal', 'get_terminal_output', 'vscode_get_confirmation', 'vscode_get_terminal_confirmation', 'manage_todo_list', 'runSubagent'];`
  - It builds `src/main/server.ts` the same way as the existing test and asserts that none of these
    names appears.
  - It also asserts `code.includes('/v1/runs')` is **true**. This fails until Task 7 wires the route,
    so mark that one assertion `it.todo` until Task 7.
- [ ] **Step 2: Run it.** `npx vitest run test/unit/serverBundle.test.ts`. Expected: PASS for the
  tool names. They are absent today, and this pins that they stay absent.
- [ ] **Step 3: Add the wire types and constants above, and bump `API_VERSION`.** `sendHealth` in
  `server.ts` sets `runs: true`. Update the `/health` assertions in `test/unit/server.test.ts` only
  where they compare the whole object.
- [ ] **Step 4: Run.** `npm run typecheck`, then
  `npx vitest run test/unit/serverBundle.test.ts test/unit/server.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(wire): Agent Runs API contract (API 6)`.

### Task 2: Tool presets (core) and the adapter hooks that carry them

**Files:**
- Create: `src/core/presets.ts`
- Modify: `src/core/adapter.ts`
- Modify: `src/engine/acp/agentClient.ts` (`CreateSessionOptions`, `sessionExtras`)
- Test: `test/unit/presets.test.ts`
- Test: `test/unit/agentClient.test.ts`

**Interfaces:**
- Produces in `src/core/presets.ts`:

```ts
export type ToolCategory = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'subagent' | 'other';
export interface ToolGroupSpec { readonly id: string; readonly label: string; readonly category: ToolCategory }
export const AGENT_TOOLS_PRESET = 'agent-tools';
export const CLIENT_TOOLS_PRESET = 'client-tools';
export interface BuiltInPreset { readonly id: string; readonly name: string }
export const BUILT_IN_PRESETS: readonly BuiltInPreset[]; // [{ id: 'agent-tools', name: 'Agent tools' }, { id: 'client-tools', name: 'Client tools' }]
/** The presets an agent offers: client-tools always; agent-tools only when it declares tool groups. */
export function presetsOf(adapter: Pick<AgentAdapter, 'toolGroups'>): string[];
/** Enabled group ids for a preset, or undefined when the agent does not offer that preset. */
export function enabledGroupsFor(presetId: string, adapter: Pick<AgentAdapter, 'toolGroups' | 'nativeSubagents'>): string[] | undefined;
/** The client tools to offer beside those groups (drops tools whose category an enabled group covers; keeps every `execute` and `other` tool). */
export function clientToolsFor<T extends { readonly category: ToolCategory }>(enabled: readonly ToolGroupSpec[], clientTools: readonly T[]): T[];
```

- Produces in `src/core/adapter.ts`:
  - On `AgentAdapter`: `toolGroups?: readonly ToolGroupSpec[]` and `nativeSubagents?: boolean`.
  - On `SessionParamsInput`: `builtInTools?: readonly string[]` (the enabled group ids; absent means
    today's behaviour).
- Produces in `agentClient.ts`:
  - `CreateSessionOptions` gains `builtInTools?: readonly string[]` and
    `replaceSystemPrompt?: boolean`.
  - `sessionExtras` passes `builtInTools` through. It uses
    `options.replaceSystemPrompt ?? (this.ctx.settings.replaceSystemPrompt === true)`.
  - `disableBuiltInTools` is computed as today when `builtInTools` is absent, and as
    `builtInTools.length === 0` when it is present.

- [ ] **Step 1: Write the failing tests.** In `test/unit/presets.test.ts`, with
  `groups = [read(read), grep(search), edit(edit), bash(execute), task(subagent), todo(other)]`:
  - `presetsOf({})` → `['client-tools']`.
  - `presetsOf({ toolGroups: groups })` → `['agent-tools', 'client-tools']`.
  - `enabledGroupsFor('agent-tools', { toolGroups: groups, nativeSubagents: true })` →
    `['read', 'grep', 'edit', 'task', 'todo']`.
  - The same without `nativeSubagents` → `['read', 'grep', 'edit', 'todo']`.
  - `enabledGroupsFor('client-tools', { toolGroups: groups })` → `[]`.
  - `enabledGroupsFor('agent-tools', {})` → `undefined`.
  - `enabledGroupsFor('nope', { toolGroups: groups })` → `undefined`.
  - `clientToolsFor(<read, edit groups>, [A(read), B(execute), C(fetch), D(edit)])` →
    `[B, C]`.
  - `clientToolsFor([], tools)` returns `tools` unchanged.
- [ ] **Step 2: Write the failing agent-client test.** In `test/unit/agentClient.test.ts`, use a
  recording `sessionParams`. `createSession({ cwd, mcpServers: [], builtInTools: ['read'],
  replaceSystemPrompt: false })` with settings `{ replaceSystemPrompt: true }` passes
  `builtInTools: ['read']`, `replaceSystemPrompt: false` and `disableBuiltInTools: false` to
  `sessionParams`.
- [ ] **Step 3: Run them.**
  `npx vitest run test/unit/presets.test.ts test/unit/agentClient.test.ts`. Expected: FAIL (module
  and fields missing).
- [ ] **Step 4: Implement the types and functions above.**
- [ ] **Step 5: Run the same command.** Expected: PASS. Then run `npx vitest run test/unit/noAgentBranching.test.ts`.
  Expected: PASS.
- [ ] **Step 6: Commit** with message `feat(core): built-in tool presets and the adapter hooks that carry them`.

### Task 3: Claude translates a preset into its session tools

**Files:**
- Modify: `src/adapters/claude.ts`
- Test: `test/unit/adapters/claude.test.ts`

**Interfaces:**
- Consumes: `ToolGroupSpec` and `SessionParamsInput.builtInTools` (Task 2).
- Produces: the Claude adapter declares `nativeSubagents: true` and this `toolGroups` list (group id →
  Claude tool names, kept in `claude.ts`):

| Group id | Category | Claude tools |
|---|---|---|
| `read` | read | `Read` |
| `search` | search | `Grep`, `Glob` |
| `edit` | edit | `Edit`, `Write`, `NotebookEdit` |
| `shell` | execute | `Bash`, `BashOutput`, `KillShell` |
| `web` | fetch | `WebFetch`, `WebSearch` |
| `subagent` | subagent | `Agent` |
| `todo` | other | `TodoWrite` |

- [ ] **Step 1: Write the failing tests.**
  - `sessionParams({ …base, builtInTools: ['read', 'edit', 'subagent'] })._meta.claudeCode.options.tools`
    equals `['Read', 'Edit', 'Write', 'NotebookEdit', 'Agent']`.
  - In that case `_meta.disableBuiltInTools` is `false`.
  - In that case `allowedTools` is still `['mcp__hub__*']`. Built-ins are not pre-allowed, so they ask
    permission.
  - With `toolSearch: 'on'`, `ToolSearch` is appended.
  - `builtInTools: []` gives `tools: []` and `disableBuiltInTools: true`.
  - Existing tests without `builtInTools` are unchanged.
- [ ] **Step 2: Run.** `npx vitest run test/unit/adapters/claude.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use the table. Unknown group ids are ignored.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Check the tool names against the installed agent.** Run
  `node docs\superpowers\spikes\2026-11-29-native-agent-sessions\probe-acp.js claude` (handshake
  only, no model call). Then grep the installed adapter's `dist` for each tool name in the table.
  Record any rename in a comment above the table and adjust the table.
- [ ] **Step 6: Commit** with message `feat(adapters): Claude translates a tool preset into its session tools`.

### Task 4: Permission requests reach a run's handler

**Files:**
- Modify: `src/engine/acp/agentClient.ts` (`PromptHandlers`, `prompt`, `handlePermissionRequest`)
- Modify: `test/fixtures/mock-acp-agent.cjs` (add the prompt `toolcard`)
- Test: `test/unit/agentClient.test.ts`

**Interfaces:**
- Produces:

```ts
export interface PermissionAsk { readonly sessionId: string; readonly toolCall: Record<string, unknown> | undefined; readonly options: ReadonlyArray<{ optionId: string; name: string; kind: string }> }
export type PermissionAnswer = { readonly optionId: string } | { readonly cancelled: true };
// PromptHandlers gains:
readonly onPermission?: (ask: PermissionAsk) => Promise<PermissionAnswer>;
```

- While a turn with `onPermission` runs, `handlePermissionRequest` sends requests for that turn's
  `sessionId` to it, and answers the agent with `{ outcome: { outcome: 'selected', optionId } }` or
  `{ outcome: { outcome: 'cancelled' } }`.
- Without a handler it auto-approves exactly as today.
- If the handler throws, the answer is `cancelled`, and a warning is logged.
- Mock agent: the prompt `toolcard` sends `session/update` `tool_call` `{ toolCallId: 'tc1', title:
  'Read fixture', kind: 'read', status: 'pending' }`, then `tool_call_update` `{ toolCallId: 'tc1',
  status: 'completed' }`, then the text `done`. Add it to the header comment.

- [ ] **Step 1: Write the failing tests.**
  - The mock prompt `permission` with `onPermission` returning the first option's id: the handler is
    called once with `sessionId` equal to the session's id, and the reply text contains that option
    id.
  - With a handler returning `{ cancelled: true }`, the reply text contains `cancelled`.
  - With no handler, the result is the same as before (auto-approved). This test already exists, so
    keep it.
  - `toolcard` with `onUpdate` receives `tool_call` and then `tool_call_update`, in that order.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentClient.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep a `permissionSinks: Map<string, handler>` keyed by session id. Set
  and clear it alongside `turnSinks` in `prompt`.
- [ ] **Step 4: Run.** Expected: PASS. Also run
  `npx vitest run test/unit/mockAgent.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(engine): route a turn's permission requests to its handler`.

### Task 5: Run log store

**Files:**
- Create: `src/engine/agentRuns/runLog.ts`
- Test: `test/unit/engine/runLog.test.ts`

**Interfaces:**
- Produces:

```ts
export interface RunHeader { readonly runId: string; readonly agent: string; readonly model: string; readonly preset: string }
export class RunLogStore {
	constructor(folder: string);
	start(header: RunHeader): void;
	append(runId: string, entry: RunLogEntryWire): void;
	read(runId: string): RunLogWire | undefined;
}
```

- Storage is one file per run, `<folder>/<runId>.jsonl`. Line 1 is the header and each later line is
  one entry. Writes are synchronous appends.
- `read` skips a torn last line.
- A `runId` that is not a UUID is refused with `undefined` or a thrown error, so a path can never be
  built from it.

- [ ] **Step 1: Write the failing tests.**
  - `start` + 3 × `append`, then `read` from a **new** `RunLogStore` on the same folder, returns the
    header fields and the 3 entries in order.
  - `read` of an unknown UUID → `undefined`.
  - `read('../x')` → `undefined`.
  - A file whose last line is `{"at":1` (torn) reads its complete entries only.
- [ ] **Step 2: Run.** `npx vitest run test/unit/engine/runLog.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(engine): store each run's events`.

### Task 6: RunService

**Files:**
- Create: `src/engine/agentRuns/RunService.ts`
- Create: `src/engine/agentRuns/permissionKind.ts`
- Modify: `src/engine/chat/ChatService.ts` (one public getter, below)
- Test: `test/unit/engine/runService.test.ts`

**Interfaces:**
- Consumes:
  - `PromptHandlers.onPermission` (Task 4) and `RunLogStore` (Task 5);
  - `enabledGroupsFor`, `clientToolsFor` and `presetsOf` (Task 2);
  - `ToolBridge` (`src/engine/chat/types.ts`), `openingPromptOf` (`src/engine/chat/promptSections.ts`)
    and the wire types (Task 1).
- Produces:

```ts
export interface RunTarget { readonly service: ChatService; readonly agentModel: string; readonly key: string }
export interface RunServiceDeps {
	resolve(model: string, account?: string): RunTarget | { readonly error: string };
	readonly bridge: ToolBridge;
	readonly store: RunLogStore;
	readonly log: Log;
	allTargets(): ReadonlyArray<{ readonly key: string; readonly displayName: string; readonly adapter: AgentAdapter }>;
}
export class RunError extends Error { constructor(message: string, readonly status: 400 | 404 | 409) }
export class RunService {
	constructor(deps: RunServiceDeps);
	create(input: RunCreateWire): Promise<RunCreatedWire>;   // RunError 400/404
	prompt(runId: string, input: RunPromptWire, emit: (event: RunEventWire) => void, signal: AbortSignal): Promise<void>; // RunError 404/409
	reply(runId: string, reply: RunReplyWire): boolean;       // false = unknown run or request id
	cancel(runId: string): boolean;
	read(runId: string): RunLogWire | undefined;
	options(): RunOptionsWire;
	dispose(): void;
}
// permissionKind.ts
export function permissionKindOf(toolCall: Record<string, unknown> | undefined): 'edit' | 'execute' | 'fetch' | 'other';
export function permissionDetailOf(toolCall: Record<string, unknown> | undefined): string | undefined;
```

- Add a public `adapterSettings` getter to `ChatService`, returning `this.settings`.
- `create`:
  1. Resolve the target.
  2. `enabledGroupsFor(input.preset, adapter)`. If it is `undefined`, throw RunError 400:
     `` `The agent does not offer the preset "${input.preset}"; it offers ${presetsOf(adapter).join(', ')}.` ``.
  3. Register `clientToolsFor(enabledSpecs, input.clientTools)` on the bridge. The executor emits a
     `client_tool_call` request on the current turn and awaits its reply. With no turn open, it
     returns a tool error `"No turn is running."`.
  4. Call `service.client()` then `createSession` with:
     - `cwd: input.cwd`
     - `mcpServers: [bridgeServer(endpoint)]`
     - `model: agentModel`
     - `builtInTools: enabled`
     - `replaceSystemPrompt: false`
     - `systemPromptAppend: openingPromptOf(input.instructions)`
  5. Call `store.start`, and return `RunCreatedWire`.
- `prompt`:
  - Throw 409 if a turn is running.
  - Append a `prompt` entry, call `service.touch()`, and switch the model in place with
    `setSessionModel` if `input.model` names another model of the **same** agent. A different agent
    throws RunError 400 `"Switching agents within a run comes later."` (plan 3).
  - `client.prompt(sessionId, blocks, { onText: noop, onUpdate, onPermission, token })`:
    - `onUpdate` emits and logs `{ type: 'update', update }` for every update.
    - `onPermission` emits a `permission` request built with `permissionKindOf` and
      `permissionDetailOf`, then awaits the reply.
  - At the end, emit and log `end` with the stop reason. On error, emit and log `error` with the
    message.
  - If the agent process changed since `create` (subscribe to `client.onDidChange`), emit `error`
    `"The agent restarted, so this run's session is gone. Start a new run."` and refuse further
    prompts with RunError 409.
  - When `signal` aborts: cancel the turn, settle every pending request (permission → cancelled, tool
    → error `"The client went away."`), and allow the next prompt.
- `permissionKindOf`: `toolCall.kind` in `edit`, `delete`, `move` → `edit`; `execute` → `execute`;
  `fetch` → `fetch`; anything else → `other`.
- `permissionDetailOf`: the `locations[].path` values joined with `, `, else `rawInput.command` if it
  is a string, else `undefined`.
- `options()`: `BUILT_IN_PRESETS`, plus every target with `presetsOf(adapter)`.

- [ ] **Step 1: Write the failing tests.** Build the service over `createHeadlessComposition` with
  `mockAdapter()` (from `test/unit/engine/serverHarness.ts`) and a real `McpBridge`, the same way
  `server.test.ts` boots. Tests:
  - **create + text:** create a run with `model: 'mock/<first model>'` and `preset: 'client-tools'`,
    then prompt `hello`. The events include an `update` with `agent_message_chunk`, and end with
    `{ type: 'end', stopReason: 'end_turn' }`.
  - **unknown preset:** `preset: 'agent-tools'` on `mockAdapter()` (no groups) gives RunError 400, and
    the message contains `client-tools`.
  - **toolcard:** the events contain `tool_call` then `tool_call_update`, unchanged.
  - **permission:** with the mock prompt `permission`, a `request` event with
    `kind: 'permission'`, then `reply` with its first option. The final text contains that option id.
    A second `reply` with the same id returns `false`.
  - **client tool:** with clientTools `[{ name: 'do_a_thing', category: 'other', … }]` and the mock
    prompt `tool`, a `client_tool_call` request named `do_a_thing`. Reply with
    `toolResult { content: [{ type: 'text', text: 'X1' }] }`, and the final text contains `X1`.
  - **cancel:** with `MOCK_ACP_MODE: 'slow'`, `cancel(runId)` → `true`, and the stream ends with a
    stop reason of `cancelled`.
  - **abort with a pending permission:** abort the signal while the `permission` request is
    unanswered. The prompt settles. The next prompt (`hello`) succeeds.
  - **busy:** with `MOCK_ACP_MODE: 'slow'`, a second `prompt` while the first runs → RunError 409.
    Then `cancel` ends the first.
  - **restart:** `service.restart()` between turns, then prompt → an `error` event containing `restarted`.
  - **log:** `read(runId)` has entries `prompt`, `update` × n and `end`, in order, with turn numbers.
  - `permissionKindOf({ kind: 'delete' })` → `edit`, and `permissionDetailOf({ locations: [{ path: 'a' }, { path: 'b' }] })` → `a, b`.
- [ ] **Step 2: Run.** `npx vitest run test/unit/engine/runService.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `RunService` and `permissionKind.ts`.
- [ ] **Step 4: Run.** Expected: PASS. Also run `npx vitest run test/unit/engine` and
  `npx vitest run test/unit/server.test.ts`. Expected: PASS (chat route unchanged).
- [ ] **Step 5: Commit** with message `feat(engine): RunService drives an agent run for a client`.

### Task 7: HTTP routes and wiring

**Files:**
- Create: `src/hosts/http/runsRoute.ts`
- Modify: `src/hosts/http/server.ts` (`handle`, `methodsOf`, the `Access-Control-Allow-Headers` of
  `sendPreflight` unchanged)
- Modify: `src/composition/headless.ts` (`HeadlessComposition.runs`, construction, `close`)
- Test: `test/unit/runsRoute.test.ts`
- Test: `test/unit/serverBundle.test.ts` (turn Task 1's `it.todo` into a real assertion)

**Interfaces:**
- Consumes: `RunService` and `RunError` (Task 6), and the wire constants (Task 1).
- Produces:
  - `HeadlessComposition` gains `readonly runs?: RunService`. It is built in
    `createHeadlessComposition` with:
    - `store = new RunLogStore(path.join(options.root, 'runs'))`;
    - `resolve` via `resolveModel(prefixOwners(), model, account)` + `serviceOf(owner.key)`, refusing
      a provider owner with `"Runs need an agent, not a key-based provider."`;
    - `dispose()` called in `close`.
  - `export async function handleRuns(runs: RunService, route: string, method: string, request: http.IncomingMessage, response: http.ServerResponse, keepAliveMs: number): Promise<boolean>`.
    It returns `false` when the route is not a runs route. `handle` passes `context.keepAliveMs`.
  - Status codes:

| Route | Success | Errors |
|---|---|---|
| `POST /v1/runs` | 201 `RunCreatedWire` | 400 or 404 from `RunError` |
| `GET /v1/runs/options` | 200 `RunOptionsWire` | |
| `POST /v1/runs/{id}/prompt` | 200 `text/event-stream`, one `data: <RunEventWire JSON>\n\n` per event, keep-alive comments every `keepAliveMs`; the stream closes after `end` or `error`. Closing the request aborts the signal. | 404 or 409 as JSON before streaming |
| `POST /v1/runs/{id}/replies` | 204 | 404 when `reply` returns false |
| `POST /v1/runs/{id}/cancel` | 202 | 404 for an unknown run |
| `GET /v1/runs/{id}` | 200 `RunLogWire` | 404 |

  - Any other method on these routes → 405 with `Allow`. Bodies are read with the existing
    `readJsonBody`.

- [ ] **Step 1: Write the failing tests.** In `test/unit/runsRoute.test.ts`, boot the server the way
  `server.test.ts` `boot()` does, with a token. Tests:
  - Without the bearer token, `POST /v1/runs` → 401.
  - `GET /v1/runs/options` lists `client-tools` for `mock`.
  - `POST /v1/runs` → 201, then prompt `hello`. Parsing the SSE `data:` lines gives an `update` and
    then `end`.
  - **pending permission, then disconnect:**
    1. Prompt `permission`.
    2. Read until the `request` event, then abort the fetch.
    3. Within 5 s a new prompt `hello` returns 200 and ends with `end`. This proves the turn was
       cancelled and the request settled.
  - **double reply:** answer `permission` via `/replies` → 204. The same id again → 404.
  - **busy:** a prompt while a `slow`-mode prompt streams → 409 JSON. Then `/cancel` → 202, and the
    first stream ends.
  - `GET /v1/runs/<id>` returns the log, and an unknown UUID → 404.
  - `POST /v1/runs` with `preset: 'agent-tools'` on the mock → 400, and the message lists
    `client-tools`.
  - `PUT /v1/runs` → 405 with `Allow: POST`.
- [ ] **Step 2: Run.** `npx vitest run test/unit/runsRoute.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `runsRoute.ts`, call it from `handle` before `sendUnknownRoute`, extend
  `methodsOf`, and wire the composition.
- [ ] **Step 4: Turn the `/v1/runs` bundle assertion from Task 1 into a real `it`.** Run
  `npx vitest run test/unit/runsRoute.test.ts test/unit/serverBundle.test.ts test/unit/server.test.ts`.
  Expected: PASS.
- [ ] **Step 5: Run the full gate.** `npm run typecheck`, `npm run lint`, `npm test`. Expected: 0
  errors, and all tests pass.
- [ ] **Step 6: Commit** with message `feat(http): serve the Agent Runs API`.
