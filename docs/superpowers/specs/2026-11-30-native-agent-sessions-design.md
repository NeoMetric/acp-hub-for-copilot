# Native agent sessions: design

Status: **approved by the user on 2026-11-30.** Background, rejected routes and every probe result are in
[2026-11-29-native-agent-sessions-brainstorm.md](2026-11-29-native-agent-sessions-brainstorm.md); the
throwaway spike is in [../spikes/2026-11-29-native-agent-sessions/](../spikes/2026-11-29-native-agent-sessions/).
This document is what to build; the brainstorm is why and how we know it works.

## Intent

Claude Code, Codex and Antigravity are best when they use their own tuned tools for reading, editing,
searching and delegating. Today the hub turns those tools off and gives agents only VS Code's tools,
because a language-model provider can only return text and tool calls. It cannot report "the agent
already did this, draw it".

The user wants each agent to **run its own tools** while VS Code still **shows the work natively**:
tool cards, live terminal output, diffs with Keep/Undo, approvals that look exactly like Copilot's,
and subagent cards. They also want **control over which tools are on** and **no dependence on
Copilot** being signed in. It is for personal use first and may be shared later.

## Names

Two new pieces, one on each side of the hub:

A **run** is one agent working on the user's request: its messages, tool calls, terminal commands,
edits, permission requests and subagents.

- **Agent Runs API** (server, in `dist/server.js`, code in `src/engine/agentRuns/`, routes under
  `/v1/runs`): a client-neutral, ACP-shaped protocol that starts runs, streams everything they do, and
  takes the client's answers. It drives agents through the existing adapters. Any future client hooks
  in here.
- **Agent Runs view** (VS Code client, code in `src/hosts/vscode/agentRuns/`, native VSIX only): shows
  runs as a native "ACP Hub" chat session.

Chosen by the user on 2026-11-30. Rejected names, all because the codebase already uses the word
for something else: Relay (`SidebarRelay`), Bridge (the MCP tool bridge), and anything built on
"session", "native" or "chat".

## Goals

