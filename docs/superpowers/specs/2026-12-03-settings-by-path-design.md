# Settings by path

## Intent

The server has two ways in: the chat-completions path (`POST /v1/chat/completions`) and the AHP path (`/ahp`). `AGENTS.md` already keeps their code apart. Their settings are not apart yet: the AHP path starts its agents with the same stored values (`agents.<id>.<key>` in `config.json`) the chat-completions path uses, so a chat-completions setting quietly changes AHP chats. Two real crossovers exist today:

- **Tool search** (`agents.google.toolSearch`): turns on the hub's own tool catalog (`tool_catalog` + `call_tool`) for Antigravity on AHP, because `nativeAdapterOf` copies the adapter's `toolPresentation` and `RunService` calls it with the chat-completions settings.
- **Show thinking text** (`agents.claude.showThinking`): read by `src/adapters/native/claude.ts`.

Smaller ones ride along: `idleShutdownMinutes` is read by `AgentClient`, which `NativeClient` extends, and any change to the chat-completions settings restarts AHP agent processes (`AgentClient` restarts when the launch settings change).

One group is shared on purpose: the three restored-chat settings (`resume.transcriptDetail`, `resume.transcriptMaxCharacters`, `resume.transcriptMaxToolResultCharacters`). They mean the same thing on both paths, how much of an earlier conversation to carry forward: on chat completions, how much of a saved chat is restored when its session restarts; on AHP, how much of the conversation is handed to the next agent when a chat switches agents (`readHandoffOptions` in `headless.ts`). They become **server settings**, deliberately shared by both paths, like the port.

The owner wants the two paths' settings fully separate: no setting of one path may affect the other. Each agent keeps one install, one sign-in, its accounts and its sessions; only settings separate. The control page follows: the Agents page talks only about agents, accounts and usage, and one Settings tab holds everything that can be changed, with a switch between Chat completions, Agent host and Server.

### Why the AHP path needs no settings of its own

A spike (2026-12-03, real runs of each CLI over ACP) checked what each CLI officially offers for loading tools on demand:

- **Claude Code** loads MCP tools on demand by default (`ENABLE_TOOL_SEARCH` unset = on). Its default is what AHP wants.
- **Codex** loads MCP tools on demand by default (Code Mode). Its only official switch (`mcp_servers.<id>.omit_tools_from`) forces them upfront; AHP doesn't want that.
- **Antigravity** loads an MCP server handed over at session start (over ACP) eagerly, keeps at most 35 tools and drops the rest without saying, on 1.5.3 and 1.5.22. Its lazy loading applies only to servers in its own `mcp_config.json`. The owner accepts the 35-tool limit on AHP.
- None of the three offers on-demand loading for its built-in tools.

So every agent on AHP runs on its CLI's defaults.

## Goals

1. The AHP path reads no agent setting and no common setting. It starts agents with an empty settings object. It keeps reading the server settings (the restored-chat settings), as today.
2. Two behaviours that the AHP path used to take from settings become fixed in AHP code:
   - Claude on AHP always asks for thinking text (`thinking: { type: 'adaptive', display: 'summarized' }`), as it did with the setting's default. Without it, recent models show no thinking.
   - Antigravity on AHP never uses the hub's tool catalog: client tools reach it directly, as its CLI does by default.
3. The chat-completions path stays byte-for-byte the same, with every setting read where it is today.
4. The control page is reorganised:
   - Top bar: **Agents · Usage · Settings · Docs**. The tabs "Chat completions", "Agent host" and "Server settings" go; their content moves into Settings.
   - **Agents** (home): agent cards (accounts, usage meters, add account, install/update) and API Key providers. No settings.
   - **Settings**: a segmented switch **Chat completions · Agent host · Server**, with a line under it naming the path the settings apply to.
5. `AGENTS.md` gains the rule that the two paths' settings are separate.

## Non-goals

