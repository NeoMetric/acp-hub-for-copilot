# Agent Runs, plan 5 of 6: subagents (the `task` family)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every run's agent gets the hub's subagent tools, a copy of Copilot CLI's family: `task`,
`read_agent`, `write_agent`, `list_agents` and `stop_agent`. A child runs on any enabled hub agent,
with that agent's own tools, either waiting for it or in the background. In VS Code, both hub
children and Claude's native `Agent` children show as Copilot-style subagent cards with the child's
steps nested inside.

**Architecture:**
- **Server:**
  - A child is an ordinary run. The new `SubagentService` opens it with the `RunService` API and
    drives it.
  - The five tools are hub-owned tools on the parent run's MCP bridge, served by `SubagentService`.
  - The child's events travel in the parent's turn stream, wrapped as `child` events.
  - Requests the child waits on are answered on the child's own `/replies` route.
  - When the parent agent's prompt ends while background children still run, the turn stays open.
    The hub sends the parent a neutral notice as each child finishes.
- **Claude's native children:** the adapter names the parent tool call of each update. The server
  passes that on as neutral fields.
- **Client:** subagent cards use `ChatSubagentToolInvocationData`, and child tool parts carry
  `subAgentInvocationId`.

**Tech Stack:** TypeScript (strict), the existing MCP bridge (`src/engine/mcp/bridge.ts`), proposed
`chatParticipantAdditions` (`ChatSubagentToolInvocationData`, `subAgentInvocationId`) on VS Code
1.148.0, and vitest with the mock agent `test/fixtures/mock-acp-agent.cjs`.

**Spec:** [docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md](../specs/2026-11-30-native-agent-sessions-design.md),
section "Subagents (hybrid)", as revised on 2026-12-01 (`78ef52f`). For the reference behaviour,
read the `task` / `read_agent` / `write_agent` / `list_agents` tool descriptions this chat's agent was
given. This plan copies their parameter names and statuses.

**Base:** branch `feat/agent-runs-subagents`, cut from `feat/agent-runs-view`.

**Evidence already in hand:**
- **Claude's native child:**
  - It is a `tool_call` with `kind: 'think'`, title `Task`, and `_meta.claudeCode.toolName: 'Agent'`.
  - Its `rawInput` grows to `{ description, prompt, model, run_in_background }`.
  - The final answer is the completing update's `content` text, and the resolved model is in
    `_meta.claudeCode.toolResponse.resolvedModel`.
  - The child's own tool calls carry `_meta.claudeCode.parentToolUseId`, which is the `Agent` call's
    id.
- **The bridge executor** receives `(name, input, signal)` and nothing else, so no ACP tool call id.
  A hub `task` call is matched to the agent's ACP tool call by its rendered name and an equal
  `rawInput`. That `rawInput` arrives in a `tool_call_update` before the bridge call.

## Global Constraints

- **The server stays client-neutral** (`.github/copilot-instructions.md`).
  - The tool family, its descriptions and the notice text are hub text written for the model. They
    may name agents and models, but never a client.
  - `serverBundle.test.ts`, `noAgentBranching.test.ts` and `boundaries.test.ts` must still pass.
- **Tool names and parameters, copied from Copilot CLI:**

  | Tool | Parameters |
  |---|---|
  | `task` | `name`, `description`, `prompt`, `model?`, `reasoning_effort?`, `mode: 'sync' \| 'background'` (default `sync`) |
  | `read_agent` | `agent_id`, `since_turn?`, `wait?`, `timeout?` (seconds, default 30, max 180) |
  | `write_agent` | `agent_id`, `message` |
  | `list_agents` | none |
  | `stop_agent` | `agent_id` |

- **Statuses:** `running`, `idle`, `completed`, `failed`, `cancelled`.
  - A finished child is `idle`; `completed` is used only once its run is closed.
  - `agent_id` is the child's run id.
- **Limits:**
  - `MAX_SUBAGENT_DEPTH = 2`: a root's children get the family, and their children do not.
  - `MAX_RUNNING_CHILDREN = 3` per root run. A `task` beyond that waits for a slot.
- **Wire, in `src/hosts/http/wire.ts` only:**
  - `RunEventWire` gains `{ type: 'child'; agentId: string; toolCallId?: string; event: RunEventWire }`.
  - The `update` event gains `parentToolCallId?: string` and `subagent?: { name?: string; model?: string }`.
  - `API_VERSION` stays `7`: these are additions on an unreleased branch.
- **A hub tool name wins over a client tool of the same name**, and that client tool is dropped from
  the run's tools.
- **VS Code's `runSubagent` is never offered** to an ACP Hub run.
- Commands:
  - targeted: `npx vitest run <file>`;
  - full gate: `npm run typecheck`, `npm run lint`, `npm run compile`, `npx vitest run`;
  - native build: `npm run package:native`.
