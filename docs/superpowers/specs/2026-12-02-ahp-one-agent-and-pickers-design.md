# AHP: one agent, permissions, Autopilot, any ACP agent: design

Status: draft (2026-12-02). Follows `2026-12-02-ahp-native-agents-design.md` and its partial live check.

## Intent

The live check of the AHP native agents worked, but showed gaps in how the AHP path feels next to
VS Code's own harnesses, and one cost:

- **One agent, not a dropdown of agents.** Today every agent is a separate AHP agent, so the user
  picks Claude or Codex before picking a model. The user wants one "ACP Hub" agent whose model
  list holds every model as `provider/model`.
- **Permissions picker.** VS Code shows one for its own harnesses. The AHP path shows nothing, so
  each agent runs in whatever approval mode its CLI starts in.
- **Agent mode picker with Autopilot.** The user has used Copilot's Autopilot for over a year and
  wants the same behaviour on every agent the hub runs.
- **Cost: Codex was very slow.** Codex starts in its "Auto review" mode, which runs a second model
  call ("Guardian Review") before each tool call. One short task took 1m38s.

Two demands shape all of it:

- **Consistency.** Through the hub, every agent behaves the same way, as `AGENTS.md` loading
  already does. Where agents differ, the hub drives the behaviour itself.
- **The Nth agent needs no new code.** Antigravity, which the AHP path leaves out today, is the
  test of that.

## Goals

- **One AHP agent, "ACP Hub".** Its model list holds every model of every enabled agent and
  account, named `<prefix>/<model name>` (for example `claude/Sonnet`, `codex/GPT-6`,
  `google/Gemini`, `claude-2/Opus` for a second Claude account).
- **Switching agents mid-chat works.** Picking a model of another agent continues the same chat on
  that agent. The new agent gets the conversation so far as text on its first message, built by
  the existing "Restored chat detail" settings (see Handoff).