- No settings store for the AHP path (approach B below). It is added the day an AHP setting is needed.
- No change to what any chat-completions setting does, its key, its default, or its stored value.
- No separate install, sign-in, account folder or session store per path.
- No separate on/off per path. The agent's on/off switch and each account's switch stay shared: off means off for both paths.
- No tool-search setting on AHP for any agent, and no work around Antigravity's 35-tool limit.
- The settings rule goes in `AGENTS.md`, not `README.md`. `README.md` only gets its UI names corrected where they name places that move (Server settings, "Settings for all ACP agents").

## Anti-goals

- Any AHP code path that reads `agents.<id>.*` or a common setting, even "just as a default".
- A chat-completions setting that still restarts, reconfigures or otherwise touches an AHP agent process.
- Losing a setting: every setting reachable from the page today must stay reachable.

## Constraints

- `AGENTS.md`: the two paths stay separate; a change for one path leaves the other byte-for-byte the same and its tests prove it; `test/unit/pathBoundary.test.ts` must keep passing; the server stays client-neutral.
- AHP code is `src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`. `NativeClient` extends the shared `AgentClient` (`src/engine/acp/agentClient.ts`), which reads `ctx.settings`; the fix must not change `AgentClient`'s behaviour for the chat-completions path.
- The page is plain HTML strings and one stylesheet (`src/ui/render.ts`, `src/ui/page.ts`, `media/sidebar.css`), shown unchanged in the VS Code webview and in a browser tab, from 300 px to wide. `DESIGN.md` ("Single Signal") governs the look; the existing `.seg` segmented control is the switch.
- The page draws a view only when its host can fill it (`PageViews`: `models`, `usage`, `server`, `agentHost`). A host can lack all four; settings must still be reachable there.

## Approaches

- **A. The AHP path reads no settings (chosen).** AHP launches get an empty settings object; the two fixed behaviours live in AHP code. Settings → Agent host shows only the tool panels. Smallest change, and the crossover becomes impossible rather than avoided.
- **B. An AHP settings store, empty for now.** A second set of setting definitions in the registry and separate keys, drawn as a per-agent block in Settings → Agent host. Rejected for now: more code and tests for an empty store that invites "temporary" settings. Easy to add later on top of A.

The owner chose A.

## Design

### Server: the AHP path stops reading settings

