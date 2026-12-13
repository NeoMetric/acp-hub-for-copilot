# ACP Hub — your AI plans as a local model server

**Your AI plans. Your agents. Any client.**

ACP Hub runs the agents of your existing Claude, Codex/ChatGPT and Antigravity plans on your machine and serves their models over an OpenAI-compatible API, so Copilot CLI, Copilot Chat in VS Code, or any OpenAI-compatible client can use the agent you already pay for. It talks to the agents over the [Agent Client Protocol (ACP)](https://agentclientprotocol.com).

> Independent and unofficial, not affiliated with, endorsed by, or sponsored by Microsoft, GitHub, Anthropic, OpenAI or Google. Claude, Codex, ChatGPT, Gemini and Antigravity are trademarks of their respective owners, used here only to name the agents the project works with.

<img src="claude-agent-picker-image.png" alt="Claude agent picker" width="30%"> <img src="codex-agent-picker-image.png" alt="Codex agent picker" width="30%"> <img src="google-agent-picker-image.png" alt="Google agent picker" width="30%">

## Start

You need **Node.js**, this repository, and access to at least one supported provider.

1. `npm ci`, then `npm run compile`.
2. `npm run server`, and open the printed `http://127.0.0.1:<port>/?token=<token>` link once; a cookie keeps the control page signed in.
3. Install an agent, then choose **Add account** on its card and sign in. For Claude, paste the code the sign-in page ends with. To pay per token instead, add an API Key provider.
4. Point a client at the server (below).

## Clients

- **GitHub Copilot CLI.** Run **ACP Hub: Sync Models** from the Command Palette, then restart the CLI. It writes the models, address and token to `~/.copilot/providers.json` (or `COPILOT_PROVIDERS_CONFIG`), keeping entries it did not write.
- **Any OpenAI-compatible client.** Base URL `http://127.0.0.1:8791/v1`; `Authorization: Bearer <token>` from `~/.acp-hub/server.token` or `ACP_HUB_TOKEN`; a model id from `GET /v1/models`, where `reasoning_effort` picks the thinking level. `tools`, `tool_choice`, `response_format` and `stream_options.include_usage` are honoured, sampling and length fields are ignored, and `n` above 1 is refused. Send `x-chat-id` to keep a chat in one agent session and `x-acp-cwd` to name its folder.
- **VS Code.** The optional extension needs **VS Code 1.105+** and **GitHub Copilot Chat**. It adds the models to the Copilot Chat picker and an **Agent Hub** sidebar with the control page. A window attaches to a server already on the port or starts the bundled one; all windows share it, it outlives the window, and it stops after `acpHub.server.idleTimeoutMinutes` (default 30) unused (**ACP Hub: Stop Server** closes it at once). See also `acpHub.server.detached` (run outside VS Code, default on) and `acpHub.server.autoStart` (default on). Logs are in the **ACP Hub Server** output channel. Restricted Mode disables the extension.

<img src="primary_sidebar_image.png" alt="The ACP Hub sidebar in VS Code" width="400">

## Server

| Variable | Meaning | Default |
| --- | --- | --- |
| `ACP_HUB_PORT` | The port on `127.0.0.1`; wins over the saved port | saved port, else `8791` |
| `ACP_HUB_TOKEN` | The bearer token clients send | `<root>/server.token` |
| `ACP_HUB_HOME` | The store: token, `config.json`, secrets, state, agents | `~/.acp-hub` |

The token is required on every request, and any local process that can read it can use your plans, so protect the store like a credential. Change the port in **Server settings**, then run **ACP Hub: Sync Models** again. **Models** renames providers and models, **Refresh** asks the agents for their models, **Usage** charts tokens per agent and workspace for 30 days, and **Docs** explains the server, the VS Code client and the Copilot CLI setup.

## Accounts

Agents and API Key providers are both used through accounts, and every account, the first one included, is added the same way.

- **Add account** asks for an optional name, then the credential: a sign-in for an agent, a key for a provider. The account appears only once the credential is accepted and its usage read; a closed sign-in, a rejected key or a failed read adds nothing and says why.
- **More than one account** per agent works for Claude and Codex (Windows only for now); Antigravity keeps one.
- **Switching Google accounts.** On Windows the Google Agent card shows the current email and **Switch account** replaces Antigravity's shared sign-in with another Google account. Saved chats are kept.
- **Each account** is a row with its own switch and usage; its menu has **Sign in again** (agents), **Replace API key** (providers), **Rename** and **Remove account**. The card's **Enabled** switch turns all of them off.
- **Names and ids.** A name is 0 to 20 letters, digits, spaces or hyphens, compared ignoring case and surrounding spaces; blank is the type's **default** account, and a type has at most one. The default uses the bare prefix (`claude/<model>`, `opencode/<model>`); a named one adds it (`claude-work/<model>`, group `Claude Agent · Work`). **Rename** moves the models to the new id and keeps the old one working until you remove it from that row, so chats and settings do not break; the picker group changes, so pick its models again after a reload.
- **Upgrading.** An agent you were signed in to becomes its first account, copied to `acpHub.agentAccounts.*` and `acpHub.providerAccounts`; the old settings are left as they were. An account named `Default` on the bare prefix becomes nameless, so its group drops ` · Default` and VS Code forgets the models picked there once.
- **Where an account lives.** Its sign-in, workspace, logs and chats are in `<store>/accounts/<key>/`, apart from your other apps; the hub never uses `~/.claude`. After updating, sign in to Claude once; your chats are kept.
- **Remove account** deletes what the hub keeps for it, the account folder and its chats included, and **Reload** the window after adding, renaming or removing one.

## API Key providers

A key-based provider is a plain HTTP model API reached with a key. OpenCode Go and OpenRouter are supported.

- **Add API Key provider** offers the types not yet configured. **Add account** on the card takes a name and a key, and nothing is saved unless the key is accepted and, where reported, its usage read.
- **Connection settings** live in the card's **Settings**; saving a base URL or headers applies to all accounts, and new accounts inherit the first account's.
- **Known limitation.** The VS Code picker does not send thinking back, so a reasoning model that needs `reasoning_content` on tool-call turns may refuse the request.

## Settings

Configure each agent from its card or in `~/.acp-hub/config.json`; the cards show plan limits, cache hit rates and cache misses where the agent reports them. **Settings for all ACP agents** opens above the ACP cards and never applies to API Key providers.

- **Replace the system prompt** (off by default; the extension reads it on every request). The server writes no prompt text. On, Copilot's prompt plus the extension's functional notes replaces the agent's own; off, the agent keeps its own prompt and the extension adds the same notes without Copilot's identity, persona and content-policy lines. **Google: keep it off** — with it on, every request answers 429. The extension's tools come from an MCP server named `hub`, so the model sees `mcp__hub__*` (Claude, Codex) or `mcp_hub_*` (Google).
- **Tool search** loads tool descriptions only when needed. Google defaults to on: definitions are fetched through `tool_catalog`, read in bounded pages, then called through `call_tool` with the original name, and the client still receives that call with its own arguments and permissions. Off declares every tool directly, which can drop tools such as `powershell` when Antigravity's declaration budget is exceeded. Google-side MCP permission rules must name `tool_catalog` and `call_tool`, not an original tool such as `mcp(hub/bash)`. Changes apply to new sessions.
- **Tool arguments** sent through Google's Tool search are validated against JSON Schema draft-07, 2019-09 and 2020-12, local references included; a schema without `$schema` is draft-07. Incompatible keywords, unsupported dialects and unresolved external references come back as tool errors so the model can correct them.
- **Default thinking effort** is used when a request names none. Claude starts at High; Codex and Antigravity leave it to the agent.

## Agent installs and updates

Managed runtimes and agents you added to the page show **Update** or **Install** in the attention banner and on their cards, always for the release the extension pins, and a check never downloads unasked. Updates keep your account data, and until you take one the agent keeps its previous runtime, which is kept for windows still using it. Custom commands and externally installed CLIs stay yours.

## Privacy and permissions

Requests go to the selected agent, which sends them to its provider under that provider's terms ([Anthropic](https://www.anthropic.com/legal/privacy), [OpenAI](https://openai.com/policies/privacy-policy/), [Google](https://policies.google.com/privacy)); ACP Hub also contacts services to install agents and read models and usage, and third-party agents may make their own requests or collect telemetry. Provider keys are in `~/.acp-hub/secrets.json`, readable by your account only, and agent sign-ins live in each account's folder and stay with the agent, which never receives an API key: the hub keeps variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `GEMINI_API_KEY` out of their environment. Logs can contain diagnostic details.

**ACP Hub automatically approves permission requests from an agent's own built-in tools**, which are off by default; client tools are unaffected, since the client's own confirmation decides. Use only agents and workspaces you trust.

## Contributing

`npm ci` and `npm run compile`, then `npm run server`, `npm test`, `npm run lint` and `npm run typecheck`. Press **F5** for an Extension Development Host; `npm run package` builds a VSIX.

Agent metadata lives in the [registry](registry/agents.json) (`npm run generate` after changing it), and custom agents implement `AgentAdapter` in `src/adapters`. See the [design](docs/superpowers/specs/2026-10-30-acp-hub-design.md) and the [parity checklist](docs/parity-checklist.md).

To release, bump `package.json` and `package-lock.json`, rename the changelog's `Unreleased` section, run the [parity checklist](docs/parity-checklist.md), then `npx vsce publish` or the **Release** workflow (needs `VSCE_PAT`).
