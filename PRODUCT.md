# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers who pay for one or more AI plans (Claude, ChatGPT/Codex, Antigravity) or hold API keys (OpenCode Go, OpenRouter), and want to use those agents from GitHub Copilot Chat, the Copilot CLI or any OpenAI-compatible client. Anyone who installs ACP Hub from the repository, on their own machine. They open the control page while they code, often in a narrow VS Code panel and sometimes in a full browser tab.

## Product Purpose

ACP Hub runs the agents of the user's existing plans behind a local server on `127.0.0.1` and serves their models over an OpenAI-compatible API. The control page is where the user sees that the server is up and the agents are ready, watches plan limits and token usage, installs agents, signs in or adds keys, changes agent and server settings, renames models, and manages key-based providers. Success: one glance answers "is it working and how much have I used", and every setup step is findable without the docs.

## Positioning

It reuses plans the user already pays for, through the agents' own Agent Client Protocol, instead of selling another model subscription. One local server, any client.

## Operating Context

- The same page is served by the server at `/` in a browser tab and is shown unchanged inside VS Code's webview panel. One design must work from a narrow side panel (about 300 px) to a wide browser window.
- Views today: Agents (agent cards, accounts, providers), Models, Usage (stacked chart of input, cache read, cache write, output tokens), Server settings, Docs, plus a server status strip.
- Page is plain HTML built as strings in TypeScript (`src/ui`), one stylesheet (`media/sidebar.css`), no framework.

## Capabilities and Constraints

- Agents: install, update, uninstall, enable, sign in with the plan's account only (browser code flow), multiple accounts per agent, per-agent settings, plan-limit meters with reset times.
- API Key providers: one card per type, a label-free first key, named extra accounts, per-account keys and usage, shared connection settings, enable, replace key and refresh models. Existing labelled provider IDs stay unchanged.
- Models: rename provider and model display names, refresh lists.
- Usage history with range and per-agent / per-workspace filters, retention setting.
- Server: port, status, start/stop help when it is down.
- Keys are never shown back; they are masked.

## Brand Commitments

- Name: ACP Hub. Tagline in the README: "Your AI plans. Your agents. Any client."
- Independent, unofficial project: no Microsoft, GitHub, Anthropic, OpenAI or Google logos or brand colours as its own identity.
- The owner prefers a clean look close to the category standard (OpenAI Platform, Anthropic Console, Vercel) over themed or decorative directions.

## Evidence on Hand

- README screenshots: `claude-agent-picker-image.png`, `codex-agent-picker-image.png`, `google-agent-picker-image.png`, `primary_sidebar_image.png`.
- No logo, testimonials or metrics. Do not invent any.

## Product Principles

1. Status first: up or down, ready or not, before anything else.
2. Numbers the user can trust: limits and usage are shown exactly, with their reset times.
3. Setup without docs: every sign-in and key step explains itself in place.
4. Works narrow: the panel inside the editor is a first-class size, not a fallback.
