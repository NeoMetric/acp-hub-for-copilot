# Read-only tools run side by side

## Why

Claude asks for several tools in one message, but Claude Code runs a tool of an
MCP server alongside others only when the server marks it `readOnlyHint`. The
bridge marked nothing, so every call of a chat ran one after another.

## What

Claude Code's own rule, applied to the client's tools: a tool that changes
nothing may run alongside other such tools; any other tool runs on its own.

- The client names its read-only tools in a neutral field of the wire contract,
  `acp.readOnlyTools`. The server stays client-neutral: it only reads the list.
- The server marks those tools `readOnly`, and the bridge lists them with
  `annotations: { readOnlyHint: true }`.
- VS Code does not tell a language model provider which tools only read, so the
  VS Code host keeps the list (`src/hosts/vscode/readOnlyTools.ts`): what Claude
  Code runs side by side of its own tools, and the agent host tools VS Code marks
  read-only itself.
- Sub-agents (`task`, `runSubagent`, `execution_subagent`) are on the list too,
  though they may write: Claude Code runs its own side by side.

## Approaches

1. **A list of read-only tools in the client (chosen).** Exact, and a tool the
   list does not know runs on its own, as it did before.
2. Guessing from names such as `list_*` or `get_*`. Less to keep up, but a wrong
   guess lets a tool that writes run alongside others.

## Not covered

- Shell commands. Claude Code decides per command; the bridge sees a tool, not a
  command, so `powershell` stays on its own.
- Codex. Its only switch, `supports_parallel_tool_calls`, holds for a whole MCP
  server, so it cannot tell a read from a write. Codex stays sequential.
