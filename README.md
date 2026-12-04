# ACP Hub — your AI plans as a local model server

**Your AI plans. Your agents. Any client.**

ACP Hub runs the agents of your existing Claude, ChatGPT/Codex and Antigravity plans behind a small local server and serves their models over an OpenAI-compatible API. Point GitHub Copilot CLI, VS Code's Copilot Chat, or any OpenAI-compatible client at it and work with the agent you already pay for. It talks to the agents over the [Agent Client Protocol (ACP)](https://agentclientprotocol.com), the same method IDEs such as Zed and JetBrains use to let you use other providers' agent plans inside the IDE.

> ACP Hub is an independent, unofficial project. It is not affiliated with, endorsed by, or sponsored by Microsoft, GitHub, Anthropic, OpenAI, or Google. Claude, Codex, ChatGPT, Gemini, and Antigravity are trademarks of their respective owners and are used here only to identify the agents and services the project works with.

<img src="claude-agent-picker-image.png" alt="Claude agent picker" width="30%"> <img src="codex-agent-picker-image.png" alt="Codex agent picker" width="30%"> <img src="google-agent-picker-image.png" alt="Google agent picker" width="30%">

## What it is

- **A local server** on `127.0.0.1` that runs the agents and keeps their sessions, settings, sign-ins and usage. The agents run on your machine and talk to their own providers.
- **An OpenAI-compatible API:** `GET /v1/models` (ids like `claude/sonnet`), `GET /v1/models/<id>` and streaming `POST /v1/chat/completions` with tool calls. The client runs its own tools, so its permission prompts still apply.
- **A control page** to install agents, sign in, change settings, watch plan limits and usage, and rename models. It follows the editor's or the system's light or dark theme.
- **An optional VS Code extension** that adds the models to Copilot Chat's picker and shows the control page in a sidebar.

Available models, limits and sign-in options depend on your provider and plan.

## Get started

You need **Node.js**, a checkout of this repository, and access to at least one supported provider.

1. `npm ci`, then `npm run compile`.
2. `npm run server`. It prints a link like `http://127.0.0.1:<port>/?token=<token>`.
3. Open the link once; a cookie keeps the control page signed in afterwards.
4. Install an agent, then choose **Add account** on its card and sign in. Agents sign in with your plan's account only; to pay per token with a key, add an API Key provider instead. For Claude, **Sign in** opens a page that ends in a code; paste it into the card.
5. Point a client at the server (below).

## Using it from a client

### GitHub Copilot CLI

Run **ACP Hub: Sync Models** from the VS Code Command Palette, then restart the CLI. It writes the models, address and token to `~/.copilot/providers.json` (or `COPILOT_PROVIDERS_CONFIG`), keeping entries it did not write.

### Any OpenAI-compatible client

- **Base URL:** `http://127.0.0.1:8791/v1` (port set in **Settings → Server** or `ACP_HUB_PORT`).
- **Auth:** `Authorization: Bearer <token>`, from `~/.acp-hub/server.token` or `ACP_HUB_TOKEN`.
- **Model:** an id from `GET /v1/models`; `reasoning_effort` picks the thinking level.
- **Fields:** `tools`, `tool_choice`, `response_format` and `stream_options.include_usage` are honoured; sampling and length fields are ignored, and `n` above 1 is refused.
- **Chats:** send `x-chat-id` to keep a conversation in one agent session and `x-acp-cwd` to name its folder.

### VS Code

The optional extension needs **VS Code 1.105+** and **GitHub Copilot Chat**. It adds the models to the Copilot Chat picker and an **Agent Hub** sidebar with the control page.

- **Server.** A window attaches to a server already on the port, or starts the bundled one. All windows share one server, which keeps running after a window closes and shuts down after `acpHub.server.idleTimeoutMinutes` (default 30) unused. **ACP Hub: Stop Server** closes it at once. Logs are in the **ACP Hub Server** output channel.
- **Settings.** `acpHub.server.idleTimeoutMinutes`, `acpHub.server.detached` (run outside VS Code; default on) and `acpHub.server.autoStart` (default on). Agent settings live on the cards and in `~/.acp-hub/config.json`.
- **Renamed providers** show after **ACP Hub: Sync Models** and a window reload.
- **Restricted Mode** disables the extension, since it runs agent processes.

