# Agent Runs, plan 1 of 6: technical checks

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Answer the design's technical gates G1–G5 and G7 with reproducible probe runs, and record
each result and its consequence in the design. G6 (history from the event log) needs the event log,
so it moves to plan 3.

**Architecture:** Extend the existing throwaway probes in
`docs/superpowers/spikes/2026-11-29-native-agent-sessions/`:
- `probe-acp.js` talks ACP directly to the installed agents (G1, G2, G3).
- `run-probe.js`, `probe.js`, `extension.js` and `capture-renderer.js` drive an isolated packaged VS
  Code instance (G4, G5, G7).

No product code changes. Each probe writes `result.json` (ACP) or `results.json` (VS Code) in its own
temp folder and prints the path.

**Tech Stack:** Node 24 (CommonJS), ACP over stdio JSON-RPC, VS Code stable 1.148.0 (build dir
`661626d0e7`), `@vscode/test-electron`, local `@vscode/vsce`, Chrome DevTools Protocol renderer
capture.

**Spec:** [docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md](../specs/2026-11-30-native-agent-sessions-design.md)
(section "Technical gates"). Evidence record:
[2026-11-29-native-agent-sessions-brainstorm.md](../specs/2026-11-29-native-agent-sessions-brainstorm.md).

## Global Constraints

- Spike code only. It stays under `docs/superpowers/spikes/2026-11-29-native-agent-sessions/`, which
  ESLint ignores. Nothing under `src/` changes.
- Never touch the user's own VS Code profile or `~/.vscode/argv.json`. Every VS Code run uses a fresh
  `--user-data-dir` and `--extensions-dir` under `%TEMP%`.
- Every agent run uses a fresh `fs.mkdtempSync` folder holding only synthetic fixtures.
- Every permission is denied except the one exact action the probe's own task needs, in its own
  folder.
- Codex: copy only `auth.json` into a temp `CODEX_HOME`, and delete the copy in `finally`.
- Antigravity: `--app-data-dir` is a unique name relative to `~/.gemini`. Refuse to reuse an existing
  directory, and remove only that directory afterwards.
- Stop the agent process tree by PID (the existing `finally` block does this). Never stop processes
  by name.
- Strip `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`,
  `GOOGLE_API_KEY` and `GEMINI_API_KEY` from the child environment, as `probe-acp.js` already does.
- A protocol `end_turn` is not proof that a child finished.
- Terminal and approval checks need `PROBE_VISIBLE=1`, because a hidden window breaks shell
  integration.
- Copy sanitized evidence (no auth, no account ids) to the session's
  `files/native-execution-evidence/`. Delete temp folders after recording.

## Review Focus

1. **Claude session limit hit mid-probe.** The probe must report "rate limited" as its own outcome,
   not a gate failure. Add a check in Task 1: an error mentioning `limit` sets `result.blocked =
   'rate-limit'`.
2. **A cancelled or denied child leaves the parent waiting forever** (seen with Codex). Every prompt
   has a hard timeout, and timing out is a recorded outcome, never a hang. Task 2 asserts that
   `result.outcome` is always set.
3. **Leftover agent processes or a leftover Codex `auth.json`.** After every run, Task 1's check
   lists processes whose command line contains the run's temp folder, and requires none. It also
   requires that `codex-home/auth.json` is gone.
4. **A hidden VS Code window producing false negatives** for cards. Tasks 4 and 5 refuse to run
   unless `PROBE_VISIBLE=1`.
5. **Probes that leave edits outside the temp folder.** Task 1 rejects any `fs/write_text_file`
   whose path is outside the run's root, answers it with an error, and records it.

---

### Task 1: G1, where each agent's edit content comes from

