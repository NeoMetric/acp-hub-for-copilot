# AHP tools page and context usage: design

Date: 2026-12-02. Branch: `feat/ahp-host`. Builds on `2026-12-02-ahp-one-agent-and-pickers-design.md`.

## Why

The live check of the AHP path surfaced two gaps.

1. **No context meter.** On the chat-completions path the client shows how full the context is. On the AHP path it shows nothing: the agents send `usage_update` (`used`, `size`), and the hub drops it.
2. **Built-in tools nobody can control.** On the AHP path each agent runs with its own tools, and the client can't see or switch them. Codex offered the model over 200 tools in one chat: its own tools plus 11 apps from the user's ChatGPT account (GitHub, InVideo, Pets, ...). They fill the context, and nothing turns them off.

The user wants the hub's control page to own this, on a page of its own, apart from the Agents page, and for the AHP path only. Chat completions never carries agent tools.

## Goals

- The client's context meter works on the AHP path.
- The control page gets an **Agent host** tab with a Tools view. Per agent it lists the tool groups and lets the user switch them off.
- Account apps (Codex's ChatGPT apps) are found when the hub starts, with no model call and no tokens, and on demand.
- A switch takes effect from each chat's next message.

## Non-goals

- Anything on the chat-completions path. Its behaviour stays byte-for-byte the same (`AGENTS.md`, "Two paths, kept apart").
- Switching off Antigravity's built-in tools. Its only switch is a custom agent file that holds for the whole process (see Recon), so v1 lists its tools read-only.
- The client's own tools (the ones the client sends through the hub). The client chooses those.
- A "Defaults" view for the approval and mode pickers. The mockup showed it; it has nothing to set yet (Allow all and Interactive are fixed defaults), so it waits.
- Listing tools with a model call, or by asking the agent.

## Anti-goals

- Any knowledge of a client in server code (`AGENTS.md`, "The server stays client-neutral"). The page and its copy name no client.
- Per-agent branches in shared code. Agent differences live in `registry/agents.json` and `src/adapters/native`.

## Recon (what each agent can do)

Evidence (not in the repo) is in `C:\Users\cnmid\.copilot\session-state\542b0f1c-e9b2-4e31-9aff-0558213e89e6\files\recon\` (`claude.md`, `codex.md`, `antigravity.md`). In short:

| | List tools without a prompt | Switch off per session |
|---|---|---|
| Claude (claude-agent-acp 0.94) | No. The tool list only arrives after a prompt starts. | Yes. `_meta.claudeCode.options.disallowedTools` on `session/new` removes the tools from the model's context (verified: 4,633 fewer tokens). Unknown names are ignored silently. |
| Codex (codex-acp 2.3, CLI 0.164) | Built-in: only via `codex debug prompt-input`. Apps: yes, through `codex app-server` (`app/installed`, `mcpServerStatus/list {detail:"toolsAndAuthOnly"}`), about 100 ms, no tokens. | Yes, through `CODEX_CONFIG`, which the adapter reads once at process start and sends as every thread's config. Verified: `features.shell_tool`, `features.view_image`, `features.sleep_tool`, `features.tool_suggest`, `apps.<connector_id>.enabled=false`. Accepted but not seen to remove the tool: `web_search="disabled"`, `features.image_generation=false`. No switch removes the sub-agent tools (`collaboration.*`) or the code-mode wrapper. |
| Antigravity (agy 1.5.3) | No. | Only through a custom agent file's `tools:` list, which holds for the whole process. |

## Approaches considered

1. **Fixed list only.** `registry/agents.json` lists each agent's tool groups and how to switch each off. Simple, but it can't know account apps, which differ per account.
2. **Fixed list, plus a scan of account apps at start.** Chosen by the user. The fixed list covers built-in tools, which change only when a CLI updates. The hub asks Codex for the account's apps at start and on demand.
3. **Learn from use.** Record tool names as chats use them. Free, but empty until a tool has been used, so it can't be the main source.

## Design

### 1. Context usage on the AHP path

- **Per turn.** When a run reports `usage_update`, the AHP host sends the standard `chat/usage` action for the active turn: `{ turnId, usage: { inputTokens: used, outputTokens: 0, model } }`. The latest one wins. `model` is the chat's model id.
- **Per model.** The models in the root state carry `maxPromptTokens` and `maxOutputTokens` from the saved model info (`maxInputTokens`, `maxOutputTokens`), which the hub already stores per agent. The client divides the turn's tokens by the model's window. A model whose info lacks the numbers carries none.
- **The real window (decided after the builder check).** Saved numbers can be wrong: Codex's saved window is often a 1,000,000-token placeholder, and the real size is only learned from `usage_update.size`, which the chat path records for itself and the AHP path may not read. So the AHP path keeps its own in-memory map of model id → `size`. When a `usage_update` brings a size that differs from the map, the map is updated and the root state is sent again (`root/agentsChanged`) with `maxContextWindow` set to that size for the model. A learned size wins over the saved numbers. The map is not persisted; after a hub restart the first `usage_update` fills it again.
- `SubagentModel` (or a sibling type in `src/engine/agentRuns`) gains the optional numbers. The run log already records `usage_update`; nothing new is stored on disk.
- **Antigravity:** it sends no `usage_update` (it reports usage per model call), so it has no meter in v1.

### 2. The control page: tabs

- The tabs become: **Agents** · **Chat completions** · **Agent host** · **Usage** · **Docs** · **Server settings**.
- **Chat completions** is today's Models view under a new label. Its content and behaviour don't change (renaming models affects only that path).
- **Agent host** is new. The tab shows only when the server reports the AHP tools state (a hub without an AHP host shows no tab).
- In a narrow panel the tabs scroll, as they do today.

### 3. The Agent host view

The approved mockup (concept A) is [2026-12-02-ahp-tools-mockup.html](2026-12-02-ahp-tools-mockup.html). It follows `DESIGN.md` (Single Signal). Its "Defaults" sub-tab is left out (Non-goals), so the view has no sub-tabs.

- **Title and lead:** "Agent host". The lead says the tools apply to chats that run through the agent host, that account apps were found when the hub started, and that a change applies from each chat's next message (an open chat reloads its session once, which starts its cache over).
- **One panel per account** (decided after the builder check): sign-in, apps, processes and settings are all per account, so each enabled, installed account of an agent with a tools entry gets its own panel, keyed by the id the AHP processes use (`NativeAgents`). The panel is titled with the agent's name, plus the account's name when the agent has more than one account. The order matches the Agents tab. The catalogue (section 4) is per agent type and shared by its accounts.
  - **Header:** the agent's name, the total tool count where it is known, "found HH:MM" when apps were scanned, and a **Look again** button for agents that scan.
  - **Built in:** one row per group from the registry. A row shows the label, the tool names in Geist Mono (dropped in a narrow panel), the count, and a switch. A group marked required shows a "Required" tag and a disabled switch that stays on.
  - **Apps from your ChatGPT account** (the label comes from the registry): one row per scanned app with its name, its tool count and a switch. A scan that failed shows its reason in the group, and the built-in rows still work.
  - **Footer:** how many tools are off, and "Tools your client sends are chosen in the client."
- **Read-only agents** (Antigravity in v1): the rows show without switches, and a line says the agent's tools can't be switched off yet.
- **New apps:** an app the hub hasn't seen before is marked "New", and the attention line says so with a **Review** button that opens the Agent host tab. Opening it marks them seen. The first successful scan of an account is its baseline (decided after the builder check): its apps are saved as seen and none is marked new, so the upgrade doesn't raise the line for every app. A new app starts on, like everything the agent ships with. Orange stays reserved for this "needs you" case.
- **States:** an agent that isn't signed in shows its built-in rows and no app group. While a scan runs, the app group shows that it is looking.

### 4. The tool catalogue (data)

Each agent's entry in `registry/agents.json` may gain a `tools` block, read only by the AHP path:

```jsonc
"tools": {
  "groups": [
    { "id": "web", "label": "Web", "names": ["WebFetch", "WebSearch"], "off": { "disallowedTools": ["WebFetch", "WebSearch"] } },
    { "id": "shell", "label": "Shell and files", "names": ["Bash", "Read", "Edit", "Write", "Glob", "Grep"], "required": true }
  ],
  "apps": { "label": "Apps from your ChatGPT account", "off": { "apps": { "{id}": { "enabled": false } } } }
}
```

- `names` are shown to the user and counted.
- `off` is a JSON fragment the agent's own mechanism takes. The hub deep-merges the fragments of every switched-off group (arrays are joined, `{id}` is replaced by the app's id) and hands the result to the agent's native adapter. **Data, not code:** the shared code never knows what a fragment means.
- A group with neither `off` nor `required` is read-only.
- `apps` is present only for an agent that can scan its apps.

The first catalogue, from the recon (the builder checks every name against the recon files):

- **Claude.** Required: Shell and files (`Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `TaskStop`), and Plan and questions (`EnterPlanMode`, `ExitPlanMode`, `AskUserQuestion`, since the mode picker and approvals depend on them). Switchable through `disallowedTools`: Web (`WebFetch`, `WebSearch`), Sub-agents (`Agent`, `SendMessage`), Notebooks (`NotebookEdit`), Scheduling (`CronCreate`, `CronList`, `CronDelete`, `ScheduleWakeup`), Worktrees (`EnterWorktree`, `ExitWorktree`), Workflows (`Workflow`, `ReportFindings`).
- **Codex.** Required: Shell and files (`exec_command`, `write_stdin`, `apply_patch`), and Sub-agents and code mode (`collaboration.*`, `functions.exec`; no switch removes them). Switchable through `CODEX_CONFIG`: Image viewer (`{"features":{"view_image":false}}`), Sleep (`{"features":{"sleep_tool":false}}`), Plugin suggestions (`{"features":{"tool_suggest":false}}`), Web search (`{"web_search":"disabled"}`), Image generation (`{"features":{"image_generation":false}}`). Apps: `{"apps":{"{id}":{"enabled":false}}}`.
- **Antigravity.** Read-only groups from the recon's names (`run_command`, `read_file`, `edit_file`, `write_file`, `search_web`, `read_url_content`, `manage_task`, `manage_subagents`, and so on).

