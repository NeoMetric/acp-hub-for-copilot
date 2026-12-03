# AHP hub tool groups and session tools: design

Status: **approved by the owner on 2026-12-04.**

## Intent

On the AHP path the hub already gives every agent tools of its own, through the one MCP connection it opens per run: `task_complete` (Autopilot) and the subagent tools (`task`, `read_agent`, `write_agent`, `list_agents`, `stop_agent`). They are hard-wired in `RunService.create`, and the Settings → Agent host page doesn't show them.

The owner wants:

1. **Session tools in hub chats**, copied from VS Code's own agent host the way the subagent tools were copied from Copilot: same names, same input shapes. An agent in a hub chat can then start new work in the current session or in a separate session in another folder, look at other sessions, message them, and tidy them up.
2. **One generic mechanism for the hub's own tools**, so every ACP agent added later gets them without new code, and so new hub tools later (the owner's "hub as an AI gateway" direction) slot in the same way.
3. **The hub's tools shown in Settings → Agent host**, in each agent's panel, as groups like the agent's own: Autopilot and Subagents marked required, Sessions with a switch.

## Background: what the spike showed

A throwaway build (branch `spike/create-session-render`, one commit) added a `create_session` that made a chat in the caller's session and started it. Findings, confirmed in VS Code's source (`src/vs/platform/agentHost/node/shared/sessionServerTools.ts`, `src/vs/workbench/contrib/chat/browser/agentSessions/agentHost/stateToProgressAdapter.ts`, `.../agentHostSessionListStore.ts`, `.../remoteAgentHost/remoteAgentHostChatContribution.ts`):

- **A second chat in a session shows nested in VS Code's session list** when the hub advertises `capabilities.multipleChats` on its agent and the chat's `origin` is **not** `tool`. VS Code treats a `tool`-origin chat as a subagent's worker chat and leaves it out of lists. VS Code's own `create_session` makes an ordinary peer chat, whose first message has `origin.kind: 'agent'`.
- **The "chat created" pill cannot come from the hub.** VS Code draws it client-side, only when the tool's name is `create_session` (or ends in `__create_session`) **and** its output text holds an `agent-host-session://…` link. That scheme and its `connectionAuthority` are VS Code's own; writing them from the server breaks the client-neutral rule. Not built here.
- **Hub sessions appear in every VS Code window.** VS Code builds a remote agent host's session list with `filterToWorkspace: false`. Nothing the hub sends changes that. Not built here.
- **VS Code's tool switches don't reach hub chats.** VS Code sends its tools with no on/off flag. Not built here.

## Goals

1. A generic **hub tool group** mechanism in the engine. Autopilot, Subagents and Sessions are its three groups. Every agent run gets the groups through the same code, whatever the agent.
2. A **Sessions** group with nine tools copied from VS Code: `create_session`, `list_sessions`, `get_current_session`, `list_models`, `send_message`, `get_session_context`, `rename_chat`, `archive_chat`, `delete_session`.
3. Settings → Agent host shows an **"ACP Hub" section in every agent's panel**, with the three groups: Autopilot and Subagents required, Sessions switchable per agent account. An agent with no catalogue of its own still gets a panel.
4. The hub advertises `multipleChats: {}` and handles the client's `createChat` request, as the spec requires once that capability is advertised.
5. The hub consumes **queued messages** (`chat/pendingMessageSet` of kind `queued`) as the spec says it SHOULD: at once when the chat is idle, otherwise when its turn ends. `send_message` relies on this, and so does a client that queues a message while a turn runs.
6. `AGENTS.md` names the hub's own tool descriptions as allowed model text, kept neutral.
7. The chat-completions path stays byte-for-byte the same.

## Non-goals

- `set_workspace`, `isolate_session`, `move_session`, and `create_session`'s `worktree: true`. They need worktrees and moving chats; they get their own design later.
- `capabilities.multipleWorkingDirectories`. Without it, a chat in the current session shares the session's folders (VS Code's own "shared workspace" variant of `create_session`), and `workspace` applies only to `independent` sessions.
- Steering (`send_message` with `delivery: "steer"`, and client messages of kind `steering`). ACP gives no way to put a message into a running turn.
- The pill, per-window session filtering, and VS Code's tool switches (all VS Code side).
- Forks and side chats (`multipleChats.fork` / `sideChat`), and `moveChat` / `disposeChat` for single chats.
- Publishing the hub's tools in `SessionState.serverTools`.
- Hub tools on the chat-completions path, and for API providers.
- Running the MCP servers VS Code sends in plugins (a separate design).