1. A new **ACP Hub** session type in the Chat view's session dropdown, next to Local / Copilot CLI /
   Cloud. The existing route (hub models picked inside Copilot's agent) stays unchanged.
2. Agents run their **own built-in tools**, and VS Code renders the work natively.
3. **Tool presets**: each agent's built-ins can be configured as named presets in the hub. The
   session's Tools dropdown picks one, and the choice locks after the first message. VS Code's own
   tools stay governed by VS Code's tool picker (`request.tools`).
4. **Live terminal output** streams into the chat's terminal card while a command runs.
5. **Approvals look and behave exactly like Copilot's**, including allow-for-session reuse.
6. **Subagents** (mandatory) use a **hybrid** route. An agent uses its native subagent tool when that
   tool can select the wanted model, and the hub's cross-agent tool otherwise. The calling agent picks
   the agent and model.
7. **Edits get Keep/Undo** checkpoints.
8. **History** shows real turns when a session is reopened.
9. V1 agents: the existing **Claude Code, Codex and Antigravity**. Copilot CLI (for API-key providers)
   comes later.

## Non-goals

- Copilot CLI as an agent in V1.
- A standalone app, a VS Code fork or the hub's own chat UI.
- Gating at the file system (VFS, sandbox, worktrees).
- Publishing proposed-API code to the Marketplace.
- A per-chat checklist of agent tools (presets replace it).

## Anti-goals: these count as failure even if everything else works

- The **server learns about VS Code**: a VS Code tool name, Copilot text or any client branch in
  `dist/server.js`.
- The **Marketplace VSIX contains native-session code.**
- Terminal cards that show **output only at the end**.
- Approval cards that **differ from Copilot's**, or that bypass VS Code's auto-approve rules.
- The **existing model-picker route changes behaviour**: its agents keep built-ins off and keep
  auto-approving as today. Antigravity's `useAgentBuiltInTools` setting keeps working there unchanged.
  Presets apply only to ACP Hub sessions, so nothing needs migrating.

The terminal and approval anti-goals apply to the built-in presets. A user preset that deliberately
keeps an agent's own shell (`shell: agent`) accepts final-only output for that shell. Its permission
requests still use the confirmation card Copilot's own sessions use (my call).

## Constraints

- **Client-neutral server** (`.github/copilot-instructions.md`, final). The Agent Runs API is server code. It
  carries client needs only as neutral wire fields in `src/hosts/http/wire.ts`. Agent-specific
  knowledge (tool groups, subagent event shapes, how built-ins are switched) lives in `src/adapters`
  and `registry/agents.json`. `test/unit/noAgentBranching.test.ts` and `test/unit/serverBundle.test.ts`
  already guard parts of this.
- **Proposed APIs** (`chatSessionsProvider`, `chatParticipantPrivate`, `chatParticipantAdditions`, …)
  work on stable VS Code only with `argv.json` `"enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"]`.
  They can change in any release, and Marketplace policy forbids them.
- **Agents fix some tool choices at process start.** Codex reads its feature config at launch, and
  Antigravity takes its custom agent as a launch argument. Claude takes tools per session.
- **No agent delegates its shell.** None of the three calls ACP `terminal/create`. Only VS Code's own
  `run_in_terminal` streams live, so live output means replacing the agent's shell.
- **Session dropdowns:** at most two option groups.
- Verified on stable VS Code 1.148.0 (Windows). The native VSIX targets the stable version it was
  tested on and later.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | **Agent Runs API + Agent Runs view.** A new session channel in the server, and a native-session client in the extension. | New wire surface. In return the server stays neutral, any future client can use it, and agent handling stays in the adapters. | **Chosen** |
| B | Extend the existing OpenAI-compatible `/v1/chat/completions` stream with tool-activity events. | Less new surface, but that protocol has no way for the server to ask the client things mid-turn (permissions, client tools, edit barriers). It would turn into a second protocol hidden inside the first. | Rejected |
| C | The extension runs the agents itself (ACP client in the extension host). | Simplest for VS Code, but it duplicates the engine and loses the shared server. Every future client would need to repeat it. | Rejected |

## Architecture

```
VS Code Chat ("ACP Hub" session)
   │  proposed chat-session APIs
   ▼
The Agent Runs view  (src/hosts/vscode/agentRuns/, native VSIX only)
   │  Agent Runs API protocol over loopback HTTP (neutral)
   ▼
The Agent Runs API  (src/engine/agentRuns/ + routes in src/hosts/http)
   │  AgentAdapter (src/adapters/*) + ACP client (src/engine/acp)
   ▼
ACP adapter processes (Claude Code / Codex / Antigravity)  →  agent CLIs
```

### Agent Runs API protocol (wire contract)

It reuses ACP's message shapes wherever ACP has one, so the vocabulary is already documented and
agent events often pass through after normalization. It adds only what ACP lacks. All of it is
declared in `src/hosts/http/wire.ts`, and `API_VERSION` is bumped. `/health` advertises
`sessions: true` so a client can detect support.

**Transport (my call):** loopback HTTP, the same token and server discovery as today, and the same
pattern as the dashboard (SSE for server→client, POST for client→server). No new dependency.

| Route | Purpose |
|---|---|
| `POST /v1/runs` | Like ACP `session/new`: cwd, agent, account, model, preset id, client tools (below), instruction sections. Returns the session id. |
| `POST /v1/runs/{id}/prompt` | Like ACP `session/prompt`: prompt blocks including attachments, model (it may change), and instruction sections if they changed. Responds with an SSE stream of this turn's events, ending with the stop reason. |
| `POST /v1/runs/{id}/replies` | Client answers to server requests in the stream (permission, client tool result, edit ack), keyed by request id. |
| `POST /v1/runs/{id}/cancel` | Like ACP `session/cancel`. It cascades to every child (below). |
| `GET /v1/runs/{id}` | The session's stored event log, for history replay. |
| `GET /v1/runs/options` | Agents, accounts, models, presets, and each agent's subagent model reach, for the client's pickers. |

**Stream events:** ACP `session/update` kinds (`agent_message_chunk`, `agent_thought_chunk`,
`tool_call`, `tool_call_update`, `plan`, usage), normalized by each adapter so every agent looks the
same. Additions:

- `subagent`: start / update / end, with child session id, agent, model, task title, and whether it
  ran natively or through the hub. Child tool calls carry their child session id, so the client can
  nest them.
- `edit`: one file change with path, before and after content (or a delete or create marker), and the
  owning tool call. See "Edits" below.
- `terminal_output`: for an agent-owned command that still runs (presets that keep the agent's
  shell). It is final output only and labelled as such.

**Server→client requests (answered through `/replies`):**

- `permission`: neutral title, kind (`edit` / `execute` / `fetch` / `other`), detail (paths or command),
  options (allow once / allow for session / reject). It replaces today's auto-approval, for the Agent Runs API
  sessions only.
- `client_tool_call`: tool name exactly as the client listed it, input, and the calling child
  session if any. The client runs it and returns the result.

**Client tools at `session/new`:** name, description, input schema, and neutral hints the client
fills in: `category` (`read` / `edit` / `execute` / `search` / `fetch` / `other`), and `liveExecute`
for a tool that runs shell commands with live output. The Agent Runs API never interprets names. It uses
categories to drop client tools that duplicate an agent built-in the preset keeps on. A preset whose
shell is `client` turns the agent's shell off and offers the client's `execute` tools instead.

### Tool presets

- A preset is neutral data: a name, plus for each built-in **tool group** of the agent `on` / `off`,
  plus `shell: agent | client | off`. `registry/agents.json` lists each agent's groups in neutral
  categories (Claude and Antigravity per tool, Codex per feature group). Each adapter translates a
  preset into its agent's switches: Claude's session tool list, Codex `CODEX_CONFIG`, and an
  Antigravity custom-agent file.
- Built-in presets:
  - **Agent tools** (default): built-ins on, `shell: client`. VS Code's terminal replaces the agent's
    shell for live output and VS Code's approvals. For Codex this also turns its file reads into
    terminal commands (accepted by the user).
  - **VS Code tools**: built-ins off, which is today's behaviour.
  - In both presets, **Codex's and Antigravity's own subagent tools are off**, so their children go
    through the hub tool (G2, G3). Claude keeps its own.
- Presets are **global names with contents for each agent** (my call). "Agent tools" and "VS Code
  tools" exist for every agent. A user preset defines contents for the agents it names; any agent it
  doesn't name falls back to that agent's "Agent tools". So the Tools dropdown shows the same list
  whatever model is picked, and a cross-agent child runs the parent's preset name using its own
  agent's contents.
- User presets live in hub settings and are listed in `GET /v1/runs/options`. V1 edits them in
  the settings file. A dashboard editor comes later (my call).
- **Process lanes:** a session runs in the agent process keyed by (agent, account, preset launch
  config). Claude shares one process across presets. Codex and Antigravity get one process per preset
  in use. The existing session cap (`maxChatSessions`) counts sessions across all lanes, and the
  existing idle shutdown stops idle lanes. There is no separate lane limit (my call): a lane exists
  only while a preset is in use, so the number of processes is bounded by the presets actually being
  used.

### Permissions and approvals

- In runs `agentClient` forwards `session/request_permission` as a `permission`
  request instead of auto-approving. The model-picker route keeps auto-approval. Which happens is a
  per-session choice the engine passes in; it never depends on which client is connected.
- The Agent Runs view shows it with `vscode.lm.invokeTool('vscode_get_confirmation', { title, message,
  confirmationType: 'basic' }, token)`, the card Copilot's own CLI session uses. Shell commands never
  reach this path in the default preset, because they run through `run_in_terminal`, whose approval
  card, allow-for-session menu and auto-approve rules are VS Code's own (all verified).
- **The Agent Runs view follows VS Code's own approval rules, as Copilot does** (my call, from decision 4):
  - Edits are approved without a card unless VS Code's edit auto-approve rules ask for one (for
    example on sensitive files). Review happens through Keep/Undo.
  - `request.permissionLevel` and global auto-approve approve everything when they are on.
  - Fetches and other kinds show the confirmation card.
  - The Agent Runs view never asks where Copilot would not.
