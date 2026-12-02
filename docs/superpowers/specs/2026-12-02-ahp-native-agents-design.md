# AHP native agents: design

Status: approved (2026-12-02). Follows `2026-12-01-ahp-host-design.md` and the Task 10 live check.

## Intent

The server has two paths in, and they serve different needs:

- **The chat-completions path** (`POST /v1/chat/completions`) is a deliberately bare bridge. Claude
  runs with `settingSources: []`, Codex runs with its own tools switched off, and so on. The user
  spent a long time getting it there. It must not change in any way.
- **The AHP path** (`/ahp`) should behave like VS Code's own Claude and Codex harnesses: the agent
  runs with its CLI's default behaviour. That means its own tools, its own approvals and its own
  instruction files, so one `AGENTS.md` per repo works for Copilot, Claude and Codex alike.

Today the AHP path borrows the chat-completions processes and their stripped settings. The live
check showed what that costs: Claude reads no `AGENTS.md` or `CLAUDE.md`, and Codex has no shell.

## Goals

- **AHP Claude** runs with its CLI defaults:
  - all built-in tools;
  - default setting sources, so `AGENTS.md` and `CLAUDE.md` load;
  - default approvals, shown as AHP confirmations.
- **AHP Codex** runs with its CLI defaults: its own shell, edits and other features, its own
  approvals, and `AGENTS.md`.
- **The extras stay.** AHP agents still get the server's own tools (`task`, `read_agent`,
  `write_agent`, `list_agents`, `stop_agent`) and the client's AHP tools, both through the tool
  bridge. Client plugins and the rules fold work as now.
- **Own processes.** AHP agents run in processes of their own, never in a chat-completions
  process.
- **Separate code.** It is always clear which path a file serves.
- **Small fix.** A shell command's terminal card shows the command, not `{}`.

## Non-goals

- `.github/copilot-instructions.md` and other Copilot-only instruction files. `AGENTS.md` is the
  convention; no settings tab, no extra sending.
- The VS Code Agents window. It has a known path, kept for later.
- A native profile for Google (Antigravity). Until it has one, it is not offered on the AHP path.

## Anti-goals

These make the work a failure even if AHP works:

- any change to what the chat-completions path does, including:
  - launch commands, arguments and environment;
  - session parameters;
  - its processes, their lifetime and its caches;
- one function that branches on the path;
- AHP code reaching into chat-completions code, or the other way round.

## Constraints

- **Client neutrality** (`AGENTS.md`): no VS Code or Copilot names, conventions or prompt text in
  server code. "Run the CLI with its defaults" is agent knowledge, so it belongs in the adapters.
- **Shared code** only where it will never need to differ per path. When in doubt, keep a copy per
  path.
- **No edits to chat-completions files**, other than what is needed to stop AHP code depending on
  them. Even that must preserve behaviour byte for byte, proven by tests written before the change.
- **Same accounts.** AHP processes use the same agent installs and the same accounts as the
  chat-completions processes.

## Approaches

- **A. Separate agent processes for the AHP path (chosen).** The AHP path starts its own Claude
  and Codex processes with a native profile. Chat-completions processes and code stay as they are.
  - Cost: up to one extra process per agent while AHP sessions are in use.
  - Chosen because it is the only approach that keeps the chat-completions path provably
    untouched.
- **B. Shared processes with per-session defaults (rejected).** Claude takes its options per
  session, but Codex's tool switches are fixed when its process starts. B would also run AHP
  sessions inside chat-completions processes.

## The code boundary

| Part | Path | Where |
|---|---|---|
| Chat-completions engine | chat-completions | `src/engine/chat`, the chat route in `src/hosts/http` |
| Today's adapter `launch` and `sessionParams` | chat-completions | `src/adapters/*.ts`, unchanged |
| AHP host | AHP | `src/hosts/ahp` |
| Runs engine (`RunService`, subagents, edit tracking) | AHP | `src/engine/agentRuns` |
| AHP agent processes | AHP | new, under `src/engine/agentRuns` |
| Native profiles (launch and session parameters per agent) | AHP | new `src/adapters/native/` (`claude.ts`, `codex.ts`) |
| ACP client and protocol | shared | `src/engine/acp` |
| Tool bridge | shared | `src/engine/mcp` |
| Installs, accounts, registry, model and usage knowledge | shared | `src/core`, the adapters' non-launch parts |

The shared rows are protocol and agent facts that hold whichever path asks.

**Detangling.** `RunService` now imports from `src/engine/chat`: `ChatService` for the agent
client, plus `openingPromptOf`, `bridgeServer`, `findModelOption`, `findEffortOption` and the
`AgentApi` types. After the change, AHP-path code imports nothing from `src/engine/chat`:

- it gets agents from its own process holder;
- it uses its own copies of the small helpers, or a shared equivalent in `src/engine/acp` or
  `src/engine/mcp`.