## Anti-goals

- Any VS Code knowledge in the server: no `agent-host-session://` links, no `openLink`, no `connectionAuthority`, no branches for one client.
- Per-agent code for hub tools. A new ACP agent gets every hub group with no change to the hub.
- A switch that silently does nothing: a Sessions switch that is off means the agent never sees the session tools in that account's new runs.
- Anything on the wire outside `@microsoft/agent-host-protocol` 1.1.0.

## Constraints

- `AGENTS.md`: the two paths stay apart; the AHP path is `src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`; `test/unit/pathBoundary.test.ts` must keep passing; the server stays client-neutral; the AHP path reads no agent setting and no common setting; an AHP setting gets its own keys.
- The switches live where the existing Agent host tool switches live: `ahp.tools.<accountId>` in the state store (`AgentHostTools`).
- The page is `src/ui/render.ts` and `media/sidebar.css`, under `DESIGN.md`.
- `/v1/runs` is dormant; it shares `RunService` and may see the groups, but nothing is built for it.

## Approaches

- **A. Session tools as a third special case.** Define the nine tools beside `task_complete` and the subagent tools in `RunService`, with a callback into the AHP host, as the spike did. Quick, but every later hub tool is another hand-written branch, and the Settings page would keep its own list of groups.
- **B. One generic hub tool group mechanism (chosen by the owner).** The engine keeps a list of hub tool groups. Each group says what it is, whether it is required, which tools it offers to a run, and runs them. `RunService` builds a run's hub tools from that list and the account's switches, and routes calls by group. The page draws the "ACP Hub" section from the same list. The session tools' code lives in `src/hosts/ahp`, which owns sessions and chats, and is registered as a group.

The owner chose B: "a generic approach, so I can use these on any new ACP agent I add."

## Design

### 1. Hub tool groups (engine)

A new module in `src/engine/agentRuns/` defines the group contract and a registry.

A **group** has:

- `id` (`autopilot`, `subagents`, `sessions`), `label`, and `required: boolean`.
- `toolsFor(run)`: the tool definitions it offers a run, or none. It gets what it needs to decide, such as the run's depth and the model list. Autopilot offers `task_complete` to every run. Subagents offers its five tools while `depth < MAX_SUBAGENT_DEPTH`, with today's model text. Sessions offers its nine tools to top-level runs (`depth === 0`) only.
- `call(run, name, input, signal, toolCallId?)`: runs one of its tools and returns a `ToolResult`.

`RunService`:

- Takes the registry and a `hubGroupsOff(accountId): string[]` through its deps.
- In `create`, builds `hubTools` from every group that is required or not switched off for `target.key`, in registry order. Autopilot and Subagents keep exactly the definitions, order and behaviour they have today. A hub tool still wins over a client tool of the same name.
- Routes a bridge call to the group that offered the tool. `callSubagentTool` becomes the Autopilot and Subagents groups' `call`; `matchCall` stays available to groups that need the agent's tool call id.
- Reads the switches only when a run opens, so a change applies to new runs and runs that reopen. No process restart, because hub tools are per run.