- **Permissions picker** with Manual and Allow all, on every agent. Allow all is the default (user's choice, 2026-12-02).
- **Mode picker** with Interactive and Autopilot, on every agent. Interactive is the default.
  Autopilot follows Copilot's standard Autopilot loop, driven by the hub.
- **Codex is fast.** Manual on Codex means its ask-first mode, not Auto review, which the hub never
  selects.
- **Antigravity on the AHP path**, running with its CLI defaults like Claude and Codex.
- **Any ACP agent works with no code.** An agent added to `registry/agents.json` (built-in or
  manifest) runs on the AHP path with its CLI defaults, and both pickers work on it. Matching the
  permission levels to its own modes, where it has them, is data in its registry entry.

## Non-goals

- **Plan mode.** The user does not use it. It can come later, as the agent's own plan mode.
- **Assisted permissions** and the **Sandbox toggle.** Not offered (user's choice).
- **Per-tool allow and deny lists** (the protocol's `permissions` key). Later.
- **"Advanced Autopilot"**, where a separate model call judges whether the task is done. It costs a
  model call per stop and needs a model the hub would have to choose.
- **Autopilot's retry of failed requests and its tool-call limit.** The hub cannot tell a passing
  error from a quota error for an arbitrary agent, and agents keep their own limits. Later, if
  wanted.
- **The chat-completions path.** Unchanged in every way, as before.
- **A separate setting for the switch handoff.** It shares the restore settings (user's choice).

## Anti-goals

- **Code per agent for the pickers or Autopilot.** If an agent needs a `switch` or an `if` to get
  either working, the design has failed the "N agents" goal.
- **An Autopilot that loops without end.** It must stop by itself (see the safety stops).
- **Client knowledge in the server.** No VS Code or Copilot names, prompt text or conventions.

## Constraints

- **Frozen chat path.** Never edit `src/engine/chat/**`, `src/engine/acp/**`,
  `src/adapters/claude.ts`, `src/adapters/codex.ts`, `src/adapters/codexHome.ts`,
  `src/core/adapter.ts`, `src/core/accounts.ts`, `src/core/presets.ts`, or the chat-completions
  code in `src/hosts/http`. `test/unit/chatPathFrozen.test.ts` must pass unchanged after every task.
- **No cross imports** between the AHP path (`src/hosts/ahp`, `src/engine/agentRuns`,
  `src/adapters/native`) and the chat path (`src/engine/chat`, `src/hosts/http/server.ts`);
  `test/unit/pathBoundary.test.ts` must stay green with its allow-list unchanged.
- **Client neutrality** (`AGENTS.md`): no client names, text or parsing in
  server code. See "Text the hub writes" for the one deliberate, neutral exception.
- **Everything under `~/.acp-hub`**; AHP processes keep their records, logs and workspace under
  `<account folder>/ahp`.
- **`/v1/runs` stays dormant.** Nothing is built on it.
- **Keep it simple.** Data over code; one obvious way per thing.

## Approaches considered

**Permissions.**

1. **Per-agent code.** Each native profile maps the levels to its agent's modes in TypeScript.
   Rejected: every new agent needs code.
2. **Hub policy only.** The hub answers the agent's permission requests itself (Allow all approves,
   Manual forwards) and never touches the agent's modes. Works for any agent, but cannot get Codex
   out of Auto review, which reviews before it asks.
3. **Hub policy plus a mode map as data (chosen).** The hub policy is the floor every agent gets.
   An agent whose registry entry has a mode map also has its own mode set to match, which fixes
   Codex and costs a few lines of JSON per agent.

**Autopilot.**

1. **The agent's own mode.** No ACP agent has a "keep going until done" mode, so this cannot be
   consistent. Rejected.
2. **Advanced Autopilot**, a judge model after each stop. Rejected (see Non-goals).
3. **Copilot's standard Autopilot loop, driven by the hub (chosen, user's choice).** A completion
   tool plus nudges when the agent stops without it, with safety stops. Works on any agent because
   it needs only what every ACP agent has: prompts, stop reasons and MCP tools.

**Mid-chat switch.** The user chose to allow it, with the handoff text built by the existing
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
- A neutral framing line, such as "The conversation so far in this chat:", comes before the
  transcript. *(Builder's call: exact wording and layout.)*
- The control page's description of "Restored chat detail" is updated to say it also applies when a
  chat switches agents.

### Picker keys

The pickers are two session config properties, both `sessionMutable` and `chatMutable`, with labels
and descriptions in neutral text written by the hub. The server knows them only as two neutral
ideas: **approval** (`manual`, `allowAll`) and **mode** (`interactive`, `autopilot`).

**The client names them.** The published Agent Host Protocol (`@microsoft/agent-host-protocol`
1.1.0, the version the host speaks) defines no well-known config keys. The names VS Code draws as
its permission and mode pickers (`autoApprove` with `default` / `autoApprove`, `mode` with
`interactive` / `autopilot`) are VS Code's own convention, so they are client knowledge and must not
be in server code.

- The wire contract (`src/hosts/http/wire.ts`) gains a neutral, optional field on the report the
  client already sends about itself (`ClientFoldersWire`, `PUT /v1/client/folders`): for each idea,
  the property key and the value for each level. *(My call: riding on the existing report needs no
  new route and no change to `server.ts`.)*
- The VS Code extension (`src/hosts/vscode/ahpHost.ts`) fills it in with VS Code's names.
- Inside the server, values live only under the neutral ideas. Key names are a thin alias at the
  edge, applied when the schema is written and when a config change is read.
- **Without any report the server is complete:** it offers the two properties under neutral keys of
  its own (`approval`, `agentMode`) with neutral levels. A client that sends nothing, such as a
  harness built on AHP later, gets both pickers and every behaviour behind them.
- **The names are fixed per session when it is created**, from the latest report or else the
  neutral ones, and stored with the session. A later report from another client never renames the
  keys of an existing session, so its values are never lost. *(My call.)*
- The schema describes itself (title, enum, labels, descriptions), so any client that draws session
  config generically shows working pickers whatever the key names are; a client's own names only
  buy it its own special picker UI.
- A chat's value wins over its session's value: the client may change either
  (`chat/configChanged` or `session/configChanged`), and the protocol gives a chat no inheritance, so
  the hub reads the chat's value first, then the session's, then the default.

### Permissions picker

- **Approval**: Manual and Allow all (default, user's choice, 2026-12-02). A stored value that is present but unknown reads as Manual.
- **What each level does**, in order:
  1. If the agent's registry entry maps the level (see Mode map), the hub sets those config
     options on the agent's session.
  2. The hub's own policy then applies to every permission request the agent still sends:
     - Manual: forwarded to the user, as today.
     - Allow all: answered by the hub with the agent's allow option (`allow_once`, else
       `allow_always`), never shown. `allow_once` first because agents with no allow-all mode
       remember `allow_always`, so Manual would not ask again.
- Client tools the client runs itself are approved by the client, which reads the same config
  value. The hub does nothing extra for them.
- **A change mid-turn** applies to the hub's policy at once: the hub reads the chat's current value
  each time a permission request arrives. The agent's own options are set before the next turn.
  *(My call.)*
- **Subagents** (child runs opened by the hub's `task` tool) take the parent chat's permission level,
  mapped onto the child's own agent. *(My call: a Codex child of an Allow all chat must not fall back
  to Auto review.)*

### Mode map (registry data)

An optional `sessionModes` field on an agent in `registry/agents.json`. Each level names the ACP
session config options to set, as option id to value. Either level may be left out.

```json
"sessionModes": {
	"manual":   { "mode": "default" },
	"allowAll": { "mode": "bypassPermissions" }
}
```

Values for the three built-in agents, from their ACP adapters:

| Level | Claude (`mode`) | Codex (`mode`) | Antigravity (`mode`) |
|---|---|---|---|
| Manual | `default` | `workspace-write` | `default` |
| Allow all | `bypassPermissions` | `agent-full-access` | none: hub auto-approves (1) |

(1) Antigravity's allow-all is only a launch flag (`agy acp --dangerously-skip-permissions`), which
would apply to every chat on its process, not one. Its ACP modes are `default`, `accept-edits` and
`plan`. So for Antigravity, as for any agent without a per-session allow-all, the hub answers the
permission requests itself.

- **When options are set:** when a run's session opens, and before a turn whose chat's approval
  value changed since the last turn. Set with `setConfigOption`, one call per option.
  An option or value the session does not offer is skipped with a debug log line; the hub policy
  still applies.
- The field is read only by the AHP path. `RegistryAgent` in `src/core/vendors.ts` gains the optional
  field; the chat path never reads it, so it is untouched.
- *(Builder's call: confirm each value against the live adapter before writing it, as was done for
  Antigravity; drop any that does not exist.)*

### Autopilot

The hub copies Copilot's standard Autopilot loop. It needs nothing from an agent beyond what every
ACP agent has, so it works the same on all of them.

- **Mode**: Interactive (default) and Autopilot.
- **Completion tool.** Every AHP run's hub tools (beside `task`, `read_agent` and the rest, on the
  tool bridge) include a `task_complete` tool with an optional `summary` string. Its description
  says: call it only when the whole task is done and verified, after a short text summary; not while
  steps remain, after an unresolved error, or with untested changes. Calling it returns a short
  acknowledgement and marks the turn complete; in Interactive nothing else happens. The server never
  sends the call to the client, so no client has to know the tool exists.
- **Why always offered.** Some agents read their tool list only when a session opens (the chat path
  reopens sessions to change tools for that reason), so a tool added when the user switches to
  Autopilot mid-chat might never be seen. Offering it always makes a mode switch take effect at once
  on every agent, with no session reopen. The cost is that agents may call it at the end of
  Interactive turns too, which is hidden and harmless. *(My call.)*
- **The loop.** Each user turn may send the agent several prompts, in the run service's existing
  follow-up loop (the one that tells the agent a background child has finished). When the agent's
  prompt ends with stop reason `end_turn`, `max_tokens` or `max_turn_requests`, the chat is in
  Autopilot, and `task_complete` has not been called in this turn, the hub sends a **nudge** prompt
  and the turn goes on. `cancelled` and `refusal` never get a nudge.
- **The nudge** says, in the hub's own neutral words: the task is not marked complete; do not
  repeat the previous answer, pick up where you left off; stop planning and implement; decide open
  questions yourself rather than asking; work around errors; when truly done, write a short summary
  and call `task_complete`.
- **Safety stops:**
  - if the agent's answer to a nudge made no tool calls, the turn ends (Copilot's rule: it is
    effectively done, and more nudges only waste tokens);
  - at most 10 nudges in one user turn. *(My call. Copilot resets its nudge count whenever the
    agent does real work and is bounded in the end by its tool-call limit, which the hub does not
    have; a fixed cap per user turn is the simple bound. Each nudge gives the agent a whole turn of
    its own, so 10 is plenty for long tasks.)*
- **When to nudge.** Any stop without `task_complete` is nudged, so an agent that stops to ask
  "shall I go on?" is told to decide and keep going. *(My call. Copilot's VS Code loop treats a
  stop that ends in text as done, but its CLI runtime nudges every stop without the tool; the user
  wants agents kept going, and the safety stops bound the cost.)*
- **What the user sees.** Each nudge shows one short line in the turn, such as "Autopilot: task not
  marked complete, continuing". The nudge prompt itself is not shown as a user message.
- **Questions.** An agent asking a structured question through ACP is already declined by the hub;
  an agent asking in plain text gets a nudge that tells it to decide. Question tools the client runs
  itself are the client's to handle; it sees the chat's mode value as it sees the approval value.
- **Within permissions.** Autopilot does not change the permission level. Under Manual, approval
  prompts still wait for the user, as in Copilot.
- **Mode changes** apply from the next agent prompt. Switching to Interactive mid-turn lets the
  turn end at the agent's next stop.
- **Subagents** never run in Autopilot; their parent's loop goes on while they work. *(My call.)*
- **Where it lives.** In `src/engine/agentRuns` (the follow-up loop and hub tools are there),
  reading the chat's mode through what the AHP host passes with each turn. *(Builder's call: the
  exact shape of that per-turn field.)*

