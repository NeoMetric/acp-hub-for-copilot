# AHP: one agent, permissions and mode pickers, any ACP agent: design

Status: draft (2026-12-02). Follows `2026-12-02-ahp-native-agents-design.md` and its partial live check.

## Intent

The live check of the AHP native agents worked, but showed three gaps in how the AHP path feels
next to VS Code's own harnesses, and one cost:

- **One agent, not a dropdown of agents.** Today every agent is a separate AHP agent, so the user
  picks Claude or Codex before picking a model. The user wants one "ACP Hub" agent whose model
  list holds every model as `provider/model`.
- **Permissions picker.** VS Code shows Manual / Assisted / Allow all for its own harnesses. The
  AHP path shows nothing, so each agent runs in whatever approval mode its CLI starts in.
- **Agent mode picker.** VS Code shows Interactive / Plan / Autopilot. The AHP path shows nothing.
- **Cost: Codex was very slow.** Codex starts in its "Auto review" mode, which runs a second model
  call ("Guardian Review") before each tool call. One short task took 1m38s.

And one demand that shapes all of it: **adding the Nth ACP agent later must need no new code.**
Antigravity, which the AHP path leaves out today, is the test of that.

## Goals

- **One AHP agent, "ACP Hub".** Its model list holds every model of every enabled agent and
  account, named `<prefix>/<model name>` (for example `claude/Sonnet`, `codex/GPT-6`,
  `google/Gemini`, `claude-2/Opus` for a second Claude account).
- **Switching agents mid-chat works.** Picking a model of another agent continues the same chat on
  that agent. The new agent gets the conversation so far as text on its first message, built by
  the existing "Restored chat detail" settings (see Handoff).
- **Permissions picker** with Manual and Allow all, on every agent. Manual is the default (user's
  choice: those two are enough).
- **Agent mode picker** with Interactive and Plan.
- **Codex is fast.** Manual on Codex means its ask-first mode, not Auto review, which the hub never
  selects.
- **Antigravity on the AHP path**, running with its CLI defaults like Claude and Codex.
- **Any ACP agent works with no code.** An agent added to `registry/agents.json` (built-in or
  manifest) runs on the AHP path with its CLI defaults, and the permissions picker works on it.
  Mapping the pickers to its own modes, where it has them, is data in its registry entry.

## Non-goals

- **Autopilot.** In VS Code it exists only for the Copilot harness, where the Copilot runtime keeps
  the agent working until it calls a "task complete" tool and nudges it to continue otherwise, and
  the host auto-answers the agent's questions instead of asking the user. VS Code itself leaves
  Autopilot out for Codex, because Codex has only plan and default. No ACP agent has such a mode, and
  the hub would have to write its own continue prompt, which it must not. Not offered.