<img src="primary_sidebar_image.png" alt="The ACP Hub sidebar in VS Code" width="400">

## ACP agent installations and updates

Both extension builds show managed ACP runtime updates, and installs for agents you have added to the page, in the shared attention banner and on agent cards. **Update** and **Install** always use the release pinned by the extension, not the latest package on the network. Checks never download unasked. Updates preserve account data. Until you update, the agent keeps using its previous runtime; the runtime it replaces is kept for windows still using it, and older ones are removed. Custom commands and externally installed CLIs stay under your control.

New managed agents use the same pathway without agent-specific UI code: declare an npm pin and packaged lockfile, or a download installer with `find`, `install` and `needsUpdate`. npm updates compare the version **and lockfile digest**, so dependency-only rebuilds are offered too. Failed updates remain visible and retryable, while the last completed runtime stays usable.

## ACP Hub sessions (native build)

A second build of the extension adds an **ACP Hub** session type to VS Code's chat. An agent runs its own tools there, and VS Code shows its text, thinking and tool cards, asks for permissions with its own confirmation card, and keeps the history. It needs **VS Code 1.148+** and uses proposed APIs, so the Marketplace cannot carry it.

Models that report reasoning levels expose **Reasoning Effort** in the model picker; the selection applies on every turn, including an existing chat. Native Codex subagents and hub MCP tasks use VS Code's own linked subagent pills, with their progress and transcript in child chats.

Both paths use the pinned Codex ACP adapter (2.13.0 once installed or updated), with separate processes and tool settings: chat-completions keeps the agent's own tools off, while native sessions keep them on. Agent-generated session titles are forwarded to the native session list.