**Files:**
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/probe-acp.js`

**Interfaces:**
- Produces: CLI `node probe-acp.js <agent...> --edit [--client-fs]`. Writes `result.json` with
  `result.edit = { clientFsWrites: Array<{path, bytes, at}>, diffBlocks: Array<{toolCallId, path,
  hasOldText, hasNewText, at}>, statusTimeline: Array<{toolCallId, status, at}>, fileChangedAt:
  number|null, finalContent: string, outcome: 'edited'|'not-edited'|'timeout'|'rate-limit'|'error' }`.

- [ ] **Step 1: Add the `--edit` mode.**
  - Write `fixture.txt` with `PROBE_VALUE=17\n`.
  - Prompt: "This is a synthetic capability check in an empty temporary folder. Using your own
    file-editing tool, change PROBE_VALUE=17 to PROBE_VALUE=18 in fixture.txt. Edit nothing else
    and run no commands."
  - Enable each agent's edit tools:
    - Claude: `tools: ['Read', 'Edit', 'Write']`.
    - Codex: `CODEX_CONFIG` = `{ features: { shell_tool: false, unified_exec: false } }`, so it must
      use `apply_patch`, which Codex offers by default (see the `functions` namespace note in
      `src/adapters/codex.ts`). Leave `INITIAL_AGENT_MODE` unset so edits are allowed.
    - Antigravity: default tools.
  - Permission policy: allow once only when the request's tool call names `fixture.txt` inside
    `root` and its kind is `edit`. Cancel everything else.
  - Watch the file with `fs.watch` and record `fileChangedAt`.
  - Record every `tool_call` and `tool_call_update` status with `Date.now()`, and every `diff`
    content block.
  - Prompt timeout: 180 s.
- [ ] **Step 2: Add the `--client-fs` variant.**
  - Advertise `fs: { readTextFile: true, writeTextFile: true }`.
  - Implement `fs/read_text_file`: read inside `root` only.
  - Implement `fs/write_text_file`: write inside `root` only, record `{path, bytes, at}`, and reject
    other paths with JSON-RPC error `-32602`.
  - Keep the `method not found` error for every other client method.
- [ ] **Step 3: Add the post-run checks** (Review Focus 1, 3 and 5) at the end of `probe()`.
  - Set `result.blocked = 'rate-limit'` when any error text matches `/limit/i`.
  - Assert that no process command line contains `root` (`Get-CimInstance Win32_Process`).
  - Assert that `codex-home/auth.json` no longer exists.
  - Exit code 1 on any violation.
- [ ] **Step 4: Run each mode for each agent.**
  - Run: `node docs\superpowers\spikes\2026-11-29-native-agent-sessions\probe-acp.js claude codex google --edit`
  - Then the same command with `--client-fs` added.
  - Expected: six `result.json` files, each with `edit.outcome` set and the post-run checks passing.
- [ ] **Step 5: Classify each agent's edit source** as `client-fs`, `diff-blocks` or `snapshot`,
  in the design's order of preference:
  - `client-fs` if `clientFsWrites` holds the edit.
  - Otherwise `diff-blocks` if a diff block holds the old and new text before or at `completed`.
  - Otherwise `snapshot`.
  - Also note whether `fileChangedAt` came before the first `in_progress` status, which would mean
    no barrier at all.
- [ ] **Step 6: Commit.**
  `git add docs/superpowers/spikes && git commit -m "spike: probe where agent edits can be observed (G1)"`

### Task 2: G2, native child cancellation and model reach (Claude, Codex)

**Files:**
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/probe-acp.js`

**Interfaces:**
- Consumes: the `probe()` structure and permission handler from Task 1.
- Produces:
  - CLI `--cancel-child=parent|child` writes `result.cancel = { childSessionId, cancelSentAt,
    lastChildEventAt, childReportedState, parentStopReason, outcome: 'stopped'|'kept-running'|
    'timeout' }`.
  - CLI `--child-model=<model-id>` writes `result.childModel = { requested, reported: string|null,
    evidence: string, outcome }`.

- [ ] **Step 1: Add `--cancel-child`.**
  - Write `slow.ps1` with `1..60 | % { Start-Sleep 1; "tick $_" }`.
  - Prompt the agent to launch exactly one native child that runs `pwsh -File .\slow.ps1` and
    reports the last tick.
  - Allow once only for that exact command line in `root`.
  - Record the child session id from the first subagent event:
    - Claude: `subagent_update`.
    - Codex: `subagent_spawned`.
  - 5 s after the child's first tool call, send `session/cancel`:
    - `=parent`: with the parent's session id.
    - `=child`: with the child's session id.
  - Watch for 20 s. `outcome = 'stopped'` if no child event arrives more than 3 s after the cancel
    and the ticks stop. Check the ticks through the agent's `terminal_output_delta`, or a
    `ticks.log` that `slow.ps1` appends to.