- **Assisted permissions.** Not offered (user's choice). Codex's "Auto review" is therefore never
  selected.
- **The Sandbox toggle.** Not offered (user's choice).
- **Per-tool allow and deny lists** (VS Code's `permissions` key). Later.
- **The chat-completions path.** Unchanged in every way, as before.
- **A separate setting for the switch handoff.** It shares the restore settings (user's choice).

## Anti-goals

- **Code per agent for the pickers.** If an agent needs a `switch` or an `if` to get a picker
  working, the design has failed the "N agents" goal.
- **A picker that silently does nothing.** When an agent cannot honour a level, the chat says so.
- **Client knowledge in the server.** No VS Code or Copilot names, prompt text or conventions.

## Constraints

- **Frozen chat path.** Never edit `src/engine/chat/**`, `src/engine/acp/**`,
  `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/codexHome.ts`,
  `src/core/adapter.ts`, `src/core/accounts.ts`, `src/core/presets.ts`, or the chat-completions
  code in `src/hosts/http`. `test/unit/chatPathFrozen.test.ts` must pass unchanged after every task.
- **No cross imports** between the AHP path (`src/hosts/ahp`, `src/engine/agentRuns`,
  `src/adapters/native`) and the chat path (`src/engine/chat`, `src/hosts/http/server.ts`);
  `test/unit/pathBoundary.test.ts` must stay green with its allow-list unchanged.
- **Client neutrality** (`.github/copilot-instructions.md`): no client names, text or parsing in
  server code.
- **Everything under `~/.acp-hub`**; AHP processes keep their records, logs and workspace under
  `<account folder>/ahp`.
- **`/v1/runs` stays dormant.** Nothing is built on it.
- **Keep it simple.** Data over code; one obvious way per thing.

## Approaches considered

1. **Per-agent code for the pickers.** Each native profile maps the picker levels to its agent's
   modes in TypeScript. Easy for three agents, but every new agent needs code. Rejected: fails the
   N-agents goal.
2. **Generic hub policy only.** The hub answers the agent's permission requests itself (Allow all
   approves, Manual forwards to the user) and never touches the agent's own modes. Works for any
   agent with no data, but cannot fix Codex's Auto review (that mode reviews before it asks) and
   cannot do Plan.
3. **Generic hub policy plus a mode map as data (chosen).** The hub policy of 2 is the floor every
   agent gets. An agent whose registry entry has a mode map also has its own modes set to match the
   pickers, which fixes Codex, gives Plan where the agent has it, and costs a few lines of JSON per
   agent. Chosen because it meets the N-agents goal and covers every case.

**Modes are the agent's own prompts.** A plan mode is mostly instructions to the model plus tool
rules. Each agent that has one carries its own: Claude Code adds its plan-mode reminder itself when
its `mode` is `plan`, Codex has built-in plan instructions for its `plan` collaboration mode, and
VS Code's own harnesses only flip those switches. The hub does the same: it selects the agent's own
mode and writes no mode prompt, so an agent with no plan mode simply has no Plan.

For the mid-chat switch: the user chose to allow it, with the handoff text built by the existing
"Restored chat detail" option rather than verbatim, and one setting for both paths.

## Design

### One "ACP Hub" agent

- `rootAgentsOf` returns a single agent: provider id `hub`, display name `ACP Hub`. Its models are
  every model `runs.models()` returns, in registry order, then account order.
- A model's id stays the hub model id (`claude/sonnet`), which `resolveRunTarget` already resolves
  to an agent and account. Its name is `<prefix>/<model name>`. *(Builder's call: exact name format
  beyond "prefix, slash, model name".)*
- A new session always has provider `hub`. A turn with no model uses the first model in the list.
- **Saved sessions** from before this change name `claude` or `codex` as provider. They exist only
  in the test environment, since this branch is unreleased. *(My call: load them as `hub` if that is
  a one-line mapping; otherwise drop them.)*

### Switching agents mid-chat

- A chat holds one live run at a time. The stored run of a chat records the agent key it runs on
  (`StoredRun.agent`; a record without one is taken to match).
- **Same agent, other model:** as today, the run stays and only the model changes.
- **Other agent:** the AHP host (`turnFlow`) closes the old run, opens a fresh run on the new agent
  (no resume), and sends the handoff text before the user's message on the first turn. `RunService`
  keeps refusing an agent change inside one run; the switch is the host opening a new run.
- Switching back to an earlier agent is another switch: a fresh run with a fresh handoff. *(My
  call: simplest, and keeps one rule.)*
- The handoff happens only on a switch, never on an ordinary reopen of the same agent.

### Handoff text

- Built from the chat's own AHP record (its turns: user messages, response text, tool calls with
  input and result), so it works for any pair of agents.
- **Follows the existing global settings**, read the same way the control page stores them:
  - `resume.transcriptDetail`: `compact` gives messages and the names of tools that ran, without
    results, capped at `resume.transcriptMaxCharacters` with the oldest dropped first; `full`
    gives all message text, tool arguments and results, without limits.
  - `resume.transcriptMaxToolResultCharacters`, as the chat path uses it.
- The code is the AHP path's own: a small builder in `src/engine/agentRuns` or `src/hosts/ahp`
  that follows the same rules. It may copy helpers from the chat path, never import them.
- The framing line is neutral text, such as "The conversation so far in this chat:", followed by
  the transcript. No client names. *(Builder's call: exact wording and layout.)*
- The control page's description of "Restored chat detail" is updated to say it also applies when a
  chat switches agents.

### Permissions picker

- **Session config property `autoApprove`**, values `default` (Manual) and `autoApprove` (Allow
  all), default `default`, `sessionMutable` and `chatMutable`. Labels and descriptions are neutral
  text written by the hub.
- These key names are the Agent Host Protocol's own well-known config keys (declared in the
  protocol's common `sessionConfigKeys`, "names that the platform itself consumes"), alongside
  messages like `chat/toolCallReady` that the host already speaks. They are protocol vocabulary,
  not client knowledge, so the server uses them directly. *(My call; see "Open for the user".)*
- **What each level does**, in order:
  1. If the agent's registry entry maps the level (see Mode map), the hub sets those config
     options on the agent's session.
  2. The hub's own policy then applies to every permission request the agent still sends:
     - Manual: forwarded to the user, as today.
     - Allow all: answered by the hub with the agent's allow option (`allow_always`, else
       `allow_once`), never shown.
- Client tools the client runs itself are approved by the client, which reads the same config
  value. The hub does nothing extra for them.
- **A change mid-turn** applies to the hub's policy at once: the hub reads the chat's current value
  each time a permission request arrives. The agent's own options are set before the next turn.
  *(My call.)*
- **While in Plan, the hub forwards every request to the user, even under Allow all,** so the
  agent's "leave plan and start" prompt is always the user's to answer. *(My call.)*
- **Subagents** (child runs opened by the hub's `task` tool) take the parent chat's permission level,
  mapped onto the child's own agent, and always run as Interactive. *(My call: a Codex child of an
  Allow all chat must not fall back to Auto review, and a child in Plan could not do its task.)*

### Agent mode picker

- **Session config property `mode`**, values `interactive` and `plan`, default `interactive`,
  `sessionMutable` and `chatMutable`.
- Plan sets the permission options, then the agent's `plan` options on top. Interactive sets the
  agent's `interactive` options (if any), then the permission options. An agent whose plan lives
  in its own option (Codex's `collaboration_mode`) needs an `interactive` entry to undo it; an agent
  whose plan shares the permission option (Claude, Antigravity) needs none.
- **The agent may leave Plan by itself** (Claude does once its plan is approved). When the agent
  reports that an option the `plan` entry set no longer holds the plan value, the hub sets the
  chat's `mode` back to `interactive`, so the picker follows the agent. Data only, no per-agent code.
  *(My call.)*
- An agent with no plan mapping ignores Plan, and the chat shows a one-line notice once per chat and
  agent.

### Mode map (registry data)

An optional `sessionModes` field on an agent in `registry/agents.json`. Each level names the ACP
session config options to set, as option id to value. Any level may be left out.

```json
"sessionModes": {
	"manual":   { "mode": "default" },
	"allowAll": { "mode": "bypassPermissions" },
	"plan":     { "mode": "plan" },
	"interactive": { }
}
```

Values for the three built-in agents, from their ACP adapters:

| Level | Claude (`mode`) | Codex | Antigravity (`mode`) |
|---|---|---|---|
| Manual | `default` | `mode`: `workspace-write` | `default` |
| Allow all | `bypassPermissions` | `mode`: `agent-full-access` | none: hub auto-approves |
| Plan | `plan` | `collaboration_mode`: `plan` | `plan` |
| Interactive | none | `collaboration_mode`: `default` | none |

- **When options are set:** when a run's session opens, and before a turn whose chat's
  `autoApprove` or `mode` value changed since the last turn. Set with `setConfigOption`, one call per
  option. An option or value the session does not offer is skipped with a debug log line, and the
  level then behaves as if unmapped (for Plan, with its notice).
- The field is read only by the AHP path. `RegistryAgent` in `src/core/vendors.ts` gains the optional
  field; the chat path never reads it, so it is untouched.
- *(Builder's call: confirm each value against the live adapter before writing it, as was done for
  Antigravity; drop any that does not exist.)*

### Every agent on the AHP path

- `nativeAdapterOf` stops returning `undefined` for an agent without a profile. Such an agent (any
  manifest agent) runs as its adapter is, with the account environment, no built-in tools turned
  off and no default session mode, which is its CLI default.
- **Antigravity gets a small profile** (`src/adapters/native/google.ts`), because its adapter's
  launch writes a custom agent file that turns its tools off or replaces its prompt. The profile
  launches it as `googleLaunchSpec` would with built-in tools on and the prompt not replaced, so no
  custom agent file is written or named. Its session prompt goes in as the chat path does it
  (`_meta.antigravity.systemPrompt.append`). It may call exported helpers from
  `src/adapters/google.ts`, but must not change that file's behaviour for the chat path.
- Claude and Codex keep their profiles. Codex's starting mode is set by the mode map (Manual:
  `workspace-write`), which is what ends the Guardian Review slowness by default.

### Rules file

`AGENTS.md` gains one line under "Two paths, kept apart": an agent's AHP picker behaviour is data in
`registry/agents.json`, never code per agent.

## Testing

- Unit tests for: one root agent with every model and its name; the switch (close, fresh run,
  handoff on the first turn only, no handoff on same-agent model change); the handoff builder in
  compact and full with the size limits; each permission level with and without a mapping (hub
  auto-approve on Allow all, notice on unmapped Plan); options re-set only when the
  value changed; a manifest agent offered on the AHP path; the Antigravity profile writing no agent
  file; a child run taking the parent's level as Interactive; the picker following an agent that
  leaves Plan; Interactive undoing Codex's plan option; Allow all still forwarding while in Plan.
- `chatPathFrozen.test.ts` and `pathBoundary.test.ts` unchanged and green.
- **Live check with the user** in the test environment: one agent with all models; Codex in Manual
  without Guardian Review; Allow all runs without prompts; Plan on Claude; a Claude → Codex switch
  mid-chat that knows the earlier conversation; Antigravity answering with `AGENTS.md` loaded.
  Plus the checks left from the previous live check (Codex child chat, reload keeps history,
  Copilot through chat-completions unchanged).

## Left to the builder

- Where the handoff builder and the mode-map reader live inside the AHP path.
- Exact labels, descriptions and notice wording (neutral, short).
- How the AHP host reads the three restore settings (a getter handed in by the composition is the
  expected shape).
- Model name format details and ordering ties.

## Open for the user

- **Protocol keys.** This design uses the AHP keys `autoApprove` and `mode` directly, as protocol
  vocabulary. The alternative is for the client to tell the server which key names to use through a
  neutral wire field, as it reports its folders today. It is more code for the same result.
