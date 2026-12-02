# AHP host on the hub

Status: draft, awaiting approval. Branch `feat/ahp-host`, cut from `feat/agent-runs-subagents`.

## Intent

The user wants VS Code to draw every part of an ACP Hub agent session by itself: tool cards, the
terminal, edit pills with Keep/Undo, approvals, subagent pills with the side chat, history and the
Agents window. Then nobody here has to maintain a renderer for it. VS Code already does this for any
host that speaks the **Agent Host Protocol** (AHP, public spec v1.1.0,
microsoft.github.io/agent-host-protocol).

So the hub server gets a second front door for agent sessions: an AHP host. It sits next to the
existing HTTP API and runs on the same engine.

The user's own words that shaped this:

- "I don't want to manage my own custom renderer when VS Code does it for free."
- Keep `/v1/runs` and every line already written. The two routes run in parallel.
- "AHP only remains a bridge." The purity of the client/server divide must hold.
- A future frontend of their own, or an app talking to the hub in a container, must be able to
  use the same door.

## Goals

1. Any AHP client can connect to the hub and run Claude, Codex or Antigravity sessions. The agent
   uses its own tools, and the hub's subagent family (`task`, `read_agent`, `write_agent`,
   `list_agents`, `stop_agent`) is available as it is on `/v1/runs`.
2. In VS Code stable 1.148, those sessions render natively, with no rendering code of ours. That
   covers streamed text, reasoning, tool cards, terminal cards, approvals with the agent's options,
   edit pills (diff on click, Keep/Undo), subagent pills that open the child chat to the side,
   the session list, and history after a window reload.
3. The user's customizations reach the agent. VS Code sends them as plugins: installed plugins plus
   its "VS Code Synced Data" plugin with instructions, prompts, agents and skills. This includes
   the instruction files, from the first version.
4. The client's own tools reach the agent as client tools, the same as on `/v1/runs` (the hybrid
   route: the agent's own tools for its own work, the client's tools when it needs them).
5. Sessions survive a window reload and a hub restart, at least as readable history.
6. The extension's whole job for this route is to tell VS Code where the host is.

## Non-goals

- Removing or changing `/v1/runs`, the ACP Hub chat view (`src/hosts/vscode/agentRuns`), or the
  OpenAI-compatible endpoints. They stay as they are.
- Multiple user chats per session, forks, side chats started by the user, automations, canvases,
  changeset operations beyond what Keep/Undo needs, TCP channels, windowed delivery, MCP Apps.
- Client-side terminals the user types into (`createTerminal` from the client).
- Running hooks or MCP servers that a client's plugin carries.
- New agents. Any ACP agent could be added later the same way; this design covers the three the
  hub runs today.

## Anti-goals

These would make it a failure even if it worked:

- **Any knowledge of VS Code in the server.** That means no `vscode.*` or other VS Code `_meta`
  keys, no `toolKind`, `subagentChatUri` or similar rendering hints, no parsing of
  `vscode-synced-customization:` URIs, no `.github/instructions` or `*.prompt.md` conventions.
  The spike showed that standard AHP fields alone render correctly.
- **Text written by the hub for the model.** The server still writes no prompt text of its own.
- **A second engine.** The AHP host translates; it does not run agents itself.

## Constraints and facts

All of these were checked during the spike on 2026-12-01.

- **VS Code 1.148 stable** connects to a WebSocket AHP host and renders it natively. A scripted host
  (`%TEMP%\ahp-spike\host.mjs`) showed text, terminal, approval, edit pill and subagent pill, both
  with and without VS Code's `_meta` hints.
- **Windowed delivery:** VS Code offers it on every `subscribe`. A host that does not support it
  must ignore the offer and answer normally. Refusing it with an error leaves the session
  "not hydrated".
- **Registration:** `vscode.chat.registerRemoteAgentHost({ name, address, connectionToken })` is in
  the stable build as the proposed API `remoteAgentHost`. It adds the host to the Agents window
  and to editor windows. Editor windows otherwise dial only hosts listed in the workspace setting
  `chat.workspaceRemoteAgentHosts`; the user setting `chat.remoteAgentHosts` is for the Agents
  window only. The address may carry a path and a `tkn` query parameter.