- **Allow-for-session comes from VS Code (G7 passed).** The basic confirmation card's primary button
  is "Allow in this Session". Its menu offers Allow Once, Allow in this Workspace and Always Allow. A
  second identical request was answered "yes" in 15 ms with no card. The Agent Runs view keeps no
  approval memory of its own.

### Live terminal

With `shell: client`, the agent calls the client's `run_in_terminal` (plus `get_terminal_output`,
`send_to_terminal`, `kill_terminal`) through the existing MCP bridge (`src/engine/mcp/bridge.ts`).
The Agent Runs API turns the call into a `client_tool_call`. The Agent Runs view calls `vscode.lm.invokeTool(name, { input,
toolInvocationToken })`, and VS Code draws its own live terminal card and approval card. Verified: each
line appeared 72–332 ms after it was printed.

### Edits and Keep/Undo

The Agent Runs view wraps every agent edit in `stream.externalEdit(uri, cb)` so VS Code checkpoints it. The hard part
is the boundary: a tool-call notification is not a barrier, so the agent may have written the file
before the Agent Runs view starts the callback. Design rule: **The Agent Runs API reports each change as an `edit` event
with before and after content.** the Agent Runs view then makes the change itself inside `externalEdit`: it writes
`before` if the file on disk differs, then writes `after` inside the callback. This works whether or
not the agent already wrote, and needs no agent cooperation.

