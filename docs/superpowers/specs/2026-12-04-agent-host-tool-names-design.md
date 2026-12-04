# Agent host tool names — design

Approved in conversation on 2026-12-04 (short design for a small change).

## Intent

Settings → Agent host shows each agent's tools as groups ("Shell and files", "Web"), with a switch where a group can be turned off. The names inside a group are shown as one cut-off line, hidden entirely below 640 px, and for every agent they come from the hand-written catalogue in `registry/agents.json`. That catalogue has drifted: Claude's real list has nine tools it lacks (`Skill`, `ToolSearch`, `PowerShell`, …) and lacks five it has.

The user wants to see the actual tools: an arrow on each group that opens the list of its tool names, with the names taken from the agent itself wherever the agent can report them.

## Goals

- Every group row (built in, ACP Hub, Codex apps) has an arrow that opens its tool names. Closed by default; the open state survives the page's redraws.
- Claude's and Codex's built-in names come from the agent, with no model call and no tokens, once after the server starts and on **Look again**.
- Codex app rows can open to their tool names.
- Live names that fit no catalogue group go under **Other**. The agent's own MCP servers (such as a claude.ai connector) get a read-only group each.

## Non-goals

- New switches. Switches stay on the catalogue's groups; Other and MCP server groups have none.
- Fixing the catalogue's switch fragments (for example Claude's `Agent` vs `Task`). The live list makes drift visible; correcting it is separate work.
- Antigravity live names: it has no way to list its tools without a prompt (recon 2026-12-02 and 2026-12-04), so it keeps the hand-written names.
- The chat-completions path. Nothing here touches it.

## Recon (2026-12-04)

- **Claude.** `claude -p /context --output-format stream-json --verbose --no-session-persistence` (the `claude` program the Agent SDK ships beside `claude-agent-acp`) emits `system/init` with `tools` and `mcp_servers`, then answers locally: $0, 0 tokens, about 2–4 s. The list varies run to run only by account connectors that finish connecting before the turn (`mcp__claude_ai_Claude_Docs__*`). Run in the account's workspace folder, it adds no project folder.
- **Codex.** `codex debug prompt-input` renders the model input locally (about 2 s, no tokens). Its first item, `additional_tools`, holds namespaces of tools; code mode puts the shell and patch tools inside `functions.exec`'s description as `` ### `name` `` headings. Hosted tools (`web_search`, `image_generation`) and app tools are not in it. Apps come from the existing `mcpServerStatus/list` scan, whose entries already carry each tool.
- **Antigravity.** No listing (no subcommand, nothing at stream start for a slash command, `/permissions` gives scopes only).

## Approaches

1. **Live where the agent reports, hand-written elsewhere** — chosen. Accurate for Claude and Codex, honest about Antigravity.
2. Fix the hand-written lists and add the arrow only. Simplest, but stale after every CLI update and never shows what the agent really has.
3. Live for Claude only. Leaves Codex on the stale list though it can report.

## Design

- **Native hooks** (`src/adapters/native`, AHP path): a new optional `scanTools(ctx, accountEnv, timeoutMs, signal)` returning `{ names: string[]; servers: Array<{ name: string; tools: string[] }> }`. Claude runs the `/context` check; Codex runs `debug prompt-input` with the account's `CODEX_HOME` (its own config, without the hub's switched-off fragment, so switched-off tools still appear). Process handling (timeout, abort, kill tree) follows the app scan. `ScannedApp` gains `names`.
- **AgentHostTools** runs the app scan and the tool scan side by side per account, at start and on Look again. A group's names: the live names that match its catalogue names (a trailing `.*` matches a prefix); when none match, its hand-written names. Unmatched live names form **Other**. Each MCP server Claude reports forms a read-only group named after the server (Codex's prompt input carries no MCP servers; its apps come from the app scan). The hub's own server (`hub`) is left out. Scans keep their last good result when one fails.
- **Page**: each row with names gets a chevron button (`aria-expanded`) that opens a wrapped list of the names under the row. The page keeps the open rows in a set, keyed by account, kind and id, like its other open panels. The old one-line names are removed.

## Left to the builder

Exact type and class names, copy of the Other group, and test layout, following `DESIGN.md` and the existing `.tool-row` styles.