- **What VS Code sends.** `createSession` carries `activeClient` with:
  - `tools`, which are VS Code's tools (browser, tests, tasks, usages);
  - `customizations`, which are plugins by URI: `file:` for installed plugins, and
    `vscode-synced-customization:` for the synced bundle.

  `chat/turnStarted` carries the message text, attachments and `model.id`. **No system prompt is
  sent.**
- **Plugin files** follow the Open Plugins layout: `rules/`, `commands/`, `agents/`, `skills/`.
  - **Probe, 2026-12-01:** AHP lets the server read a client-published URI with server-to-client
    `resourceRead` and `resourceList`. VS Code 1.148 answered both for `file:` plugins and for its
    `vscode-synced-customization:` bundle. The synced bundle held `.plugin/plugin.json`, `skills/`
    and `agents/`.
  - Installed plugins carry their manifests in per-vendor folders, such as
    `.claude-plugin/plugin.json`. A manifest may declare hooks and MCP servers inline.
- **No working folder (probe, 2026-12-01).** For a remote host, VS Code's editor chat sends
  `createSession` without `workingDirectories`, which means "the host chooses", and shows no folder
  picker.
  - VS Code's own Claude and Codex run in its **local** agent host, which shares the client's disk,
    so the window's folder is passed.
  - The Agents window has a folder picker that browses a remote host's disk.
  - The editor chat does render a host's enum session-config properties as chips
    (`enum`, `enumLabels`, `default`).
- **How each agent can take plugins:**
  - Claude's ACP adapter (v0.94) accepts `_meta.claudeCode.options.plugins`, which are local plugin
    folders loaded by the SDK. Skills, agents, commands and rules load natively.
  - Codex's ACP adapter has skills support. The hub turns Codex's own `plugins` feature off.
  - Antigravity has not been checked.
  - All three already accept a system prompt append (`systemPromptAppend` in `src/adapters`).
- **The engine already has the neutral event stream.** `RunService` emits `RunEventWire` events:
  - `update` (an ACP update), labelled with `clientTool`, `hubTool`, `parentToolCallId` and
    `subagent`;
  - `edit`, with before and after text;
  - `child`, for a subagent run's events;
  - `request`, for a permission or a client tool call;
  - `end` and `error`.

  It takes replies, cancel and close, and it stores a run log. A closed run refuses new prompts
  with `run_closed`.
- **Libraries:**
  - `@microsoft/agent-host-protocol` (MIT) ships the wire types and the official reducers, which
    the spike used to keep state.
  - `ws` (MIT) is the WebSocket server.
  - The hub server is a node `http.Server` (`src/hosts/http/server.ts`), so a WebSocket upgrade can
    share its port.

## Approaches considered

- **A. The bridge inside the hub server (chosen by the user).** A new `src/hosts/ahp` translates
  between AHP and the engine, the way `src/hosts/http` does for the OpenAI API and `/v1/runs`. How
  each agent loads a plugin goes in `src/adapters`. Any AHP client can reach the hub directly. The
  server learns a public protocol, not a client.
- **B. The bridge inside the VS Code extension.** The extension runs an AHP host that translates to
  `/v1/runs`. Only VS Code benefits, `/v1/runs` would have to grow to carry plugins and client
  tools, and it works only while the extension runs.
- **C. A standalone bridge process.** It is server-neutral too, but it is one more process to ship
  and keep in step, and every AHP feature must first fit through `/v1/runs`.

The user picked A: "Let's go with A."

## Design

### Shape

```
AHP client (VS Code, own frontend, app)  ──WebSocket /ahp──►  src/hosts/ahp  ──►  RunService (engine)
                                                              │                     │
                                                              │                     └─► adapters ─► ACP agents
                                                              └─► AHP session store (hub store)
```