- Commit trailer: `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Known flaky tests:
  - `sidebarRelay.test.ts` and `migrations/server/2026-11-29-account-folders.test.ts`. If one of
    them is the only failure, rerun once.
  - Every new test must include its HTTP route when the feature crosses one. A unit test on
    `RunService` alone missed a dropped field in plan 4.

## Review Focus

1. **The parent's prompt ends while a background child is still running.** The turn must not end.
   The parent is told when the child finishes, and its reply streams in the same turn. Stopping the
   turn stops the child. Pinned in Task 3.
2. **A child waits on a permission or a client tool.** The request reaches the client wrapped in the
   parent's stream, and the client's answer goes to the child's run and unblocks it. Pinned in
   Tasks 2 and 6.
3. **A child names a model of another agent, or a model that does not exist.** The child opens on
   that agent with the parent's preset name. An unknown model gives the parent a tool error, not a
   hung turn. Pinned in Task 4.
4. **A fourth `task` while three children run.** It waits, then runs. Depth 3 is refused with a tool
   error. Pinned in Task 4.
5. **Claude's native child and a hub child in the same turn.** Each child's tool calls nest under
   the right card, and neither card swallows the other's steps. Pinned in Tasks 5 and 6.

---

### Task 1: The family's tools, and `task` in sync mode

**Files:**
- Create:
  - `src/engine/agentRuns/subagentTools.ts`: the five `ToolDef`s and their descriptions.
  - `src/engine/agentRuns/SubagentService.ts`.
- Modify:
  - `src/engine/agentRuns/RunService.ts`: `Run` keeps `preset` and `clientTools`. Add `depth` and
    `parentId`. Route hub tool names in the bridge executor, and offer the tools.
  - `src/composition/*` (wherever `RunService` is built): construct `SubagentService`.
- Test:
  - `test/unit/engine/subagentTools.test.ts`;
  - `test/unit/engine/subagents.test.ts`, through `RunService` with the mock agent.

**Interfaces:**
- Produces:
  - `SUBAGENT_TOOL_NAMES: readonly ['task', 'read_agent', 'write_agent', 'list_agents', 'stop_agent']`.
  - `subagentToolsOf(models: ReadonlyArray<{ id: string; agent: string; name: string }>, nativeReach: readonly string[]): ToolDef[]`.
    The `task` description lists the models by id, and names those in `nativeReach` as reachable
    with the agent's own subagent tool.
    - The description is built per run.
    - `nativeReach` holds the model ids of the parent's own agent when its adapter has
      `nativeSubagents: true`, and is empty otherwise.
  - `class SubagentService { constructor(deps: SubagentDeps); call(parentRunId: string, name: string, input: unknown, signal: AbortSignal): Promise<ToolResult> }`.
  - `RunService.create(input, options?: { parentId?: string; depth?: number })`. A run at
    `depth >= MAX_SUBAGENT_DEPTH` gets no family tools.

- [ ] **Step 1: Write the failing tests.**
  - `subagentTools.test.ts`:
    - five tools with the parameter names from Global Constraints;
    - `task` requires `name`, `description` and `prompt`;
    - the `task` description names each model id passed in.
  - `subagents.test.ts`:
    - `a sync task opens a child run on the parent's agent and returns its answer`. The mock child
      replies to its prompt; the tool result text equals that reply, and the child's run log exists.
    - `a run at the depth limit is offered no family tools`.
    - `a client tool named like a hub tool is dropped`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The child opens with the parent's `cwd`, preset, client tools and model unless `model` is
    given.
  - `reasoning_effort` is applied through the model's effort config, as a chat does. An unknown
    value is ignored.
  - The child's first prompt is `prompt` as a text block.
  - The child's events go nowhere until Task 2.
- [ ] **Step 4: Run** both files and the full gate. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(runs): give agents a task tool that runs a child run`.

### Task 2: A child's events and requests travel in the parent's stream

**Files:**
- Modify:
  - `src/engine/agentRuns/SubagentService.ts`;
  - `src/engine/agentRuns/RunService.ts`: wrap each child event into the parent turn's `emit` and
    log, and match the `task` call to its ACP tool call id.
  - `src/hosts/http/wire.ts`.
  - `test/fixtures/mock-acp-agent.cjs`: add an `emit:` step `{"call":{"name","arguments"}}`. It
    sends a `tool_call` for `mcp__hub__<name>` with that `rawInput`, calls the MCP tool, and sends
    its completion.
- Test: `test/unit/engine/subagents.test.ts`, `test/unit/runsRoute.test.ts`

**Interfaces:**
- Produces:
  - Child events reach the parent stream as `{ type: 'child', agentId, toolCallId, event }`.
    `toolCallId` is the parent's ACP id of the `task` call. It is found by matching the rendered
    hub name and a deep-equal `rawInput` against this turn's unmatched tool calls, earliest first.
  - Each child event is also kept in the parent's log.
  - The parent's `update` for a matched `task` call carries `subagent: { name, model }`.

- [ ] **Step 1: Write the failing tests.**
  - `subagents.test.ts`:
    - `a child's updates arrive wrapped with the task call's id`.
    - `a child's permission request reaches the parent stream, and a reply on the child's run
      answers it`. The child uses `emit:` with a `permission` step.
    - `a child's events are kept in the parent's log`.
  - `runsRoute.test.ts`: `answer a child's request on the child's replies route`. This runs over
    HTTP end to end.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.** Use the child's own `RunService.prompt` with an `emit` that wraps each
  event. Replies already route by run id, so the child's pending requests are answered on
  `/v1/runs/{agentId}/replies`.
- [ ] **Step 4: Run** both files. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(runs): stream a child's events and requests through its parent`.

### Task 3: Background children and the rest of the family

**Files:**
- Modify: `src/engine/agentRuns/SubagentService.ts`, `src/engine/agentRuns/RunService.ts` (`runTurn`)
- Test: `test/unit/engine/subagents.test.ts`

**Interfaces:**
- Produces:
  - **`task` with `mode: 'background'`** returns
    `Agent started in background with agent_id: <id>.` at once.
  - **`read_agent`** returns a text header and the turns. The header is
    `agent_id`, `name`, `status`, `model` and `elapsed` seconds. Each turn is its prompt and its
    final reply, from `since_turn`. With `wait`, it blocks until the child is not `running` or the
    timeout passes.
  - **`write_agent`** gives an idle child its next prompt and returns
    `Message delivered to agent <id>.` A running child refuses it with a tool error.
  - **`list_agents`** returns one line per child of this run: id, name, status and model.
  - **`stop_agent`** cancels the child's turn, and the child becomes `cancelled`.
  - **Notice** (hub text, neutral):
    `Agent "<name>" (agent_id: <id>) has finished. Use read_agent to read its result.`
- In `runTurn`, after the agent's prompt resolves, while this run has background children
  `running`, or finished ones not yet announced:
  1. wait for the next one to finish;
  2. record and send the notice to the parent agent as a `prompt` entry of the same turn;
  3. stream the parent's reply.

  Then end the turn. Stopping the turn stops every child of the run.

- [ ] **Step 1: Write the failing tests.**
  - `background task returns an id at once and the child runs on`.
  - `the turn stays open until a background child finishes, and the parent is told`. The stream
    holds a second prompt entry containing the notice before `end`.
  - `read_agent waits for a running child and returns its reply`.
  - `write_agent gives an idle child its next turn, with its context kept`. The mock agent echoes
    the turn number.
  - `write_agent to a running child is refused`.
  - `list_agents names every child`.
  - `stop_agent cancels a running child`.
  - `stopping the parent's turn stops its children`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement**, then run it. Expected: PASS.
- [ ] **Step 4: Commit**: `feat(runs): background children, with read, write, list and stop`.

### Task 4: Limits, other agents, and closing

**Files:**
- Modify:
  - `src/engine/agentRuns/SubagentService.ts`;
  - `src/engine/agentRuns/RunService.ts` (`close` and `sweep` cascade);
  - the composition, so the models list feeds `subagentToolsOf`.
- Test: `test/unit/engine/subagents.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `a fourth task waits until one of three running children finishes`.
  - `a child names another agent's model and opens on that agent with the parent's preset name`.
    The preset is resolved with that agent's own groups; the composition test uses two mock agents.
  - `an unknown model is a tool error`.
  - `closing the parent closes its children`.
  - `the idle sweep closes a parent's children with it, and not before it`.
  - `a child's edits are reported like the parent's`. The child uses `emit:` with a `write` step and
    a diff, and an `edit` arrives wrapped in a `child` event.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement**, then run the file and the full gate. Expected: PASS.
- [ ] **Step 4: Commit**: `feat(runs): limit, route and close subagent children`.

### Task 5: Claude's native children, named neutrally

**Files:**
- Modify:
  - `src/core/adapter.ts`: add `parentToolCallOf?(update)` and `subagentOf?(update)`.
  - `src/adapters/claude.ts`.
  - `src/engine/agentRuns/RunService.ts`.
- Test: `test/unit/adapters/claude.test.ts`, `test/unit/engine/runService.test.ts`

**Interfaces:**
- Produces:
  - `AgentAdapter.parentToolCallOf?(update: Readonly<Record<string, unknown>>): string | undefined`.
    Claude returns `_meta.claudeCode.parentToolUseId`.
  - `AgentAdapter.subagentOf?(update: Readonly<Record<string, unknown>>): { name?: string; model?: string } | undefined`.
    Claude answers for `toolName: 'Agent'`:
    - `name` is `rawInput.description`;
    - `model` is `toolResponse.resolvedModel`, else `rawInput.model`.
  - `RunService` sets the update fields `parentToolCallId` and `subagent` from these hooks. As with
    `clientTool`, the first answer per tool call id is kept, and later updates are merged.

- [ ] **Step 1: Write the failing tests**, using the evidence shapes above.
  - `claude.test.ts`: both hooks.
  - `runService.test.ts`: `a native child's tool calls carry the parent call's id, and the Agent
    call is marked as a subagent`.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement**, then run them. Expected: PASS.
- [ ] **Step 4: Commit**: `feat(runs): name Claude's native subagent calls and their children`.

### Task 6: Subagent cards in the view

**Files:**
- Modify:
  - `src/hosts/vscode/agentRuns/render.ts`: `ToolCard` gains `subagent?`, `parentToolCallId?` and
    `result?`, plus a child-event route.
  - `src/hosts/vscode/agentRuns/parts.ts`: subagent part data, and `subAgentInvocationId`.
  - `src/hosts/vscode/agentRuns/turn.ts`: `child` events. A child's requests are answered with
    `client.reply(agentId, …)`, and its edits go to the same edit queue.
  - `src/hosts/vscode/agentRuns/history.ts`: child events nest as they do live.
  - `src/hosts/vscode/agentRuns/handler.ts`: leave `runSubagent` out of `clientTools`.
- Test: `test/unit/agentRuns/render.test.ts`, `parts.test.ts`, `turn.test.ts`, `history.test.ts`

**Interfaces:**
- A card whose update has `subagent`, or whose call is the hub `task` (`subagent` set by the
  server), is drawn with:
  - `toolSpecificData = new ChatSubagentToolInvocationData(description, name, prompt, result)`,
    with `modelName` set when known;
  - `result` taken from the completing content.
- A card with `parentToolCallId`, or one that arrived inside a `child` event, gets
  `subAgentInvocationId = <parent's task or Agent tool call id>`.
  - Child markdown and thinking are not drawn; the result shows in the card.
  - A child's own client terminal calls stay hidden, as VS Code draws them.
- `read_agent`, `write_agent`, `list_agents` and `stop_agent` cards are titled
  ``Read agent `<name>` ``, ``Message to `<name>` ``, `List agents` and ``Stop `<name>` ``. The name
  comes from the children seen in this chat, falling back to the id.

- [ ] **Step 1: Write the failing tests.**
  - `render.test.ts`:
    - `a task call becomes a subagent card with its result`;
    - `a child's tool call nests under its task card`;
    - `a native Agent call and its children nest the same way`;
    - `two children in one turn keep their steps apart`.
  - `turn.test.ts`:
    - `a child's permission is answered on the child's run`;
    - `a child's edit goes through the edit queue`.
  - `history.test.ts`: `a turn with a child rebuilds the card and its nested steps`.
  - `parts.test.ts`: subagent data and `subAgentInvocationId` on live and history parts.
- [ ] **Step 2: Run** the four files. Expected: FAIL.
- [ ] **Step 3: Implement**, then run the files and the full gate. Expected: PASS.
- [ ] **Step 4: Commit**: `feat(vscode): show subagents as cards with their steps inside`.

### Task 7: Live check and records

- [ ] **Step 1: Build and install.** Run `npm run package:native`, then set up the isolated window as
  in Plan 4 Task 6: a temp `ACP_HUB_HOME`, port 8792, and a junction to the real Claude config,
  **removed with `cmd /c rmdir` before any recursive delete**. Enable Claude and Codex, with Codex's
  folder copied and a junction to its account folder too.
- [ ] **Step 2: Check with the user** (Claude parent, Agent tools):
  1. "Use task to have a child list the .ts files in src, then tell me the count." A subagent card
     appears with the child's steps nested inside, and the answer comes back.
  2. The same, with `model` set to a Codex model. The card names the Codex model, and the child uses
     Codex's own tools.
  3. "Start two background tasks, then wait for both." The turn stays open, both notices arrive,
     and the parent summarizes.
  4. Ask Claude to use its own Agent tool. A native child card appears with its steps nested.
  5. Press Stop during a background child. Both stop, and nothing is left running (check the
     server's `/health` sessions).
  6. Reload. History rebuilds the cards and their nested steps.
- [ ] **Step 3: Record** the results in the brainstorm ("Plan 5 end-to-end check"), and mark the
  design's subagent section as verified. Commit with `docs: record the plan 5 end-to-end check`.
- [ ] **Step 4: Clean up.** Remove the junctions first, check that no reparse points remain, then
  delete the temp folder.