### 5. Applying the switches

- **Where:** each native adapter (`src/adapters/native/*`) takes the merged fragment through its own mechanism. Claude merges it into `_meta.claudeCode.options` on `session/new` and session reload (joining `disallowedTools`). Codex deep-merges it into `CODEX_CONFIG` at launch, nested (`{"features":{...}}`), keeping the user's own `CODEX_CONFIG` and the hub's `model_reasoning_summary`. Neither touches the chat-path adapters.
- **When:** a change saves the setting, then restarts that agent's AHP process if one runs (`NativeAgents.restart`). Open chats reopen their sessions on their next message and pick up the new tools; new chats start with them. A restart must not cut a running turn: it waits until the agent has no turn running. **Builder:** check what `restart` does today and add the wait if it's missing.
- **Stored where:** with the hub's other settings under `~/.acp-hub`, per account: the switched-off group ids, the switched-off app ids, and the app ids already seen.

### 6. Scanning account apps (Codex)

- **What:** start `codex app-server` over stdio with the account's real `CODEX_HOME` (read-only use), send `initialize` (with `capabilities.experimentalApi: true`) and `initialized`, then `app/installed` and `mcpServerStatus/list {detail:"toolsAndAuthOnly"}`. Group the `codex_apps` server's tools by `_meta.connector_id` and take each app's name from `_meta.connector_name`. Never call `app/list` (it hung for 30 s in the recon). Close stdin and make sure the process is gone.
- **Where:** a scan hook on the Codex native adapter. It returns `[{ id, name, tools }]` or an error. It finds the `codex` binary the same way codex-acp does (**builder:** read how codex-acp resolves it).
- **When:** once at hub start for each enabled, signed-in Codex account, after startup work, and again on **Look again**. Timeout 20 s. The result is kept in memory with its time; seen ids are saved.
- **Cost:** no turn and no tokens. It does call chatgpt.com for the connector catalog, as Codex does on every start.