- **`src/hosts/ahp`** is a new server folder, bundled into `dist/server.js`. It holds:
  - the WebSocket endpoint;
  - JSON-RPC handling;
  - channel state kept with the official reducers;
  - the translation in both directions;
  - the AHP session catalog.

  It depends on the engine. The engine does not depend on it.
- **Same port as the HTTP server.** The endpoint is an upgrade at path `/ahp`. The token is the
  hub's existing bearer token, taken from the `tkn` query parameter or an `Authorization` header and
  checked before the upgrade completes. Bind address and token rules are the HTTP server's own.
- **`src/composition`** wires the AHP host when a `RunService` exists, like the `/v1/runs` route.

### Root state: agents and models

- Each enabled run target becomes one `AgentInfo`: each agent, and each extra account of it. Its
  `provider` is the target key, and it uses the target's display name. Its `models` are the models
  the hub already lists for that target. Since the model id already names the account, the
  account is chosen by choosing the agent.
- `capabilities` stay minimal: one chat per session, one working directory.
- **Session config (my call):** `resolveSessionConfig` returns a schema with two enum properties,
  which VS Code renders as chips. Both are locked after the session is created
  (`sessionMutable` stays unset).
  - **`preset`:** the presets the target offers. The default is `agent-tools` when offered,
    otherwise `client-tools`.
  - **`folder`:** see Working folder.

### Working folder (user: "A")

- **`createSession`** uses the first of `workingDirectories` when a client sends it, as AHP
  intends. Otherwise it uses the `folder` config value, and otherwise that property's default. With
  none of these, it fails with `InvalidParams` and the message "Choose a folder for the session."
- **Client folders,** a new neutral HTTP route `PUT /v1/client/folders` with body
  `{ clientId: string; folders: string[] }` (absolute paths). It tells the server which folders a
  client is working in.
  - The server keeps the latest report per client, in memory, with its time.
  - An empty `folders` forgets that client.
- **The `folder` property's values:**
  - First, the folders of every report, the most recent report first.
  - Then the working folders of stored sessions, the most recent first.
  - No duplicates, capped at 20.
  - `enumLabels` is each folder's last path segment, and `enumDescriptions` is the full path.
  - The default is the first folder of the most recent report.
- **The VS Code extension reports** its window's workspace folders on activation, whenever the
  window gains focus, and whenever the folders change. Its `clientId` is `vscode.env.sessionId`.
  So the default is the window the user last focused, which is the one they are typing in.

### Sessions and chats

- **`createSession`** records the session and its default chat. It opens no run yet.
- **The first `chat/turnStarted`** opens a run with:
  - the model from `message.model`, or the agent's default;
  - the preset from the session config;
  - the session's working folder;
  - the client tools;
  - the plugins (below).

  Each later turn prompts the same run. A turn's `model` may change the model, as `RunPromptWire`
  allows.
- **Each AHP session maps to one root run at a time.** The map is kept in the AHP session store.
- **`chat/turnCancelled`** cancels the run's turn. `disposeSession` closes the run.
- **Persistence:** the AHP session store sits in the hub's store next to the run logs. It holds the
  session catalog, each chat's state (turns), and the run ids, so `listSessions`, `subscribe` and
  `fetchTurns` work after a hub restart. Turns are written when they end. A turn that is running
  when the hub stops is finished on restart as an error part.
- **Continuing after the run is gone** (idle close, hub restart; my call): the next turn opens a new
  run. It resumes the agent's own session through ACP `session/load` when the agent supports it.
  When it doesn't, the run starts fresh and the chat shows a system notification that the agent
  starts without the earlier context. The hub never replays a transcript as prompt text.

### Turn translation (engine events → AHP actions)