The Sessions group is registered by the AHP host when it installs (`TurnFlow.install` or the host's constructor), through a method on `RunService` or the registry. The engine never imports AHP code.

### 2. Settings → Agent host

- `AgentHostTools` lists every enabled agent account, not just those whose type has a catalogue in `registry/agents.json`. A panel whose agent has no catalogue shows only the ACP Hub section.
- Each panel gains an **"ACP Hub" section** after the agent's own groups, one row per hub group, with the tool names as the existing rows show them. Required groups look like the agent's required groups. Sessions has a switch (`data-action` like `setToolGroup`, with the group id). It is on by default.
- Switching a hub group off is stored in `ahp.tools.<accountId>` beside `offGroups` (for example `offHubGroups`), and does **not** restart the agent's process.
- The panel's off count and caption include hub groups.

### 3. The Sessions group

Implemented in `src/hosts/ahp` against `Sessions`, `TurnFlow` and `ChannelStore`. It finds the caller's chat from the run id (`TurnFlow.chatOfRun`). A call from a run without a top-level chat returns an error result.

Names, titles, input schemas and descriptions are copied from VS Code's `sessionServerToolDefinitions`, then made neutral:

- every `agent-host-session://` link and `openLink` becomes the hub's own session or chat URI (`ahp-session:/…`, `ahp-chat:/…`), returned as `session` and `chat` fields;
- `worktree`, `withPullRequest`, `unread`'s VS Code meaning and other fields the hub can't honour are left out of the schemas rather than ignored;
- `create_session` uses VS Code's shared-workspace variant: `relationship` required; `workspace` valid only for `independent`.

| Tool | Behaviour in the hub |
|---|---|
| `create_session` | `currentSession`: a new chat in the caller's session (origin `user`, first message origin `agent`), titled `title`, sharing the session's folders, started with `prompt` on `model` (default: the caller's model). `independent`: a new session, in `workspace` (absolute path, `file:` URI, or a folder of an existing hub session) or the caller's folder, announced with `root/sessionAdded`, its default chat started with `prompt`. Returns the new session and chat URIs. Limits: a chat made by `create_session` from a chat that was itself made that way counts one level deeper; at depth 3 the tool refuses. At most 50 chats or sessions made per session. |
| `list_sessions` | The hub's sessions as compact records: `session`, `title`, `status` name, `workingDirectories`, `createdAt`, `modifiedAt`, archived flag, and `chats` (each `chat`, `title`, `main`, `status`). Filters: `session`, `status`, `workspace`, `includeArchived`, `createdAfter`, `createdBefore`. |
| `get_current_session` | The caller's session as one such record. |
| `list_models` | `RunService.models()` grouped by agent, with each model's reasoning efforts. |
| `send_message` | `operation: send` with `delivery: queue` (default) sets a queued pending message on the target chat (a session URI means its default chat) and returns its `messageId` and `revision`. `replace` and `cancel` change or remove the caller's own pending message, checked by `expectedRevision`, and report `processing` or `completed` when it already started. `delivery: steer` returns an error saying steering isn't supported. Refuses the caller's own chat. |
| `get_session_context` | The target chat's recent turns from its state, at `summary`, `digest` or `full` detail, bounded like VS Code's (`transcriptLimit` default 10, max 50; reply pages of 8000 characters via `responseTurnId` / `responseOffset`), plus the caller's pending messages there. |
| `rename_chat` | Renames the caller's chat or `chat`: the chat's state and its session summary, and the session's title too when it is the default chat (the existing `renameChat` / `titleChat` logic). Title at most 200 characters. |
| `archive_chat` | `chat/isArchivedChanged` for a peer chat; `session/isArchivedChanged` when it names a default chat or a session. Refuses the caller's chat and the caller's session. |
| `delete_session` | Disposes the session as the client's `disposeSession` does. Refuses the caller's session. |

Starting a chat's first turn goes through the same path as a client's `chat/turnStarted` (the spike's approach: apply the action, then the turn-started hook), so the run, the title rule and the summary sync are the ordinary ones. A chat made by a tool never renames its session.

**What a chat or session made by `create_session` runs with** (designer's call):

- **Approval and mode** come from the caller chat's effective values (`approvalOf` / `modeOf`), written into the new chat's or session's config. A Manual chat can never start work under Allow all.
- **Client tools:** a peer chat shares its session's `activeClients`, so it gets the same client tools. An `independent` session has no active client until a client subscribes to it, so its agent starts without client tools. That is the spec's model: a client tool can only be called on a client that is in the session.
- **Client customizations:** an `independent` session's run is opened with the caller session's loaded plugins (folders and rules), so its agent keeps the client's skills and instructions.
- **Nobody watching:** a permission request in a chat no client watches waits, and the session's status shows input needed, as for any hub session.
- **`workspace`** is not restricted beyond being an existing local folder: the agent can already reach any folder through its own tools.

**Asking before a session tool runs** (designer's call; the owner left it open and went ahead with the recommended option): `delete_session` always asks, whatever the approval picker says. The hub answers the agent's own permission request for it with allow, as it does for `task_complete`, and raises its own confirmation on the turn before deleting, so there is exactly one card. A refusal returns an error result and deletes nothing. Every other session tool follows the chat's approval picker, like any other tool the agent calls. A group names the tools that confirm themselves; the engine gives a group's `call` a way to ask.

**Tools a client sends with the same names** (designer's call): today VS Code sends none of the session tools to hub chats (the 34 tools it sends were checked). A hub tool still wins over a client tool of the same name while its group is on. With Sessions off, a client tool of that name, from any client that sends one, is the client's own tool and passes through like any other.

### 4. Multiple chats

- `rootAgentsOf` adds `capabilities: { multipleChats: {} }` to the hub agent.
- A `createChat` handler: validates `channel` (a known session) and `chat` (an unused URI), refuses `source` (no fork or side chat), `workingDirectories` (no multiple-directories capability) and an unknown `provider`; adds the chat (origin `user`, the session's folders, `title`); then, when `initialMessage` is present, starts its first turn.
- Each session's summary keeps carrying every chat, as it does today.

### 5. Queued messages

When a `chat/pendingMessageSet` of kind `queued` lands on an idle chat, from a client or from `send_message`, the host starts a turn with that message and `queuedMessageId`. When a turn **completes normally** (`chat/turnComplete`), the next queued message, if any, starts the next turn, as the spec puts it ("naturally finishes"). Designer's call:

- A **cancelled** or **failed** turn starts nothing; the queue stays, so a message the user just stopped isn't sent behind their back. The next queued message starts when a new message is queued on the idle chat or the user sends one and that turn completes.
- After a **hub restart**, stored queued messages stay queued and follow the same rule.
- Steering entries stay as the reducer leaves them and are not consumed.

### 6. `AGENTS.md`

The AHP rule on model text becomes: the only model text the hub writes on the AHP path is the descriptions of its own tool groups (Autopilot, Subagents, Sessions), the Autopilot nudge and the handoff framing line, all neutral. A new tool group's text follows the same rule.

## Tests

- **Groups:** a run gets Autopilot and Subagents exactly as today, with the same definitions; Sessions appears only at depth 0 and only while not switched off for the account; a hub tool still wins over a client tool of the same name; calls reach the group that offered the tool; switching Sessions off changes the next run, not a running one, and restarts no process.
- **Panel:** an agent type with no catalogue gets a panel with only the ACP Hub section; required rows have no switch; the Sessions switch stores `offHubGroups` and the off count includes it.
- **Session tools:** one focused test per tool through the AHP host (`test/unit/ahp/`): peer chat with `user` origin and `agent` first message; independent session in a folder announced to clients; depth and breadth limits; `list_sessions` filters; `send_message` queue, replace, cancel, steer refusal, own-chat refusal; `get_session_context` bounds and paging; rename of a default chat renames the session, of a peer chat does not; archive and delete refusals for the caller's own chat and session; `delete_session` asks once under Allow all and under Manual, and deletes nothing when refused.
- **Inheritance:** a session made from a Manual chat is Manual; an independent session's run gets the caller session's plugin folders and rules and no client tools; a peer chat gets the session's client tools.
- **Spec:** root state advertises `multipleChats`; a cancelled or failed turn starts no queued message; `createChat` accepts a plain chat and refuses `source` and `workingDirectories`; a queued message on an idle chat starts a turn and is removed; one queued during a turn starts after it.
- **Paths:** the chat-completions tests pass untouched; `pathBoundary.test.ts` passes.

## Left to the builder

- File and type names for the group contract and registry, and how the AHP host registers the Sessions group.
- The exact neutral wording of each copied description.
- The JSON shape of each tool's result, within the fields listed above.
- How the panel lays out the ACP Hub section, reusing `.tool-group` and the existing row renderer.
- A `CHANGELOG.md` entry and README lines for the Settings page.