1. Download `acp-hub-for-copilot-native-<version>.vsix` from the [GitHub Releases](https://github.com/NeoMetric/acp-hub-for-copilot/releases).
2. Run **Extensions: Install from VSIX…** and pick the file.
3. Run **Preferences: Configure Runtime Arguments** and add this line to `argv.json`:

   ```json
   "enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"]
   ```

4. Restart VS Code, open the Chat view, and pick **ACP Hub** in the session dropdown.

Without the `argv.json` line, everything else in the extension works and a notice shows the line to add.

It is the same extension as the Marketplace one (`NeoMetric.acp-hub-for-copilot`), with the same settings, accounts and server. Turn off auto-update for it (**Extensions** view → the extension's gear menu → clear **Auto Update**), or the Marketplace build replaces it.

## Running the server

| Variable | Meaning | Default |
| --- | --- | --- |
| `ACP_HUB_PORT` | The port the server answers on, on `127.0.0.1`; it wins over the port saved in **Settings → Server** | the saved port, else `8791` |
| `ACP_HUB_TOKEN` | The bearer token clients send; otherwise the stored token is used, or made | `<root>/server.token` |
| `ACP_HUB_HOME` | The shared store: token, `config.json`, secrets, state and installed agents | `~/.acp-hub` |

- **Token.** Required on every API request. Any local process that can read the token file can use your plans, so protect the store folder like a credential.
- **Settings → Server** sets the port; after changing it, run **ACP Hub: Sync Models** again.
- **Models** renames providers and models; **Refresh** asks the agents for their models again.
- **Usage** charts input, cache and output tokens per agent and workspace, kept for 30 days by default.
- **Docs** explains the server, the VS Code client and the Copilot CLI setup.

## Accounts

Agents and API Key providers are both used through accounts, and every account, the first one included, is added the same way.

- **Add account** on a card asks for an optional name, then the credential: a sign-in for an agent, a key for a provider. The account appears only once the credential is accepted and its usage has been read. A closed sign-in, a rejected key or a failed read adds nothing, and the panel says why so you can try again.
- **More than one account** per agent works for Claude and Codex, on Windows only for now; Antigravity has one.
- **Each account** is a row with its own switch and usage bars. Its ⋯ menu has **Sign in again** (agents), **Replace API key** (providers), **Rename** and **Remove account**. The card's **Enabled** switch turns all of them off.
- **Names.** A name is 0 to 20 letters, digits, spaces or hyphens, and is compared without regard to case or surrounding spaces. Leave it blank for the type's **default** account; a type has at most one. Clearing a named account's name makes it the default, which is refused while the type already has one. The control page labels it **Default**, but the word never appears in a model id or the picker.
- **Ids.** The default account uses the short id, so its models are `claude/<model>`. A named account adds its name: `Work` on Claude gives `claude-work/<model>` and the picker group `Claude Agent · Work`. A first account that has a name shows it in the picker too, for example `Claude · Personal`.
- **Rename** an account from its ⋯ menu. Its models take the new id. The old id keeps working, so chats and settings that use it are not broken, until you remove it from the account's row on the control page. A new name cannot reuse an id that another account still answers to; remove the old id there first. Renaming back to the earlier name restores that id. The picker group changes with the name, so VS Code forgets the models picked in the renamed group: pick them again after the reload.
- **Upgrading.** An agent you were signed in to becomes its first account. Your accounts are copied to new settings (`acpHub.agentAccounts.*` and `acpHub.providerAccounts`) and the old ones are left untouched. An account named `Default` (any capitalisation) on the short id becomes nameless: its picker group loses the ` · Default` (`OpenCode Go · Default` becomes `OpenCode Go`), and VS Code forgets the models you picked from that group once, so pick them again. An agent you never signed in to waits for **Add account**.
- **Remove account** deletes what the hub keeps for it. For an agent account that is its folder, with its sign-in and chats, and that holds for the first account as much as for an extra one; you sign in again when you add it back.
- **Where an account lives.** Each account keeps its sign-in, workspace, logs and chats in `<store>/accounts/<key>/`, apart from your other apps; the hub never uses `~/.claude`. After updating, sign in to Claude once; your chats are kept.
- **Reload** the VS Code window after adding, renaming or removing an account.

## API Key providers

A key-based provider is a plain HTTP model API that you reach with an API key. It sits beside your agents. OpenCode Go and OpenRouter are supported.

- **Add API Key provider** in the control page opens a menu of types not yet configured; pick one to get its card.
- **Add account** on the card takes a name (up to 20 letters, digits, spaces or hyphens; blank for the default) and a key. The key must be accepted and, where the provider reports usage, the usage read; a provider that cannot be reached saves nothing. Each account has its own key, switch and usage; the card's switch changes all its accounts.
- **Ids.** The default (nameless) account uses the bare prefix, such as `opencode/<model>`. A named one adds a hyphen and its name, such as `opencode-work/<model>`. Renaming works as for agents: the old id keeps working until you remove it. Existing providers keep their keys and model references.
- **Connection settings** are in the card's **Settings**. Saving a base URL or headers applies that setting to all accounts of the type. Existing differences are kept until you save; new accounts inherit the first account's connection settings.
- **Remove account** deletes that account, its key and its saved model list.
- **Known limitation.** The VS Code picker does not send thinking back. A reasoning model that needs `reasoning_content` on tool-call turns may refuse the request.

## Settings and usage

Configure each agent for chat completions in **Settings → Chat completions** or in `~/.acp-hub/config.json`; on the agent host each agent runs on its own CLI's defaults. The cards show plan limits, cache hit rates and cache misses where the agent reports them.

The control page distinguishes **ACP agents**, which run local processes, from **API Key providers**, which call model APIs. Settings live on the **Settings** tab, apart from the cards: **Chat completions** holds each agent's settings for `/v1/chat/completions` only (including the **Usage tool** setting, on by default, which lets an agent see every account's plan limits), **Agent host** holds the agent-host tools (there each agent runs on its own CLI's defaults) and an **ACP Hub** section for the hub's own tool groups, where Autopilot and Subagents are always on and **Sessions** (tools to create, list, message and manage sessions and chats) and **Usage** (a tool reporting every account's plan limits) can each be switched off per account (a change applies to new runs; a chat already open keeps its tools until its run reopens), and **Server** holds the port and the restored-chat settings, which apply to both paths. None of them applies to API Key providers.

- **Replace the system prompt** (off by default; the extension reads it on every request). The server writes no prompt text; the VS Code extension builds the prompt and sends it as sections:
  - **On**: Copilot's system prompt as it is, plus the extension's functional notes, replaces the agent's built-in prompt.
  - **Off**: the agent keeps its own prompt, and the extension adds the same thing without Copilot's identity, persona and content-policy lines.
  - **Google (Antigravity)**: keep it off. With it on, Google gets Copilot's prompt as it is and answers every request with a 429.
  - **Tool names**: the extension's tools come from an MCP server named `hub`, so the model sees `mcp__hub__*` (Claude, Codex) or `mcp_hub_*` (Google).
- **Tool search** (Claude): loads tool descriptions only when needed, shrinking large requests.
- **Tool search** (Google, on by default): tool definitions are available on demand through `tool_catalog`; the model searches or lists tool names, reads a definition in bounded pages, then uses `call_tool` with the original name. Hub validates the arguments and returns the original call to the client for execution and confirmation. Lookup and argument failures return tool errors so the model can correct its request. Off declares every tool directly, which can lose tools such as `powershell` when Antigravity's declaration budget is exceeded. Changes apply to new sessions; saved sessions rebuild once when their tool presentation changes.
- **Default thinking effort**: used when a request names none. Claude starts at High; Codex and Antigravity leave it to the agent.

Google tool argument validation with Tool search on supports JSON Schema draft-07, 2019-09 and 2020-12, including local references. Relative and absolute references to schemas in the same document use the same compatibility checks. A schema without `$schema` uses draft-07. Declare a supported `$schema` when using newer constraints such as `prefixItems` or `unevaluatedProperties`; Hub reports incompatible keywords rather than silently ignoring them. Unsupported or mixed dialects, asynchronous schemas and unresolved external references return tool errors. Numbers that overflow the supported finite range are rejected before forwarding, including in nested data without numeric constraints. Hub preserves the original definitions and argument values.

## Privacy and permissions

Requests (conversation, file contents, tool definitions and results) go to the selected agent, which sends them to its provider under that provider's terms ([Anthropic](https://www.anthropic.com/legal/privacy), [OpenAI](https://openai.com/policies/privacy-policy/), [Google](https://policies.google.com/privacy)). ACP Hub also contacts services to install agents and read models and usage. Third-party agents may make their own network requests or collect telemetry.

API Key provider keys are stored in `~/.acp-hub/secrets.json`, readable by your account only. Agent sign-ins are kept in each account's folder and managed by the agents, which never receive an API key: the hub keeps key variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GEMINI_API_KEY` out of their environment. Logs can contain diagnostic details.

**ACP Hub automatically approves permission requests from an agent's own built-in tools**, which are off by default. Client tools are unaffected: the client's own confirmation flow decides. Use only agents and workspaces you trust.

For Google with Tool search on, Antigravity sees MCP calls to `tool_catalog` and `call_tool`. Google-side MCP permission rules must address those entry points; rules naming an original tool such as `mcp(hub/bash)` no longer match its forwarded call. The client still receives `bash` with its original arguments and applies its own permissions. Hub never executes the command itself.

## Contributing

`npm ci` and `npm run compile`, then `npm run server`, `npm test`, `npm run lint` and `npm run typecheck`. Press **F5** for an Extension Development Host; `npm run package` builds a VSIX.

Agent metadata lives in the [registry](registry/agents.json); run `npm run generate` after changing it. Custom agents implement `AgentAdapter` in `src/adapters`. See the [design](docs/superpowers/specs/2026-10-30-acp-hub-design.md) and the [parity checklist](docs/parity-checklist.md).

To release, bump the version in `package.json` and `package-lock.json`, rename the changelog's `Unreleased` section, run the [parity checklist](docs/parity-checklist.md), then `npx vsce publish` or the **Release** workflow (needs `VSCE_PAT`).