| Engine event | AHP actions |
|---|---|
| `update` `agent_message_chunk` | markdown `chat/responsePart`, then `chat/delta` |
| `update` `agent_thought_chunk` | reasoning part, then `chat/reasoning` |
| `update` `tool_call` | `chat/toolCallStart`, then `chat/toolCallReady` with `confirmed: not-needed` and the input |
| `update` `tool_call_update` | `chat/toolCallContentChanged` while running; `chat/toolCallComplete` on `completed` or `failed` |
| `request` `permission` | `chat/toolCallReady` without `confirmed`, with `confirmationTitle` and `options` mapped from the ACP option kinds; `chat/toolCallConfirmed` replies with the chosen option |
| `request` `client_tool_call` | a tool call with `contributor: { kind: client }`; the client runs it and dispatches `chat/toolCallComplete`, which becomes the tool result reply |
| `edit` | a `fileEdit` content block on that tool call's completion, with before and after served through `resourceRead` |
| `child`, and `update` with `subagent` | a child chat (below) |
| `end` | `chat/turnComplete`, or `chat/turnCancelled` when cancelled |
| `error` | an error part, then the turn ends |

- **Shell commands** (a tool call of kind `execute`): the call carries a `terminal` content block
  pointing at an `ahp-terminal:` channel. The command's output goes to that channel, and
  `result.preview` and the exit code are filled in on completion.
- **Edits:**
  - Before and after text are kept per tool call and served under a host-owned URI scheme.
  - `resourceRead`, `resourceWrite`, `resourceList` and `resourceResolve` on `file:` URIs are
    limited to the session's working directory, so Keep/Undo and opening the file work.
- **Display names and messages** for tool calls come from the ACP `title` and `kind`, the same data
  the Agent Runs view uses. There are no client-specific hints.

### Subagents

- **A hub child run** (a `task` call) becomes a chat in the same session:
  - `session/chatAdded` with `origin: { kind: tool, chat, toolCallId }`;
  - the parent's `task` tool call carries a `subagent` content block whose `resource` is that chat.

  The child's events go to the child chat. This is how VS Code draws the pill and opens the child
  to the side, as the spike showed.
- **Claude's native `Agent` subagent** gets the same treatment. Events with a `parentToolCallId`
  go to a child chat created for that tool call.
- `read_agent`, `write_agent`, `list_agents` and `stop_agent` are ordinary tool calls.
- Permission requests from a child are pending confirmations on the child chat.

### Client tools

- `activeClient.tools` becomes the run's client tools: name, description and input schema.
- **Category (my call):** every AHP client tool is `other`, so every preset offers all of them.
  - In the spike, none of VS Code's 16 tools carried annotations.
  - VS Code already leaves out tools that overlap an agent's own: no read, edit or terminal tools
    were sent.
- No AHP client tool is `liveExecute`. That flag marks a client terminal and switches off the
  agent's own shell, and VS Code sends no terminal tool (live check).
- `session/activeClientSet` updates the tools for the next turn.

### Customizations: plugins and instructions

- **What gets loaded:** each turn's run is opened with the plugins in `activeClient.customizations`
  that are enabled. The hub treats each one as an Open Plugins package with an opaque URI. It
  doesn't know which client made it.
- **Reading:**
  - The hub copies each plugin into a per-session folder in the hub's own storage, reading it from
    the client with server-to-client `resourceList` and `resourceRead`. This works whether the hub
    is local or in a container.
  - The `nonce` decides when to fetch again.
  - Children are reported in `SessionState.customizations`, with a load state, so the client can
    show what loaded.
- **What is copied (user: "safe"):** only `skills/`, `agents/`, `commands/` and `rules/`.
  - Hooks, MCP servers and any other parts are not copied and never run on the hub.
  - The hub writes a manifest of its own, `.claude-plugin/plugin.json`, holding only the plugin's
    `name`, `description` and `version`, read from whichever manifest the plugin has. So no
    manifest field that declares hooks or servers can survive.
  - The copy is reported in `SessionState.customizations` with its children.
- **Rules, for every agent:** every enabled rule file of every enabled plugin is folded into
  `systemPromptAppend`, in plugin order. Each file goes in verbatim, frontmatter included, so scoping
  such as `applyTo` stays in the client's own words. The joining between files is whitespace only.
  This applies to Claude too, because Claude's plugin loader doesn't read `rules/` (its plugins
  provide commands, agents, skills and hooks).