### 7. How it fits the code

- The AHP path owns the tools state: catalogue reading, scan results, switches and applying them live in `src/engine/agentRuns` (and the adapter hooks in `src/adapters/native`). It imports nothing from the chat path; `pathBoundary.test.ts` keeps its allow-list.
- The control service and page (`src/engine/control`, `src/ui`) get the state and send the switches through a small port that `src/composition/headless.ts` wires (AHP wiring only). The page's message types gain the new view and actions.
- `src/hosts/http/wire.ts` changes only if the page's transport needs it, additively.

## Testing

- **Usage:** a mock agent run that emits `usage_update` produces `chat/usage` on the turn, and the root state's models carry the saved numbers.
- **Catalogue merge:** fragments deep-merge (arrays joined, `{id}` filled in); required groups can't be switched off; an agent with no `tools` entry gets no panel.
- **Adapters:** Claude's session params carry the joined `disallowedTools`; Codex's `CODEX_CONFIG` carries the nested fragment next to the user's own config.
- **Apply:** a switch restarts a running AHP agent once, and never during a running turn.
- **Scan:** against a fake app-server script (JSON lines over stdio): the result groups tools by connector, a timeout or a crash becomes an error, and the process is gone afterwards.
- **Page:** render tests for the tab set (Agent host present and absent), a panel, a required row, a read-only agent, the new-app attention line, and the narrow layout's dropped names.
- **Chat path frozen:** `chatPathFrozen.test.ts` and `pathBoundary.test.ts` pass unchanged; the neutrality scan stays green.
- **Live (with the user):** the meter fills on Claude and Codex; switching off Codex's InVideo and Claude's Web removes them from the next turn; the two unverified Codex switches (web search, image generation) are checked, and dropped from the catalogue if they don't work.

## Left to the builder

- Exact placement of the new port and message types, following the code around them.
- Copy details within the rules above (no client names, orange only for new apps).
