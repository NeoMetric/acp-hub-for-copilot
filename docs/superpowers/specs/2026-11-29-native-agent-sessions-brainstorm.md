# Native agent sessions: brainstorm notes (in progress)

Status: **superseded by [2026-11-30-native-agent-sessions-design.md](2026-11-30-native-agent-sessions-design.md)
(approved 2026-11-30).** Kept as the evidence record. Original status: brainstorm resumed on
2026-11-30, not an approved design. No product code has been written. The
next step is to finish the open questions below, lay out approaches, then write the real design doc
(`docs/superpowers/specs/YYYY-MM-DD-native-agent-sessions-design.md`) and get it approved before planning.

The working spike that proved the VS Code side is saved in
[../spikes/2026-11-29-native-agent-sessions/](../spikes/2026-11-29-native-agent-sessions/) (`package.json`,
`extension.js`). It is throwaway code with a fake agent, but every API call in it was seen working.

## How to resume

1. Read this whole file, then the spike's `extension.js`.
2. Re-read the repository rule in `.github/copilot-instructions.md` (the server stays client-neutral).
3. Review the decisions confirmed on 2026-11-30, then continue at **Open questions**.
4. Then lay out approaches (one message), write the design doc, get approval, then plan.

## What the user wants, and why

- Let every agent (Claude Code, Codex, Antigravity, and later Copilot CLI for API-key models) **run its
  own built-in tools** — its tuned read/edit/shell/search — instead of only the client's tools.
- Still **see the work natively in VS Code**: tool cards, terminal output, diffs with Keep/Undo,
  approvals that look exactly like Copilot's.
- **Control over tools** and **independence from Copilot**: the user wants both. They considered a
  separate app (own harness, Copilot SDK, Pi, a Go/Zed-style app, a VS Code fork) and dropped them as too
  complicated once the session-type route below proved out.
- Personal use first; sharing later is fine.

## How we got here (rejected routes, briefly)