1. **Launch context.** `src/composition/headless.ts` builds one `resolveLaunch(adapter)` that reads `settingsOf(adapter)`. The AHP consumers (`NativeAgents.resolveLaunch` and `AgentHostTools.launchOf`) get a launch whose `settings` is `{}`. The chat-completions services keep the current `resolveLaunch` unchanged. `findInstalled` keeps receiving the real settings for both paths only if a setting changes where the CLI is found; today none of the registry settings does (Antigravity's `command`/`args` overrides are not registry settings, so they are always empty), so the AHP launch may resolve with `{}` throughout. Builder confirms no install-time setting exists before relying on this.
2. **No catalog on AHP.** `nativeAdapterOf` (`src/adapters/native/index.ts`) sets `toolPresentation` to `undefined`, so `RunService` registers client tools directly for every agent. This does not depend on the empty settings; it holds even if a setting leaked.
3. **Claude thinking fixed on.** `src/adapters/native/claude.ts` `sessionParams` asks for thinking text on every non-ephemeral session without reading `showThinking`.
4. **Everything else falls to defaults.** With `{}`, `AgentClient`'s `idleShutdownMinutes` falls to its default (120), `replaceSystemPrompt` is already passed as `false` by `RunService`, `disableBuiltInTools` is already `false` in `nativeAdapterOf`, and `mergeConfig`/`authenticate` of the native profiles ignore settings. A chat-completions settings change no longer restarts AHP processes, because the AHP launch settings never change.

### Page: Agents and Settings

**Top bar.** `renderNav` draws Agents, Usage (when available), Settings, Docs. Settings is always drawn: the Chat completions settings come from the agent state every host has. `PageView` becomes `'agents' | 'usage' | 'settings' | 'docs'`, with the Settings position held separately (`'chat' | 'agentHost' | 'server'`, default `'chat'`). Old actions that opened the removed tabs (`showModels`, `showAgentHost`, `showServer`, and the attention line's "Review" for new apps) open Settings at the matching position.

**Agents page.**
- Cards lose the Settings button and the settings drawer (`renderSettingsButton`, `renderAgentSettings`).
- "Uninstall", which lived in the drawer, moves to a ⋯ menu in the card head (the existing `renderMore` menu pattern used on account rows).
- The page head loses "Settings for all ACP agents".
- The note "Each account runs its own processes, so many accounts use more memory." (shown in the drawer above a threshold of extra accounts) moves to the card, under the account list, at the same threshold.

**Settings → Chat completions.**
- Line under the switch: these apply to requests on `/v1/chat/completions`; chats that run through the agent host are not affected.
- One panel per agent type that is shown on the Agents page, with today's per-type settings (`renderSetting` for each setting that isn't per-account), in the same order and with the same help text. These include the registry's `commonSettings` (idle session timeout, idle agent shutdown, dump requests), which are stored per agent type (`agents.<type>.<key>`), so they stay in each agent's panel. There is no "All agents" panel: the only global settings were the restored-chat settings, which move to Server. (Correction made while planning: the approved mockup showed an "All agents" panel, which assumed the common settings were global.)
- Below them, today's "Chat completions" tab content (`renderModels`: published models and renaming), when the host has it.

**Settings → Agent host** (position shown only when the host has an agent host).
- Line under the switch: these apply to chats that run through the agent host; each agent runs with its own CLI's defaults; chat completions is not affected; a change applies from each chat's next message.
- Today's `renderAgentHost` tool panels, unchanged except that the page head moves into the Settings head. Each panel may carry one caption that the agent runs on its CLI's defaults.

**Settings → Server.**
- Line under the switch: these apply to the server and to both paths.
- Today's `renderServerSettings` (address, port, restart), unchanged, without its own page head, when the host has a server.
- A panel "Restored chats" with the three restored-chat settings, keeping today's rule that greys out the two limits when detail is `full`. Its caption says what they do on each path: how much of a saved chat is restored when a session restarts, and how much of a conversation is handed to the next agent when a chat switches agents.
- Because the restored-chat settings exist on every host, the Server position is always drawn, even on a host without a server (then it holds only the "Restored chats" panel).

**Narrow panel.** The switch sits under the "Settings" heading and wraps with it; it must stay usable at 300 px.

The mockup the owner approved is in `.superpowers/brainstorm/2-1796280248/content/settings-split-v2.html` (option A for Server).

### `AGENTS.md`

Under "Two paths, kept apart", add rules in the file's voice:

- Settings come in three kinds: chat-completions settings, AHP settings, and server settings. A setting of one path never affects the other path.
- Server settings (today the port and the restored-chat settings) apply to both paths on purpose. A setting may be a server setting only if it means the same thing on both paths.
- The AHP path reads no agent setting and no common setting; each agent runs on its CLI's defaults. An AHP setting, when one is needed, gets its own definitions and keys, never a chat-completions key.
- Install, sign-in, accounts and the on/off switches are shared, and are not settings.

## Tests

- **AHP reads no settings:** with stored values for `toolSearch`, `showThinking` and `idleShutdownMinutes`, an AHP launch carries `{}` settings; Antigravity's AHP adapter has no `toolPresentation`; Claude's AHP session asks for thinking text with `showThinking` stored as `false`.
- **Server settings still shared:** stored restored-chat values still reach the AHP handoff options and the chat-completions transcript options.
- **Chat completions unchanged:** existing chat-path tests pass untouched; one test proves a stored `showThinking: false` and `toolSearch` still reach the chat-completions adapter as before.
- **Page:** render tests for the new nav, the Agents card without settings and with Uninstall in its menu, each Settings position, and the positions hidden when the host lacks agent host or server. Existing render tests move with the content they cover.
- `pathBoundary.test.ts` keeps passing.

## Left to the builder

- Exact names of the new view state, actions and CSS classes; reuse `.seg`, `.panel`, `.grid-2`, `.tools-grid`.
- Whether the per-agent settings panels sit in `.grid-2` or a three-column grid at wide sizes.
- The wording of the path lines and the "runs on its CLI's defaults" caption, in the page's existing voice.
- The docs view (`src/ui/docs.ts`) text that names the old tabs, and a `CHANGELOG.md` entry.