### Any AHP client

The user will later build a harness of their own on AHP, so nothing here may need VS Code. What a
client has to do, all of it plain AHP:

- **Nothing, to get every behaviour.** One agent with every model, the agent switch with its
  handoff, both permission levels and Autopilot all run in the server. A client only sets two config
  values, which it finds in the session's self-describing schema.
- **Optional:** report its own key names for the two pickers (see Picker keys), only to get its own
  special picker UI.
- **Its own client tools:** a client that runs tools itself approves them itself, reading the same
  approval value. That is inherent to AHP client tools, not to VS Code.

What keeps it that way:

- All VS Code knowledge stays in `src/hosts/vscode`: the picker names it reports, and nothing else
  new.
- **A neutrality test.** `test/unit/pathBoundary.test.ts` (or a sibling) also fails if a source file
  on the AHP path (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`) contains a client
  name (`vscode`, `copilot`, case-insensitive), apart from the protocol package's own import name.
- **A client-free end-to-end test.** A test drives the AHP endpoint as a bare AHP client: creates a
  session with no client report, sets Allow all and Autopilot under the neutral keys, and sees a
  prompt auto-approved, a nudge and the turn ending at `task_complete`, with fake agents.
- **Extending is data or one enum value.** A new agent is a registry entry. A new mode later (Plan)
  is one more neutral level plus its registry mapping, with no client change beyond, optionally,
  its name.

### Text the hub writes

The server rule says the client owns the prompt and the server writes no text of its own. This
design adds three neutral texts the hub writes for the model, as a deliberate exception that names
no client: the `task_complete` tool description, the Autopilot nudge, and the handoff framing line.
They exist because the hub, not the client, drives Autopilot and the agent switch. They are written
in the hub's own words, not copied from Copilot. `AGENTS.md`
gain one line naming these as the only hub-written model text on the AHP path.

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
  `workspace-write`), which is what ends the Guardian Review slowness.

### Rules files

- `AGENTS.md`, under "Two paths, kept apart": an agent's AHP permission behaviour is data in
  `registry/agents.json`, never code per agent; Autopilot is the hub's own loop, the same for every
  agent.
- The hub-written text exception above, in both rules files.

## Testing

- Unit tests for:
  - one root agent with every model and its name;
  - the switch: close, fresh run, handoff on the first turn only, none on a same-agent model change;
  - the handoff builder in compact and full, with the size limits;
  - each permission level with and without a mapping, including hub auto-approve on Allow all;
  - options re-set only when the value changed;
  - a child run taking the parent's permission level;
  - a manifest agent offered on the AHP path;
  - the Antigravity profile writing no agent file;
  - Autopilot: `task_complete` ends the turn; a stop without it gets a nudge; no nudge on
    `cancelled` or `refusal`; a nudge answered without tool calls ends the turn; at most 10
    nudges per user turn; Interactive sends no nudge and ignores a `task_complete` call;
    children never nudged;
  - picker names: the client's reported names are used when present, the neutral ones otherwise;
    a chat's value wins over its session's.
- `chatPathFrozen.test.ts` and `pathBoundary.test.ts` unchanged and green.
- **Live check with the user** in the test environment: one agent with all models; Codex in Manual
  without Guardian Review; Allow all runs without prompts; Autopilot keeps Claude, Codex and
  Antigravity going on a multi-step task and stops at `task_complete`; a Claude → Codex switch
  mid-chat that knows the earlier conversation; Antigravity answering with `AGENTS.md` loaded.
  Plus the checks left from the previous live check (Codex child chat, reload keeps history,
  Copilot through chat-completions unchanged).

## Left to the builder

- Where the handoff builder and the mode-map reader live inside the AHP path.
- Exact labels, descriptions, notice lines and the wording of the three hub texts (neutral, short).
- How the AHP host reads the three restore settings (a getter handed in by the composition is the
  expected shape).
- Model name format details and ordering ties.