**Source of the content: ACP `diff` blocks (G1).**
- None of the three agents writes through the client's file system, even when it is offered.
- All three put old and new text in the tool call's `diff` content. The timing differs:
  - Claude: in the `pending` tool call, before the write.
  - Codex: with `in_progress`, before the write.
  - Antigravity: only in `completed`, after the write.
- The rule above (write `before`, then `after` inside the callback) needs no barrier, so late diffs
  work too.
- What `oldText` holds (settled in plan 4):

  | Agent | `oldText` |
  |---|---|
  | Claude | The changed snippet. |
  | Codex | The whole file. |
  | Antigravity | The whole file, plus one extra trailing newline. |

- **How it was built (plan 4):** the server reads the file when a tool call first names it, and again
  when the call completes. It emits the `edit` event before the update that completes the call.
  - `before` is that first snapshot.
  - A diff is reversed only when the snapshot was taken after the write, which is Antigravity's case.
- **The view applies an edit only after the agent's call has completed**, so it never writes a file
  the agent is about to edit. Writing earlier would make the agent's own Edit fail.
- **Edits run one at a time.** A client tool call or a permission answer waits for the edits queued
  before it.
- **History draws edits as Copilot's CLI session does:**
  - The view keeps the id that `externalEdit` returns for each tool call. Each prompt carries VS
    Code's request id, and the run log keeps it.
  - On reopen, each turn is restored under its original request id. Each edit is then drawn as a
    codeblock pill with that edit id, which finds VS Code's own checkpoint and its `+/-` counts.

### Subagents (hybrid)

- **Hub route: the `task` family (revised with the user, 2026-12-01).** The hub offers every agent the
  same subagent tools that the Copilot CLI agent has built in, under the same names and with the same
  behaviour. Models already know this shape. Copilot CLI's own tools live inside its program and no
  client or server can call them, so the hub implements the family itself, client-neutrally, in
  `src/engine`. The tools reach the agent through the run's MCP bridge as hub-owned tools, next to the
  client's tools.

  | Tool | What it does |
  |---|---|
  | `task(name, description, prompt, model?, reasoning_effort?, mode)` | Opens a child run. `mode: sync` waits and returns the child's final answer. `mode: background` returns an `agent_id` at once. |
  | `read_agent(agent_id, since_turn?, wait?, timeout?)` | The child's status (running, idle, completed, failed, cancelled) and its turns. With `wait`, it blocks until the child is idle or the timeout passes. |
  | `write_agent(agent_id, message)` | Sends an idle child a follow-up, which becomes its next turn. The child keeps its context. |
  | `list_agents()` | This run's children, with their ids, names, models and statuses. |
  | `stop_agent(agent_id)` | Cancels a running child. |

  - **Which agent runs a child:** `model` is a hub model id such as `codex/gpt-6.1-sol`. It defaults to
    the parent's model. Any enabled hub agent can run a child, using its own tools and the parent's
    preset name with that agent's contents.
  - **Where a child runs:** in the parent's folder, with the parent's client tools.
  - **What a child returns:** its final answer is the tool result (`sync`) or what `read_agent`
    returns (`background`).
  - **How a child's events reach the client:** they travel in the parent's turn stream, tagged with
    the child's id. That covers its updates, permissions, client tool calls and edits. The client
    answers them as it answers the parent's.
  - **Background children outlive the agent's reply but not the client's turn (my call).** When the
    parent's prompt ends while background children still run, the turn stays open. As each child
    finishes, the hub sends the parent a short neutral notice naming the child, as a new prompt in
    the same turn, the way Copilot CLI wakes its agent. The turn ends once the parent has replied
    and no child is running. Stopping the turn stops every child.
  - **The `task` description:** it lists the enabled agents and models, and says which models the
    agent's native subagent tool already reaches.