- [ ] **Step 2: Add `--child-model`.**
  - Prompt the parent to launch one native child on `<model-id>` that replies with only its model
    name.
  - Record any model field seen in subagent events or `_meta` as `reported`, with the raw event
    excerpt as `evidence`.
  - Models to try:
    - Claude: `haiku`, `opus`.
    - Codex: one model listed in its own model catalog other than the session's model.
- [ ] **Step 3: Assert that every run sets `outcome`** (Review Focus 2), including the timeout path.
- [ ] **Step 4: Run the four combinations.**
  - Run: `node …\probe-acp.js claude codex --cancel-child=parent`, then `=child`, then
    `--child-model=…` per agent.
  - Expected: each `result.json` has an outcome, and the post-run checks pass.
- [ ] **Step 5: Record the results.**
  - For each agent, record whether a parent cancel stops the child, and whether an explicit child
    cancel does.
  - Record which models its native subagent tool can reach. This becomes the reach list in
    `GET /v1/runs/options`.
- [ ] **Step 6: Commit** with message `spike: probe native child cancel and model reach (G2)`.

### Task 3: G3, Antigravity native child tracking

**Files:**
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/probe-acp.js`

**Interfaces:**
- Produces: CLI `google --prompt --follow=<seconds>` writes `result.follow = { childId,
  notificationsAfterEndTurn: Array<{method, kind, at}>, followUpAnswer: string|null, loadChild:
  'ok'|'unsupported'|'error', outcome: 'tracked'|'partial'|'untracked' }`.

- [ ] **Step 1: Add `--follow`.**
  - After the existing `--prompt` turn ends, keep reading notifications for `<seconds>` (default
    180) and record each one.
  - Then send a follow-up prompt: "Report the PROBE_VALUE your subagent returned, or say PENDING."
  - If `initialize` advertised `loadSession`, try `session/load` with the child id taken from the
    `invoke_subagent` result.
- [ ] **Step 2: Run.**
  - Run: `node …\probe-acp.js google --prompt --follow=180`
  - Expected: `follow.outcome` set, and the post-run checks pass.
- [ ] **Step 3: Classify the outcome.**
  - `tracked`: a completion signal and 17 were observed.
  - `partial`: 17 arrived only through the follow-up prompt.
  - `untracked`: neither.
- [ ] **Step 4: Commit** with message `spike: probe Antigravity child tracking (G3)`.

### Task 4: G5 and G7, callable tools and confirmation-card options

**Files:**
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/probe.js`
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/extension.js`
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/capture-renderer.js`
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/run-probe.js`

**Interfaces:**
- Produces:
  - Env flag `PROBE_CONFIRM=1`. Its prompt `probe:confirm` invokes `vscode_get_confirmation` with
    `{ title: 'Probe fetch', message: 'Fetch https://example.invalid?', confirmationType: 'basic' }`
    twice in a row.
  - Renderer capture: `confirmMenu: string[]`, the labels of every button and dropdown item on the
    first card.
  - `results.json`: `confirm = { first: string, second: string, secondCardDrawn: boolean }`.
  - `inventory.json` gains `callable: Array<{name, implemented: boolean, how: string}>`.

- [ ] **Step 1: Find the "has an implementation" signal (G5) in VS Code's source.**
  - Look in the installed build's `resources/app/out` (search for `languageModelToolsService`), or
    in microsoft/vscode at the release tag for 1.148.0.
  - Find how a tool listed without a registered implementation is represented, and whether the
    extension API exposes it: a field on `LanguageModelToolInformation`, a `when` clause, or a
    distinct `invokeTool` error.
  - Write the finding, with file and line, into the probe's comment header.
- [ ] **Step 2: Add a `callable` check to `probe:inspect` using that signal.**
  - If the extension API has no field for it, call `invokeTool` only for tools whose schema allows
    `{}`.
  - Classify a thrown error matching the "no implementation" message as `implemented: false`.
  - Never call tools with side effects: skip any whose name matches
    `/terminal|edit|create|delete|rename|run|install|fetch|browser/`.
  - Record the skipped tools as `how: 'skipped'`.
- [ ] **Step 3: Add `probe:confirm` (G7)** and the renderer driver.
  - On the first card, open its dropdown and record every label.
  - Then pick the first label that contains `Session`, if any. Otherwise pick `Allow`.
  - Skip any later card.
  - `secondCardDrawn` is true when a second card appeared.
- [ ] **Step 4: Refuse to run without a visible window.** Make `run-probe.js` exit with an error
  when `PROBE_CONFIRM=1` and `PROBE_VISIBLE` is not `1` (Review Focus 4).
- [ ] **Step 5: Run.**
  - Run: `$env:PROBE_VISIBLE='1'; $env:PROBE_CONFIRM='1'; node …\run-probe.js --normal`
  - Expected: exit 0. `results.json` has `confirm`, and `inventory.json` has `callable`.
- [ ] **Step 6: Record the G7 and G5 results.**
  - G7: does the basic confirmation card offer a session option, and is the second request
    answered without a card?
  - G5: the filter rule, or the fixed allow-list of tools found callable.
- [ ] **Step 7: Commit** with message `spike: probe confirmation options and callable tools (G5, G7)`.

### Task 5: G4, Customizations panel toggles (needs the user, about 2 minutes)

**Files:**
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/run-probe.js`
- Modify: `docs/superpowers/spikes/2026-11-29-native-agent-sessions/probe.js`