**Boundary test.** A test enforces the split in both directions:

- AHP-path folders import nothing from `src/engine/chat` or the chat route;
- chat-completions folders import nothing from `src/hosts/ahp`, `src/engine/agentRuns` or
  `src/adapters/native`.

## How it works

**AHP agent processes.** The AHP path keeps one process per agent, started on first use and
stopped when idle, the same lifecycle as the chat-completions path but with its own holder. A
process is launched from the agent's native profile:

- the same install;
- the same account folder for credentials;
- none of the chat-completions path's stripping.

**Claude native profile.**
- Launch: as the CLI would run by default for that account.
- Session parameters set only what the AHP path must decide:
  - `cwd`;
  - the tool bridge in `mcpServers`, with its tools allowed up front;
  - model and effort;
  - client plugins;
  - the rules fold as `systemPrompt.append`.
- Left at the CLI defaults: no `tools` list, no `settingSources`, no `strictMcpConfig`.

**Codex native profile.**
- Launch without the disabled built-in features, the excluded code-mode namespaces, or the
  `agents.enabled: false` override. Codex's mode and approvals are its own defaults.
- The tool bridge, model, effort and rules fold are given the same way as today, through Codex's
  own mechanisms.

**Presets.** These are a chat-completions-era idea for switching an agent's own tool groups. On the
AHP path the agent always has all of its own tools, so presets are dropped there. The client's
tools are all offered beside the agent's own.

**Subagents.** `task` children on the AHP path run in AHP processes too, including cross-agent
children. For example, a Claude parent can run a Codex child.

**Models.** The AHP path lists the same models. It reads them without starting, waking or changing
any chat-completions process.

**Terminal card.** The AHP host fills a shell card's command from the agent's later update when
the first one has no input, so `Ran {}` becomes `Ran echo hi`.

**`/v1/runs`.** It is dormant. It shares `RunService`, so after this change it also runs on AHP
processes. Nothing depends on it.

## Testing

- **Before any change**, characterisation tests that record the chat-completions path's Claude and
  Codex launch specs and session parameters for representative settings. They must pass unchanged
  after the work.
- Unit tests for both native profiles: what is set, and what is left at the default.
- The boundary test above.
- Existing suites stay green.
- **Live check, repeated:**
  - Claude: `echo hi` shows a terminal card with the command, an approval, the edit pill and
    Keep/Undo, and an `AGENTS.md` rule is followed;
  - Codex: the same, plus its own shell;
  - a Claude `task` with a Codex child;
  - a reload keeps history;
  - a chat-completions turn in Copilot behaves exactly as before.

## Decided

- **Home folder (user).** Everything stays under `~/.acp-hub`. AHP processes use the same account
  folders as the chat-completions path, for example `~/.acp-hub/accounts/claude/claude-config`.
  User-level instruction files, settings and skills come from there, not from `~/.claude` or
  `~/.codex`.
- **Style (user).** Use plain, scalable and flexible design. Write simple, obvious code, not clever
  code.

## Calls made after the builder check (mine; the user can override)

- **How a profile reaches the ACP client.** `src/adapters/native/<agent>.ts` builds a derived
  `AgentAdapter` from the shared one, overriding only the launch-and-session hooks:
  - `launch`, `mergeConfig`, `sessionParams` and `defaultSessionMode`;
  - `disableBuiltInTools: false`.

  The shared ACP client takes it as is. `src/adapters/*.ts`, the `AgentAdapter` type and
  `agentClient.ts` don't change.
- **Codex mode and approvals.** On the native path, `agent-full-access` is not forced; Codex keeps
  its default mode, so it asks before running commands. The AHP host already turns ACP permission
  requests into confirmations, as the live check showed for Claude's edits, so no new mapping is
  needed.
- **What native Codex keeps.** Only the bridge plumbing: the longer bridge tool timeout and the MCP
  filtering switch. Code mode and everything else is at Codex's defaults.
- **Process holder contract.**
  - It reads, from the same shared stores, whether an agent is enabled, its settings and its
    account. It finds the install through the shared `locate`.
  - It owns no sign-in flow. An AHP run on a signed-out agent fails with the same message as
    today.
  - Idle shutdown works as on the chat-completions path.
  - Whatever `targets.ts` needs from `ChatService` comes from this holder instead.
- **Models.** Listed from model data already known to the server. Listing never starts a process.
- **Boundary test.** Checks direct imports between the folders named above, in both directions.
  It doesn't follow imports transitively.
- **Presets on a native process.** Ignored, not rejected. Only the dormant `/v1/runs` sends them.
- **Google.** Filtered out where the AHP host lists agents.

## Left to the builder

- Names and file layout inside the AHP-side folders.
- Whether a helper is shared or copied, within the rule above.
- How the native process holder is written, as long as its lifecycle matches.