- **Native route: Claude only in V1** (G2, G3).
  - Claude's adapter normalizes `subagent_update` and child-session tool calls into `subagent`
    events. Claude's native child can pick `haiku`, `sonnet` or `opus` (seen as
    `toolResponse.resolvedModel`).
  - Cancelling either the parent or the child stops the child.
  - Native child permission requests go through the same `permission` path.
  - Codex's native children ignore cancellation: their running command kept going after both a
    parent and a child cancel.
  - Antigravity's children send no completion signal; their result shows up only when asked again
    or through `session/load`.
  - Both are therefore turned off in presets, and their children use the hub route.
- **Routing:** a preference written into the tool description, not enforced.
- **Limits (my call):** depth 2, so a child may start children of its own but theirs may not. At most
  3 children run at once per root run; a `task` beyond that waits for a slot. Edits made by children
  go through the same one-at-a-time edit queue as the parent's.
- **Cancel:** cancelling the parent explicitly cancels every tracked child by id, both hub and native.
  It never assumes an agent cascades. A child that is denied or cancelled reports back to its parent
  so the parent never waits forever (seen with Codex).
- **How a child looks (user: "ditto Copilot style"):** the Agent Runs view renders each child as
  VS Code's subagent card (`ChatSubagentToolInvocationData`, with `enablePartialUpdate` on both parent
  and child). The child's tool calls are nested inside it through `subAgentInvocationId`, which is the
  id of the `task` call. This applies to hub children and to Claude's native ones. `read_agent`,
  `write_agent`, `list_agents` and `stop_agent` show as small cards that name the child.
- **VS Code's `runSubagent` is not offered** in ACP Hub chats. It runs children on the Local
  harness's agent, which the `task` family replaces. The view leaves it out of the client tools.

### History

**My call:** The Agent Runs API stores each session's normalized event log in the hub's own store, under
`src/engine/store`, next to existing chat state. `GET /v1/runs/{id}` returns it. On reopen the Agent Runs view
rebuilds real turns from it, using the `ChatRequestTurn2` / `ChatResponseTurn2` shapes noted in the
brainstorm. Continuing the conversation uses the agent's own session resume or fork, the same as the
engine does today. Hub-kept events are used instead of agent replay because they are identical
across agents and already include the hub's own subagent and edit events.

### Agent Runs view (VS Code client)

- Code lives only in `src/hosts/vscode/agentRuns/`. The entry point is `src/extension.native.ts`, which
  activates everything `src/extension.ts` does and then registers the Agent Runs view inside a try/catch.
- It registers: the `chatSessions` contribution (`canDelegate: true`), a chat participant whose id
  equals the session type, an item controller, a content provider, and models through
  `targetChatSessionType`. It resolves models at startup. All of these were spike gotchas.
- Dropdown 1: **Tools** preset. Dropdown 2: unused in V1 (my call). Both lock after the first message.
- Model, preset and account come from the request's model and dropdowns. The model picker can't be
  locked (my call, matching how the model-picker route behaves today):
  - Switching to another model **of the same agent** applies to the next turn.
  - Switching to **another agent's** model keeps the same run and history. Behind it,
    a new agent session continues from the rebuilt transcript, using the engine's existing `rebuild`
    continuation.
  - The preset stays locked across the switch.
- VS Code tools come from `request.tools`. The chat's own tool picker controls that map. The
  Customizations panel's group switches do not (G4).
- VS Code's API cannot tell whether a listed tool has an implementation (G5). The view therefore
  offers every enabled tool (my call). When a call fails with "does not have an implementation
  registered", it returns a tool error to the agent and drops that tool for the rest of the run.
- Event mapping:
  - message chunks → markdown and thinking parts
  - `tool_call` and update → `ChatToolInvocationPart` (`invocationMessage` / `pastTenseMessage` /
    `isComplete`)
  - `subagent` → subagent card
  - `edit` → `externalEdit`
  - `permission` → confirmation tool
  - `client_tool_call` → `lm.invokeTool`
  - Native Cancel → `/cancel`
- **Fallback:** if any proposed call throws "CANNOT use API proposal", the Agent Runs view logs it once, skips
  registration, and shows one notice with the exact `argv.json` line. Everything else works like the
  Marketplace build. This is verified.

### Packaging and release

- The Marketplace build is unchanged: `src/extension.ts` → `dist/extension.js`, today's
  `package.json`.
- The native build (`esbuild.js --native`) bundles `src/extension.native.ts` → `dist/extension.js`
  and merges `package.native.json` (`enabledApiProposals`, the `chatSessions` contribution) into the
  packaged manifest. Same extension ID and version. Both builds ship the same `dist/server.js`.