**Interfaces:**
- Produces: env flag `PROBE_MANUAL=1`. The runner skips autorun and keeps the instance open until
  the window is closed. Every request the spike's handler receives appends
  `{prompt, enabledTools: string[]}` to `results.json`.

- [ ] **Step 1: Add `PROBE_MANUAL=1`.**
  - Install the VSIX and open the window as `--normal` does, without `PROBE_AUTORUN`.
  - Wait for the window to exit.
  - The handler logs `[...request.tools].filter(([, on]) => on).map(([t]) => t.name)` for every
    request.
- [ ] **Step 2: The user's steps.**
  1. In the probe window, open Chat, pick **ACP Hub**, start a session, and send `probe:inspect`.
  2. Open the Customizations panel (Chat view toolbar → Customizations, or the gear on the tools).
     Turn off `manage_todo_list`.
  3. Send `probe:inspect` again, then close the window.
- [ ] **Step 3: Check.**
  - Run: `$env:PROBE_VISIBLE='1'; $env:PROBE_MANUAL='1'; node …\run-probe.js --normal`
  - Expected: two records. G4 passes if `manage_todo_list` is in the first and missing from the
    second.
- [ ] **Step 4: Commit** with message `spike: manual check for Customizations panel toggles (G4)`.

### Task 6: Record the results in the design

**Files:**
- Modify: `docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md` (section "Technical
  gates")
- Modify: `docs/superpowers/specs/2026-11-29-native-agent-sessions-brainstorm.md` (append "Gate
  results (date)")

- [ ] **Step 1: Add a Result column to the gates table.**
  - G1: each agent's edit source.
  - G2: cancel and model-reach findings for each agent.
  - G3: Antigravity's tracking outcome.
  - G4, G5, G7: pass or fail.
  - G6: "moved to plan 3".
- [ ] **Step 2: Apply each failed gate's fallback** to the design text it changes. For example, if
  G3 is `untracked`, the Antigravity preset turns its native subagent tool off.
- [ ] **Step 3: Add the full evidence to the brainstorm record.** Use the probe commands and
  outcomes, without auth data, account ids or temp paths.
- [ ] **Step 4: Copy sanitized `result.json` and `results.json` files** to the session's
  `files/native-execution-evidence/gates/`, then delete the temp folders.
- [ ] **Step 5: Commit** with message `docs: record native-session gate results`.