- **The rest of a plugin, per agent:** this is agent knowledge, so it goes in `src/adapters` as an
  optional adapter capability.
  - **Claude:** each copied plugin folder goes to the adapter through
    `_meta.claudeCode.options.plugins`, so skills, agents and commands load natively.
  - **Codex and Antigravity (V1):** only the rules fold. Native skills are left for later.
- **Prompt rule.** The client-owned system prompt design
  (`2026-11-22-client-owned-system-prompt-design.md`) and `.github/copilot-instructions.md` get one
  addition. A client may send its customizations as AHP plugins, and the server hands them to each
  agent through that agent's own mechanism. The server still writes no text of its own.

### The VS Code side

- `src/hosts/vscode` gets one small module. When the hub server is running, it calls
  `vscode.chat.registerRemoteAgentHost({ name: 'ACP Hub', address: 'ws://127.0.0.1:<port>/ahp', connectionToken })`.
  It registers again when the port or token changes.
- It is a separate `remoteAgentHost` proposal, added to the native build's proposals.
- If the API is missing, it does nothing and logs once.
- The ACP Hub chat view stays as it is. The user sees both: the existing "ACP Hub" session type, and
  the hub's agents under the AHP host.

### Testing

- **AHP host unit tests:** scripted engine events in, exact AHP actions out. The engine is driven
  by the existing mock ACP agent (`test/fixtures/mock-acp-agent.cjs`).
- **A protocol round trip** over a real WebSocket, using the official TypeScript client from
  `@microsoft/agent-host-protocol` as the client. It covers:
  - handshake;
  - declining windowed delivery;
  - create, turn, approval, client tool, edit, subagent;
  - reconnect;
  - restart with history.
- **Adapter tests** for plugin loading: Claude `_meta`, and the rules fold.
- **A live check in the isolated VS Code window,** with real Claude, Codex and Antigravity. It
  repeats the spike's checklist and adds instructions taking effect, a cross-agent `task` child,
  reload, and a hub restart.

## Decided in conversation

- AHP replaces nothing. `/v1/runs` and the ACP Hub chat view are kept, and the two run in parallel.
- The bridge goes in the hub server (A), so any AHP client can use the hub.
- Instruction files are included from the first version. VS Code bundles them; the hub only
  receives a plugin.
- The server stays client-neutral. It uses only standard AHP fields, and VS Code is one client
  among many.
- Only the safe part of a plugin is loaded: skills, agents, commands and rules. Hooks and MCP
  servers from a client never run on the hub.
- The working folder (option A): the VS Code extension reports its window's folders over a neutral
  route, and the hub offers them in a Folder chip that defaults to the window last focused.
- Stick with ACP adapters for the agents. A native driver is added only if ACP stops serving a
  need.

## My calls (check these)

1. The same port as the HTTP server, at path `/ahp`, with the existing bearer token.
2. Each account is its own agent entry. Preset and folder are offered as session config chips,
   locked once the session exists.
3. A run opens on the first turn, not on `createSession`.
4. Continuing after a run is gone uses `session/load` where the agent supports it; otherwise the
   session starts fresh with a visible notice.
5. Every AHP client tool is category `other`, so no preset hides one.
6. Plugins are copied into hub storage through the client, and never read straight from the
   client's paths.
7. Rule files are folded verbatim into the system prompt for every agent. Claude also loads skills,
   agents and commands natively. Codex and Antigravity get only the rules in V1.
8. The official reducers keep the host's channel state, and turns are saved when they end.

## Left to the builder

- Module layout inside `src/hosts/ahp`, and the store format.
- The URI scheme for edit contents, and the terminal channel naming.
- How ACP permission option kinds map to AHP confirmation option kinds and groups.
- Reconnect replay buffer size; snapshot recovery is fine when the gap is too old.
- Whether `ping` and other housekeeping methods need more than a minimal answer.
- Which unsupported methods answer `Method not found`.

## Open questions

- Can Antigravity load skills natively? Until checked, it gets the rules fold.
- The synced bundle's `rules/` folder was not seen in the probe, because the test workspace had no
  instruction files. The live check proves that an instructions file reaches the agent.