- **Model picker only (today's path):** a language-model provider can only return text and tool calls
  for VS Code to run; it cannot report "the agent already ran this, draw it". So agent-run tools cannot
  be shown natively that way.
- **`@hub` chat participant:** works, but the user preferred not to type `@hub`.
- **Own harness / standalone app / Copilot SDK / Pi / Go app / VS Code fork:** each rebuilds the chat UI,
  diffs, history, or fights upstream; not needed once the session type worked.
- **Gating at the file system (VFS, sandbox, worktrees):** discussed; the user wanted something simpler.
  Approvals now go through VS Code's own confirmation tools (below).

## Decisions made by the user

1. **A new "ACP Hub" session type** in VS Code's Chat view, in the dropdown next to Local / Copilot CLI /
   Cloud. **The existing path stays too** (hub models picked inside Copilot's own agent) — "keep both ways in".
2. **Agents run their own tools** in ACP Hub sessions; VS Code renders them natively.
3. **A Tools dropdown** in the session's input chooses the mode:
   - *Agent tools*: the agent's own built-ins, **plus** enabled VS Code tools it lacks (diagnostics,
     rename, tests, browser …). **If an enabled VS Code tool duplicates one of the agent's built-ins, the
     VS Code one is dropped.**
   - *VS Code tools*: today's behaviour — agent built-ins off, all enabled VS Code tools offered.
4. **Approvals must look and behave exactly like Copilot's** ("Run in terminal: … / Allow Once ▾ / Skip /
   Explain", including allow-for-session). Verified possible — see facts.
5. **Version one scope: the existing Claude Code, Codex, and Antigravity agents, both tool modes, and
   subagents (mandatory).** Copilot CLI is a later addition for purely API-key-based providers
   (scope clarified on 2026-11-30).
6. **Subagents can run on another agent's model, and the calling agent itself chooses** which agent and
   model (e.g. Claude picks Codex 6.1 Terra).
7. **Hybrid subagents** (confirmed 2026-11-30): keep native subagent tools available alongside the hub's
   cross-agent tool. Prefer native delegation when the native subagent tool can select the desired
   model; use the hub for models outside that capability. Main-session model availability alone is not
   enough. This is a routing preference, not yet a decision to enforce it through request validation.
8. **Per-session tool mode** (confirmed 2026-11-30): choose Agent tools or VS Code tools for each new
   ACP Hub chat and lock the choice after the first message. The existing Copilot model-picker route
   keeps agent built-ins off. A server-wide master gate has not been confirmed.
9. **Live terminal output is required** (confirmed 2026-11-30): command output must stream into the
   chat's terminal card while it runs; final-output-only cards are not acceptable for version one.
10. **Distribution** (confirmed 2026-11-30): the Marketplace VSIX stays as today and contains **no**
    native code; a separate native VSIX is attached to each GitHub Release, built from the same commit
    and version. Same extension ID (`NeoMetric.acp-hub-for-copilot`), so settings, accounts and the
    argv.json line are shared; the user turns off Marketplace auto-update for it. Layout (proposal):
    native code only under `src/hosts/vscode/native/`, loaded from a second entry file that the
    Marketplace bundle never imports (bundle scan enforces it); `package.native.json` overlay merged at
    packaging time; `esbuild.js --native`; `release.yml` attaches the native VSIX. Both ship the same
    `dist/server.js`; native needs are neutral wire fields. Without the argv.json line the native VSIX
    behaves like the Marketplace build and explains how to enable it. **Verified 2026-11-30**
    (`PROBE_NO_PROPOSED=1`): without permission VS Code still activates the extension, strips its
    `enabledApiProposals` and logs one renderer error; each proposed call (e.g.
    `createChatSessionItemController`, `registerChatSessionContentProvider`) throws a catchable "CANNOT
    use API proposal" error; stable APIs (model provider, `lm.tools`) work and `targetChatSessionType` is
    silently ignored; no "ACP Hub" session type appeared in the UI. So the fallback is a try/catch
    around native registration, plus the notice.
11. **Tool presets** (confirmed 2026-11-30): each agent's built-in tools are configurable in the hub as
    named presets (per tool for Claude and Antigravity, per feature group for Codex; see "Live terminal
    route"). The chat's Tools dropdown picks a preset, locked after the first message; VS Code's own
    tools stay governed by VS Code's per-tool picker. Why not a per-chat checklist: a session dropdown is
    single-choice and at most two exist. Why presets cost something: Codex and Antigravity fix their tool
    set at process start, so each preset in use needs its own agent process. Default preset contents
    (proposal, not yet agreed): agent built-ins on except its shell, which is replaced by VS Code's
    `run_in_terminal` for live output; for Codex that also turns its file reads into terminal commands.

The spike's dropdown still says *Agent tools* / *Agent + VS Code tools*; the decided labels are the two
modes above.

## My proposals (not yet confirmed by the user)

- **Distribution:** the session type needs proposed APIs, so it ships as a separate "native" VSIX (GitHub
  Releases) unlocked by `argv.json`; the Marketplace build stays as today. Without the `argv.json` line the
  session type falls back and explains how to enable it.
- **Wire contract:** a neutral per-request field for the tool mode (`agent` / `client`), plus neutral
  streamed events for tool activity (kind, title, files, diff, output, status), edits, and permission
  requests that the client answers. The server never learns VS Code tool names.
- **Duplicate detection, client-neutral:** the registry/adapters describe each agent's built-ins in
  neutral categories (read, edit, execute, search, fetch); the VS Code host classifies its own tools into
  the same categories and drops overlaps.
- **Subagent tool:** the hub offers every agent an MCP tool like `run_subagent(agent, model, task)` whose
  description lists enabled agents/models. The hub opens a new session on the chosen agent in the same
  folder and returns the final answer as the result. Rendered as a native subagent card
  (`ChatSubagentToolInvocationData`, `subAgentInvocationId`). Inherits the session's tool mode, approvals
  (including allow-for-session) and folder; cancelling the parent cancels children; caps on depth and
  concurrency; read-only subagents may run in parallel, editing ones one at a time.
- **History on reopen:** rebuild the real turns (agent replay via ACP session load, or events kept by the
  hub), not the spike's placeholder.

## Open questions (resume here)

1. **Hybrid subagent visibility:** verify that native subagents expose enough events for native cards,
   approvals, and cancellation, as hub-created children must. Native model selection also needs
   per-agent verification.
2. Enabled/disabled choices reach `request.tools` in a real native session (verified using the chat
   command's tool filters on 2026-11-30). The Customizations panel's manual toggles still need a direct
   check; do not assume every entry in `vscode.lm.tools` appears in `request.tools`.
3. Expand the verified callable-tool set. `manage_todo_list` executes in a packaged, unsigned-in native
   session; `vscode_listCodeUsages` executes in the development host. Listing alone proves nothing:
   `copilot_getErrors` listed in the development host but had no implementation registered.
4. **Live terminal output (user: required).** Answered 2026-11-30: only VS Code's own `run_in_terminal`
   streams live; agent-owned shells can only show final output. Open: whether every agent's shell is
   swapped for VS Code's terminal in Agent tools mode (see "Live terminal route" below).
5. ~~Allow-for-session~~ **verified 2026-11-30** (see "Live terminal route").
6. Per agent file writes and edit reporting (diff shape) remain open. Host-run terminals are settled:
   none of the three agents ever calls ACP `terminal/create` (Claude 0.94.0 and Codex 2.3.0 sources,
   Antigravity 1.5.3 binary), so the hub cannot take over an agent's own shell.
7. Where history lives (agent replay vs hub-kept events), and how edits made by the agent are wrapped in
   `externalEdit` (the client must know when an agent's edit starts and ends — from the ACP tool-call
   status updates).
8. The second free dropdown slot (session types get at most 2 option groups; approvals no longer need
   one): use it for something (e.g. effort or agent mode) or leave it.

## Follow-up evidence (2026-11-30)

Still throwaway investigation, not product implementation or an approved design. No server code was
changed. Commands below run from the repository root and use only a synthetic temporary workspace.

### Reproducible probes

- `node docs\superpowers\spikes\2026-11-29-native-agent-sessions\run-probe.js --normal` packages the
  spike using the existing local vsce, installs it into a fresh isolated profile, captures its own
  renderer over a loopback debugging port, checks native requests, and closes the instance. It does
  not change the user's extensions or argv.json. The runner currently pins the installed stable
  application's build directory (`661626d0e7`).
- Without `--normal`, the runner uses the existing extension-test harness and explicitly loads the
  bundled Copilot extension. That environment exposes a different tool inventory; results must not be
  substituted for the normal packaged build's results.
- `node docs\superpowers\spikes\2026-11-29-native-agent-sessions\probe-acp.js` negotiates with the
  installed Claude 0.94.0, Codex 2.3.0, and Antigravity 1.5.3 agents without a model call. Add agent ids
  and `--prompt` to run a synthetic native-child fixture read. These use the existing account sign-in;
  Codex uses a clean temporary profile with only its auth file copied, then deletes that copy. Every
  permission is denied except an exact read-only `Get-Content -LiteralPath .\fixture.txt` command in
  the probe's own folder, approved once. A protocol `end_turn` is not proof the child finished.
  Antigravity ignores `GEMINI_HOME` for this data: `--app-data-dir` is relative to `~/.gemini`, not an
  absolute path. The probe now uses a unique run-specific relative name and removes only that data
  directory after shutdown; it never reuses the real hub's `antigravity-copilot` data.
- Set `PROBE_APPROVALS=1` for the approval-reuse check: three identical confirmation requests, none of
  which executes anything. The runner pre-sets VS Code's one-time auto-approve acceptance in the scratch
  profile, and the renderer driver picks "Allow Exact Command Line in this Session" on card 1 and Skip on
  any later card, so a later "yes" can only come from the session grant.
- Set `PROBE_TERMINAL=1` for the live-terminal check: `run_in_terminal` runs a fixture `node ticker.js`
  (four lines, 1.5 s apart, each logged with its time); the scratch profile auto-approves exactly that
  command line.
- Set `PROBE_VISIBLE=1` with either. **A hidden window breaks the terminal** (shell integration never
  starts, the command never runs) and hides approval cards; the earlier "user can't see the window" was
  the runner's own `windowsHide`.

### What actually passed

- A normal packaged VSIX on stable 1.148.0, with no Copilot sign-in, receives real native-session
  requests. Selecting `manage_todo_list` and `runTests`, then removing `runTests`, changes the request's
  boolean tool map as expected. `manage_todo_list` really executes and returns its result.
- Two real `externalEdit` callbacks write to a scratch file; the renderer shows one changed file,
  Keep, and Undo. Actual Undo/Keep clicks and replay of real edit history are still untested.
- The native Cancel command cancels the request token. This is not yet proof of recursive cancellation
  of agent-owned native children.
- Synthetic native subagent cards and child tool calls nest in the renderer. Both parent and child
  use `enablePartialUpdate`; the old serialized child-card path did not provide the same grouping.
- **Claude:** a real native child read `PROBE_VALUE=17` using its Read tool. With `subagents: {}` in ACP
  client capabilities, this installed adapter emits `subagent_update` (running/idle) and tool updates
  under a distinct child session id. It did not use Codex's lifecycle event names. The initial attempt
  hit the account's session limit; the attempt after the advertised reset succeeded.
- **Codex:** a real native child read the same synthetic value using its own execution tool. It emits
  `subagent_spawned` / `subagent_state_update`, child-session tool calls, a child-session permission
  request, and `_meta.terminal_output_delta` chunks. The exact fixture-read approval was selected once;
  the child completed and the parent reported 17. A denied-read attempt reported a cancelled child
  while the parent remained waiting until the probe timed out: cancellation must be coordinated.
- **Antigravity:** initialize and session/new succeed with native tools. A real `invoke_subagent` call
  launches a research child and returns its id; the parent ends its turn saying it is waiting. This
  probe did not observe a child transcript, lifecycle events, or the fixture answer. Do not claim
  native-child visibility/completion or model selection is solved for this agent.

### Limits that affect the design

- **Terminal cards from the extension API are final-output only.** Pushing `ChatTerminalToolInvocationData`
  snapshots with `enablePartialUpdate` showed intermediate lines only together with the last one. This
  is by design: VS Code's own Copilot CLI session (`copilotcliSession.ts`, `copilotCLIToolInvocations.ts`
  at the installed build) pushes an empty terminal card at start and the full output at completion.
  `beginToolInvocation`/`updateToolInvocation` only stream a model's partial *arguments* to a
  registered tool; they are not an output channel.
- **Approvals:** the runtime schema is `{ command, explanation, goal, mode }`. See below for reuse.

### Live terminal route (verified 2026-11-30; user requires live output)

- **`vscode.lm.invokeTool('run_in_terminal', …, toolInvocationToken)` from our session handler** runs
  the command in a real VS Code terminal and renders VS Code's own terminal card with live output, in a
  packaged, unsigned-in session. Measured: each fixture line was visible in the card 72–332 ms after it
  was printed, about 1.2 s before the next; the card went "Running … → Ran … 8s" and the tool returned
  the full output to the caller. It uses the exact Copilot approval card ("Run pwsh command? …
  Allow / Skip") and VS Code's own auto-approve rules (the terminal log shows the allow-list match).
- **Allow-for-session works through the same card.** Its menu offers "Allow Exact Command Line in this
  Session / in this Workspace / Always", "Allow All Commands in this Session" and "Configure Auto
  Approve…". With the one-time acceptance set, picking the session option on the first of three
  identical requests made the next two return "yes" in 26 ms and 13 ms with no card drawn.
- **The menu is greyed out until auto-approve has been accepted once** ("Enable Auto Approve…"). The
  acceptance is stored in application storage (`chat.tools.terminal.autoApprove.warningAccepted`), not
  settings, and a card fixes its disabled items when drawn, so accepting does not enable the card on
  screen. This is the same first-run gate a Copilot user meets; nothing in our session causes it. The
  user could not get the in-window acceptance to take effect in the scratch profile; the automated
  check pre-set the storage key instead.
- **Consequence:** because no agent delegates its shell (`terminal/create` is never called), live
  output in Agent tools mode means turning off each agent's own shell and offering VS Code's
  `run_in_terminal` (plus `get_terminal_output`, `send_to_terminal`, `kill_terminal`) through the hub's
  tool bridge. This reverses "drop the VS Code duplicate" for the terminal only, and makes approvals and
  allow-for-session VS Code's own rather than the hub's. Cost per agent: Claude (separate
  Read/Grep/Glob tools, drop `Bash`/`PowerShell`) and Antigravity (custom agent allowlist without its
  command tool) keep native reads; Codex reads files through its shell, so its reads would become
  terminal commands. **Not yet agreed with the user.**
- **Tool inventory:** the normal packaged instance exposed 39 tools without Copilot sign-in. Some
  listed tools were absent from its request map. The development host's larger/different inventory
  included tools without registered implementations. Offer only genuinely enabled, callable tools;
  independence from Copilot cannot rely on its unavailable diagnostics implementation.
- **Tool-mode isolation:** Claude's built-ins are chosen in session parameters; Codex's feature config
  is read at process startup, and Antigravity's custom-agent selection is a launch argument. The
  per-chat choice cannot be implemented as a shared process-wide toggle. Separate account/tool-mode
  process lanes are a candidate, not an approved design; resource caps must still apply in aggregate.
- **Edit boundaries:** a tool-call notification is not an acknowledgement barrier before an edit.
  Real-agent Keep/Undo needs reliable before/after boundaries, including auto-approved native edits,
  rather than racing an `externalEdit` callback against a notification.
- **Native cancellation:** Claude's negotiated native-subagent behavior can spare children on a parent
  interrupt. Track child ids and verify explicit child cancellation; never assume a parent interrupt
  cascades. Agent-specific event normalization belongs in adapters, with neutral wire events.

Decided 2026-11-30: live terminal output is required (final-output cards are not acceptable).
Remaining product decisions: how shell routing works per agent in Agent tools mode (above), and the
native VSIX distribution proposal. Remaining technical gates: native child cancellation/model selection,
full Antigravity child tracking, real-agent edit boundaries, and actual history replay.

## Verified facts (spike on stable VS Code 1.148.0, Windows)

All in an isolated instance (`--user-data-dir`, `--extensions-dir`) with
`--enable-proposed-api <extension-id>`, **not signed in to Copilot**.

- **Proposed APIs work on stable** for an extension named by `--enable-proposed-api <id>` or in
  `argv.json` (`"enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"]`). Without it: "CANNOT use API
  proposal". Source: `extensionsProposedApi.ts`, `mainImpl.ts` in microsoft/vscode.
- **Marketplace policy:** proposed APIs "should not be used in published extensions"; share as VSIX.
  vsce has `--allow-proposed-apis` but it is against the policy. The release workflow uses `vsce publish`.
- **Session type** appears in the Chat view's dropdown (next to Copilot / Local / Claude / Codex).
- **Models in the regular model picker** via `targetChatSessionType: '<session type>'` on the provider's
  model info (Copilot CLI does the same with `"copilotcli"`, including an effort setting through
  `configurationSchema`).
- **Own dropdowns:** up to **2** option groups via `ChatSessionItemController.getChatSessionInputState` +
  `createChatSessionInputState(groups)`; the selection reaches the handler through
  `context.chatSessionContext.inputState.groups[].selected`.
- **Handler receives:** `request.model.id`, the dropdown selections, `request.permissionLevel`,
  `request.toolInvocationToken`.
- **Native cards:** `stream.beginToolInvocation`, `stream.push(new ChatToolInvocationPart(...))` with
  `invocationMessage` / `pastTenseMessage` / `isComplete`; terminal cards via `toolSpecificData =
  { commandLine, language, output, state }`; subagent cards via `ChatSubagentToolInvocationData`.
- **Agent-written edits get Keep/Undo:** `stream.externalEdit(uri, async () => { /* agent writes */ })`
  tracks changes made inside the callback as agent edits (checkpointed, "1 file changed · Keep · Undo").
- **Native approval card:** `vscode.lm.invokeTool('vscode_get_terminal_confirmation',
  { input: { command, explanation, goal, mode: 'sync' }, toolInvocationToken: request.toolInvocationToken })`
  shows the native "Run in terminal" card; result text `"yes"` = approved. For other tools Copilot's CLI
  session uses `vscode_get_confirmation` `{ title, message, confirmationType: 'basic' }` the same way.
  (Found in the built-in Copilot extension: `XRe`, `zUo`, `jUo`, `bbr` in `dist/extension.js`.)
- **Question UI** also works: `stream.questionCarousel([new ChatQuestion(...)])` waits for an answer
  (`{"approve":{"selectedValue":"once"}}`) — superseded by the confirmation tools for approvals.
- **History on reopen** works when `provideChatSessionContent` returns turns built exactly like Copilot
  does: `new ChatRequestTurn2(prompt, undefined, [], TYPE, [], [], undefined, undefined, undefined)` and
  `new ChatResponseTurn2(parts, {}, TYPE)`. Passing `undefined` for `editedFileEvents` or own ids showed an
  empty chat.
- **VS Code exposes ~75 tools** to extensions via `vscode.lm.tools`, including `vscode_renameSymbol`,
  `vscode_listCodeUsages`, `copilot_getErrors`, `runTests`, `run_in_terminal`, `get_terminal_output`,
  file/search tools, browser tools, `manage_todo_list`, plus any VS Code MCP servers.
- **Tools reach a CLI agent only as MCP.** That is how the hub already works (`mcp__hub__*`).

### Gotchas hit in the spike (must be in the real build)

- `chatSessions` contribution needs **`"canDelegate": true`**, otherwise VS Code never registers the
  session's agent and requests silently go to Copilot's agent ("Unknown agent" in the renderer log).
- The chat participant id **must equal the session type** (`createChatParticipant('acp-hub', …)`), and it
  is not declared under `contributes.chatParticipants`.
- The extension must **resolve its models at startup** (`vscode.lm.selectChatModels({ vendor })`),
  otherwise the session type shows "No models available".
- A chat request needs some model selected, even if the participant does not use it.
- `externalEdit` already adds an "Edited" entry; don't also push an edit card (the spike showed duplicates).
- The `kind: 'permissions'` option group did not visibly appear; not needed now that approvals use the
  confirmation tools.
- "No harness descriptor found for session type …" in the renderer log is harmless (customizations panel).

### Rerunning the spike (PowerShell)

Never touch the user's own VS Code window or `~/.vscode/argv.json`; use an isolated instance. The spike
writes its log to the file named by `SPIKE_LOG`.

```powershell
$root = Join-Path $env:TEMP 'hub-session-spike'
New-Item -ItemType Directory -Force "$root\ext", "$root\workspace" | Out-Null
Copy-Item docs\superpowers\spikes\2026-11-29-native-agent-sessions\* "$root\ext"
'MIT' | Set-Content "$root\ext\LICENSE"
Push-Location "$root\ext"; npx vsce package --allow-missing-repository --skip-license -o "$root\spike.vsix"; Pop-Location
& "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd" --user-data-dir "$root\user-data" --extensions-dir "$root\extensions" --install-extension "$root\spike.vsix" --force
$env:SPIKE_LOG = "$root\spike.log"
Start-Process "$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe" -ArgumentList @('--user-data-dir', "$root\user-data", '--extensions-dir', "$root\extensions", '--new-window', '--disable-workspace-trust', '--enable-proposed-api', 'neometric-spike.acp-hub-session-spike', "$root\workspace")
```

Run `vsce` from the repo's `node_modules\.bin` (it skips files under dot-folders, so build outside
`~/.copilot`). In the new window pick **ACP Hub** in the Chat view's session dropdown, start a new session
with **+**, and send a message. VS Code's own logs are under `$root\user-data\logs\*\window1\`
(`renderer.log`, `exthost\exthost.log`). Close the instance with `Stop-Process -Id <pid>` after checking
its command line contains `hub-session-spike`.

## Constraints

- **Client-neutral server** (`.github/copilot-instructions.md`): no VS Code names, tool names or client
  parsing in `src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http`, or the
  `src/core` they import. Anything the server must carry becomes a neutral field in
  `src/hosts/http/wire.ts`. VS Code-specific code lives under `src/hosts/vscode`.
- Agent knowledge (how an agent's tools are turned on/off, what they cover) belongs in `src/adapters` and
  `registry/agents.json`.
- Proposed APIs can change in any VS Code release; the native build must detect a refused proposal and
  fall back.

## Where the code is today (pointers)

- Agents' own tools are **off** today: `src/adapters/claude.ts` (`tools: []`,
  `allowedTools: ['mcp__hub__*']`), `src/adapters/codex.ts` (`shell_tool: false` and related features),
  `src/adapters/google.ts` (empty-tools custom agent; `useAgentBuiltInTools` setting).
- The hub **auto-approves** agent permission requests: `src/engine/acp/agentClient.ts`
  (`session/request_permission` handler; "Auto-approving a permission request").
- Client capabilities sent to agents: `agentClient.ts` (`fs: { readTextFile: false, writeTextFile: false }`).
- Client tools reach agents over the loopback MCP bridge (`src/engine/mcp/bridge.ts`); held/handed-over
  tool calls: `src/engine/chat/heldCalls.ts`; turns: `src/engine/chat/turns.ts`.
- Wire contract: `src/hosts/http/wire.ts` (`AcpRequestExtras`, `API_VERSION = 4`).
- VS Code host: `src/hosts/vscode/*` (`serverProvider.ts`, `requestMapping.ts`, `serverClient.ts`);
  registration in `src/extension.ts` (`vscode.lm.registerLanguageModelChatProvider`).

## Loose ends

- **VS Code Insiders 1.149.0 was installed** by mistake (the install started before the user cancelled
  it). Not needed — stable works. The user has not said whether to keep it
  (`winget uninstall --id Microsoft.VisualStudioCode.Insiders -e`).
- `C:\Users\cnmid\.vscode\argv.json` has `"log-level": ["neometric.claude-acp-for-copilot=info"]`, which
  looks like the extension's old id (now `NeoMetric.acp-hub-for-copilot`).
- The spike's temp folder (`%TEMP%\hub-session-spike`) can be deleted; its source is saved in the repo.

## Gate results (2026-11-30 / 2026-12-01)

Plan 1 ([../plans/2026-11-30-agent-runs-1-technical-checks.md](../plans/2026-11-30-agent-runs-1-technical-checks.md)),
spike commits `8b9a7d2`, `93cc32f`, `05e520a` and `2363ede`, plus the G4 manual mode. The consequences are
in the design's "Technical gates" table. The sanitized `result.json` files are kept in the working
session's evidence folder, not in the repository.

- **G1, edits:** `probe-acp.js claude codex google --edit [--client-fs]`.
  - No agent called `fs/write_text_file`, even when it was offered.
  - Claude: the diff is in the `pending` tool call and is followed by a permission request. The file
    changed at `completed`, with no `in_progress`.
  - Codex: the diff comes with `in_progress`, before the write. The default mode reviews the edit
    itself, with no ACP permission request. `workspace-write` mode requests permission. `apply_patch`
    stalled in 4 of 5 runs, and the one edit that landed took about 130 s.
  - Antigravity: `in_progress` has no diff. `completed` carries old and new text, at the same moment
    as the write.
- **G2, native children:** `--cancel-child=parent|child` and `--child-model=<id>`.
  - Claude: both cancels stopped the child, which went idle and stopped ticking. The child advertises
    `capabilities.cancel`. `haiku` resolved to claude-haiku-5-5 and `opus` to claude-opus-5-5, both
    from `toolResponse.resolvedModel`.
  - Codex: after a parent cancel the child's state said cancelled, but its `slow.ps1` kept ticking
    (23 ticks in 20 s). A child cancel was ignored and the script ran all 60 ticks. The child
    advertises `capabilities: {}`. `gpt-6-luna` showed up in the child's `config_option_update`.
- **G3, Antigravity:** `google --prompt --follow=180`.
  - No notifications arrived during the 180 s idle wait.
  - A follow-up prompt answered 17.
  - `session/load` of the child id replayed the child's tool calls and its answer of 17.
  - Outcome: partial.
- **G5:** `getTools` in VS Code 1.148.0 never checks for an implementation, and the API has no field
  for it. The only sign is the `invokeTool` error `Tool <id> does not have an implementation
  registered.` 7 tools were invoked safely and all have implementations. 32 were skipped as unsafe
  or needing input, so their status is unknown.
- **G7:** the basic confirmation card's buttons are "Allow in this Session", a menu (Allow Once,
  Allow in this Workspace, Always Allow) and Skip. The first answer was "yes" in 293 ms. The second
  identical request was "yes" in 15 ms, with no card drawn.
- **G4, manual** (`PROBE_VISIBLE=1 PROBE_MANUAL=1 run-probe.js --normal`):
  - The Customizations "Tools" panel lists groups (VS Code 4/4, Tasks and Problems 3/3, Integrated
    Browser 10/10) and the Copilot runtime built-ins, which are marked "Always Available" and greyed
    out. `manage_todo_list` isn't listed.
  - Switching the "VS Code" group off left the run's `request.tools` unchanged: 25 listed, 25 on,
    before and after.
  - The first manual window quit by itself 2 s after opening, and a retry worked. The cause is
    unknown.

## Plan 3 end-to-end check (2026-12-01)

Native VSIX from `feat/agent-runs-view`, installed in an isolated VS Code 1.148.0 profile with
`--enable-proposed-api NeoMetric.acp-hub-for-copilot`. Its own store root (`ACP_HUB_HOME`) and port
(8792) were used, with a link to the existing Claude sign-in. The user drove the window.

- **Passed:**
  - The ACP Hub session type, Claude models in its picker, and the Tools dropdown (both presets, then
    locked after the first reply).
  - Read README → a native Read tool card and the right answer.
  - A fetch → VS Code's confirmation card.
  - A window reload → history rebuilt with tool cards (G6).
  - The run closed with `DELETE` → the next message in the same chat continued in a new run with the
    same preset, and its first prompt began with the client's transcript.
- **Found and fixed during the check:**
  - `6205686`: the base activation rewrites the installed manifest's vendors at start and dropped
    `acp-hub-runs`. The next start then logged "UNKNOWN vendor acp-hub-runs" and the session type
    said "No models available". The native entry now names the vendor to keep.
  - `e335dfa`: VS Code hands a new chat the previous chat's input state, so a preset group locked by
    an earlier chat greyed out the dropdown of every later chat. New chats now get a fresh, unlocked
    group that keeps only the previous choice.
- **Test-setup mistake, not a product bug:** a hand-written `config.json` gave account records as
  objects instead of lists. A migration failed, and the test server listed no models.

## Plan 4 end-to-end check (2026-12-01)

The test used the same isolated setup as Plan 3, with the native VSIX from
`feat/agent-runs-terminal-edits` and Claude (Haiku). The user drove the window.

- **Passed:**
  - `ping` in the terminal shows only VS Code's own live terminal card, with no second card for
    the agent's call.
  - An edit, a new file, and two edits in one request each give an "Edited" entry with Keep/Undo
    and no extra card. Undo restores the file, and removes the new file.
  - After a window reload, history shows:
    - the terminal call with its command and output;
    - each edit as a pill with its real `+/-` counts, which opens VS Code's diff.
    In the logs, the run log's `requestId` matched the request id of VS Code's edit checkpoint.
  - Edits no longer show a confirmation card.
  - With no live client tool offered (`POST /v1/runs`, `clientTools: []`), Claude ran `echo hi`
    with its own Bash (`kind: execute`).
- **Found and fixed during the check:**
  - `855f9a3`: Claude's `session/request_permission` tool call has no `kind` or `locations`. Every
    edit was therefore a permission of kind `other` and showed a card. The server now reads those
    fields from the same tool call's earlier events.
  - `c8918e1`: history drew bare titles. Terminal calls now carry
    `toolSpecificData = { commandLine, language, output }`. Edits are drawn as Copilot's CLI session
    draws them (`sessionEventRenderer.ts`): a hidden tool part, then a fenced
    `ChatResponseCodeblockUriPart(uri, true, editId)` and `ChatResponseTextEditPart`s.
  - `58e85a2` and `9fdd583`: restored edits showed `+0 -0`. VS Code keys edit checkpoints by
    (request id, undo stop id), and history turns had no id. Each prompt now carries VS Code's
    `request.id`, the run log keeps it, and history passes it to `ChatRequestTurn2`. The route's body
    parser had first dropped the field, which the route test now pins.
  - `bfa9688`: a part with `enablePartialUpdate` takes the `externalToolInvocationUpdate` path in
    `extHostTypeConverters.ts`, which drops `presentation`. History parts leave it unset, so
    `presentation: 'hidden'` works.
  - `c89779b`: session items had no `timing`, so the Sessions list said "57 yrs ago".
  - `4305602`: Claude wraps its own Bash output in a markdown fence, which the terminal card now
    strips.
- **Not checkable in the UI:** the ACP Hub chat offers no per-chat tool picker, and the
  Customizations panel's switches don't reach `request.tools` (G4). So a user can't drop
  `run_in_terminal` there. The fallback was checked over HTTP instead (above).
- **Chats from before the fix:** they have no stored request id or edit id, so their edits show as
  "Edited <file>" or as `+0 -0`.