- Guard tests:
  - The Marketplace `dist/extension.js` contains no Agent Runs view code: no `agentRuns/` module and no proposed-API
    names such as `createChatSessionItemController`.
  - `dist/server.js` contains no VS Code tool names (`run_in_terminal`, `vscode_get_confirmation`,
    …). This extends `serverBundle.test.ts`.
- `release.yml` keeps publishing the Marketplace VSIX. It also creates a GitHub Release for the
  version and attaches the native VSIX, which needs `contents: write` for that job. The README explains
  installing it, the `argv.json` line, and turning off Marketplace auto-update for this extension.

## Technical gates

Checked on 2026-11-30 and 2026-12-01 by plan 1
([../plans/2026-11-30-agent-runs-1-technical-checks.md](../plans/2026-11-30-agent-runs-1-technical-checks.md)).
The evidence is in the brainstorm record. The design above already reflects every result.

| Gate | Question | Result |
|---|---|---|
| G1 | A source of before and after content for each agent's edits. | **Diff blocks for all three.** No agent uses the client's file system. Antigravity's diff arrives only after the write, which the before-then-after rule handles. Plan 4 found that Claude sends a snippet while Codex and Antigravity send the whole file. Edits were checked live with Keep/Undo and history on 2026-12-01. |
| G2 | Native child cancellation and model selection (Claude, Codex). | **Claude passes.** Cancelling the parent or the child stops it, and it can reach haiku and opus. **Codex fails:** its child's command kept running after both cancels, so its native subagent tool is off and children use the hub tool. Codex could pick a child model (`gpt-6-luna`), but that no longer matters. |
| G3 | Antigravity native child tracking and completion. | **Partial, so the fallback applies.** There is no completion signal, and the answer arrives only through a follow-up or `session/load`. Its native subagent tool is off and children use the hub tool. |
| G4 | The Customizations panel's tool toggles reach `request.tools`. | **Fails, fallback applies.** The panel switches only whole groups, and switching "VS Code" off left the run's 25 tools on. The chat tool picker is the control. |
| G5 | Offer only VS Code tools that have an implementation. | **No API signal.** The only sign is the `invokeTool` error. The view offers every enabled tool and drops one after that error (my call, instead of a fixed allow-list). |
| G6 | History rebuilt from the event log renders real turns. | **Passes** (plan 3, Task 10, 2026-12-01). After a window reload the reopened chat showed both turns with their tool cards, rebuilt from the run logs. |
| G7 | The confirmation card offers allow-for-session for non-terminal requests. | **Passes.** "Allow in this Session" is the card's main button, and a repeat request was approved in 15 ms with no card. |

**Risk found in G1:** Codex's `apply_patch` was slow or stalled in 4 of 5 edit runs, and the turn
ended before the edit. The one edit that landed took about 130 s after its diff. Plan 6 (Codex lanes)
starts by reproducing this outside the probe.

## Decided after review (user, 2026-11-30)

1. **What the agent is told.** In ACP Hub sessions the agent keeps its **own system prompt**, because
   that prompt describes its own tools. `replaceSystemPrompt` does not apply to these sessions. The Agent Runs view
   adds, as neutral fields on `session/new` and `session/prompt`:
   - the user's **VS Code instruction files**, as `instructions` sections, the same neutral shape as
     `AcpRequestExtras`;
   - **attachments** (`request.references`: files, selections), as ACP resource or content blocks.

   Copilot's own system prompt and tool descriptions are not sent. The server applies instructions
   through each adapter's existing mechanism for appending instructions, and writes no text of its
   own.
2. **Codex default preset uses `shell: client`**, the same as the other agents: live output and
   Copilot approvals, accepting that Codex's file reads appear as terminal cards.

## Left to the builder

- Exact route payloads, SSE framing and reply timeouts, within the shapes above.
- The module layout inside `src/engine/agentRuns/` and `src/hosts/vscode/agentRuns/`.
- Normalization code per adapter, and event-log retention.
- Unit tests against the mock agent for the Agent Runs API. Probe-style integration checks for the Agent Runs view, reusing
  `run-probe.js` patterns (visible window, isolated profile).
- Phase order. Suggested: gates → the Agent Runs API + the Agent Runs view with Claude (text, tool cards, permissions) →
  live terminal and client tools → edits → subagents → Codex and Antigravity lanes → packaging and
  release.
