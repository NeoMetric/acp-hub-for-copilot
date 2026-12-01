# Agent Runs, plan 4 of 6: live terminal and edits

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In an ACP Hub chat:
- a command the agent runs through the client's terminal shows only VS Code's own live terminal card;
- every file the agent edits gets VS Code's "Edited" entry with Keep/Undo and no duplicate card;
- an agent whose client offers no live terminal keeps its own shell.

**Architecture:**
- **Server:**
  - labels each tool call that is a call to one of the client's tools (`clientTool` on the update event);
  - keeps the agent's own shell when the client offers no `liveExecute` tool;
  - turns ACP `diff` blocks into neutral `edit` events. Each one carries the file's before and after
    content, read from disk when the tool call completes.
- **Client:**
  - hides the cards VS Code draws itself;
  - holds edit cards back until they complete;
  - applies each `edit` through `stream.externalEdit`, one at a time: it writes `before` if the disk
    differs, then `after` inside the callback.

**Tech Stack:** TypeScript (strict), proposed `chatParticipantAdditions` (`externalEdit`) on VS Code
1.148.0, Node `fs`, and vitest with `test/unit/vscode-mock.ts`.

**Spec:** [docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md](../specs/2026-11-30-native-agent-sessions-design.md),
sections "Live terminal", "Edits and Keep/Undo", the `edit` stream event, and `liveExecute` under
"Client tools at `session/new`". The G1 evidence is in the brainstorm,
`docs/superpowers/specs/2026-11-29-native-agent-sessions-brainstorm.md`.

**Base:** branch `feat/agent-runs-terminal-edits`, cut from `feat/agent-runs-view` (Plan 3, not merged).

**What the G1 evidence settles about `oldText`:**
- Claude's `oldText` is the `old_string` snippet, with no trailing newline.
- Codex sends the whole file (`"PROBE_VALUE=17\n"`), in an `in_progress` `tool_call`, before the
  write.
- Antigravity sends the whole file (`"PROBE_VALUE=17\n\n"`), only in `completed`, after the write.
  Its paths look like `/C:/Users/…`.

So `before` comes from a snapshot taken when the tool call first names the path. A diff is reversed
only when that snapshot was taken after the write (Antigravity).

**Deferred:** subagent cards (plan 5); Codex and Antigravity tool groups, process lanes and the Codex
`apply_patch` stall (plan 6). The edit and client-tool logic here is agent-neutral, so those lanes
reuse it.

## Global Constraints

- **The server stays client-neutral** (`.github/copilot-instructions.md`).
  - No client tool name (`run_in_terminal`, …), no client tag and no client wording in
    `src/core`, `src/engine`, `src/adapters` or `src/hosts/http`.
  - `test/unit/serverBundle.test.ts` must still pass.
- **Agent knowledge lives in adapters and `registry/agents.json`.**
  - How an agent names its own tool call is `AgentAdapter.toolNameOf`.
  - How it names a hub MCP tool is the registry's `mcpToolName` template (`{server}`, `{tool}`), with
    `TOOL_SERVER_NAME` (`hub`).
  - `test/unit/noAgentBranching.test.ts` must still pass.
- **Wire changes:**
  - `API_VERSION` becomes `7`.
  - `RunEventWire` gains `{ type: 'edit'; edit: RunEditWire }`.
  - The `update` event gains `clientTool?: string`.
  - Both are declared in `src/hosts/http/wire.ts` only.
- **Edit content:**
  - `before` and `after` are a file's UTF-8 text, or `null` when the file does not exist.
  - A file larger than `MAX_EDIT_BYTES = 2 * 1024 * 1024`, or one containing `\u0000`, gets no
    `edit` event.
- **Order:** the server pushes a tool call's `edit` events **before** the `update` that completes it.
- **Client:**
  - Edits are applied one at a time, in arrival order.
  - A reply to a permission request is sent only after every edit queued before it has been applied.
  - A failed apply leaves the file at `after`.
  - History replay never applies edits.
- Commands:
  - targeted: `npx vitest run <file>`;
  - full gate: `npm run typecheck`, `npm run lint`, `npm test`;
  - native build: `npm run package:native`.
- Commit trailer: `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Known flaky test: `test/unit/sidebarRelay.test.ts` fails about 50 % of full runs. If it is the only
  failure, rerun once.

## Review Focus

1. **The agent edits the same file twice in a row.** The client's temporary write of `before` must
   not land while the agent prepares its next edit. The view sends the next permission answer only
   once queued edits are applied. Pinned in Task 5.
2. **The user turns `run_in_terminal` off in the tool picker.** The agent keeps its own shell rather
   than having none. Pinned in Task 1.
3. **An edit is denied, fails, or leaves the file unchanged.** There is no `edit` event, and the
   card shows the failure or the result. Pinned in Tasks 3 and 4.
4. **The user stops the turn while edits are queued.** The queue still finishes, and every file ends
   at the agent's `after`. Pinned in Task 5.
5. **A large, binary or unreadable file, or a Windows path in `/C:/…` form.** A large, binary or
   unreadable file gets no `edit` event and keeps its normal card. A path in `/C:/…` form resolves
   to `C:\…`. Pinned in Task 3.

---

### Task 1: Keep the agent's shell when the client has no live terminal

**Files:**
- Modify: `src/core/presets.ts`, `src/engine/agentRuns/RunService.ts` (`create`)
- Test: `test/unit/presets.test.ts`, `test/unit/engine/runService.test.ts`

**Interfaces:**
- Produces: `enabledGroupsOf(presetId, adapter, clientTools: ReadonlyArray<{ readonly category: ToolCategory; readonly liveExecute?: boolean }> = [])`
  and `enabledGroupsFor(presetId, adapter, clientTools = [])`.
  - With `agent-tools`, the `execute` groups are left out **only when** some client tool has
    `liveExecute: true`.
  - Everything else is unchanged.

- [ ] **Step 1: Write the failing tests** in `presets.test.ts`:
  - `agent-tools keeps the execute groups when no client tool is liveExecute`: a fake adapter with
    groups `read`/`read` and `shell`/`execute`, and client tools `[{ category: 'execute' }]`.
    Expect ids `['read', 'shell']`.
  - `agent-tools leaves out the execute groups when a client tool is liveExecute`: the same adapter
    with `[{ category: 'execute', liveExecute: true }]`. Expect `['read']`.

  In `runService.test.ts`, add `create passes the agent's shell group when the client offers no
  live tool`. Expect `builtInTools` on `createSession` to include the fake adapter's execute group id.
- [ ] **Step 2: Run** `npx vitest run test/unit/presets.test.ts test/unit/engine/runService.test.ts`.
  Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Add the parameter, and update the doc comment of `enabledGroupsOf`.
  - `RunService.create` passes `input.clientTools`.
  - Find the other callers with `Select-String -Path src\**\*.ts -Pattern enabledGroups`. Pass
    the client tools where the caller has them, and leave the default where it doesn't.
- [ ] **Step 4: Run** the same command. Expected: PASS, and the existing preset tests still pass.
- [ ] **Step 5: Commit**: `feat(runs): keep the agent's shell when the client offers no live terminal`.

### Task 2: Label tool calls that call a client tool

**Files:**
- Create: `src/engine/agentRuns/clientToolCalls.ts`
- Modify:
  - `src/core/registry.ts`: move `registryAgentOf` here from `src/hosts/vscode/promptSections.ts`,
    and have `promptSections.ts` import it from core.
  - `src/core/adapter.ts`: `toolNameOf`.
  - `src/adapters/claude.ts`.
  - `src/engine/agentRuns/RunService.ts`.
  - `src/hosts/http/wire.ts`.
- Test:
  - `test/unit/engine/clientToolCalls.test.ts` (new);
  - `test/unit/adapters/claude.test.ts`;
  - `test/unit/engine/runService.test.ts`.

**Interfaces:**
- Produces:
  - `AgentAdapter.toolNameOf?(update: Readonly<Record<string, unknown>>): string | undefined`: the
    name of the agent's own tool that a `tool_call` is for, when the agent carries it apart from the
    title. Claude returns `_meta.claudeCode.toolName` when it is a string.
  - `clientToolOf(toolName: string | undefined, template: string | undefined, clientTools: readonly string[]): string | undefined`
    in `clientToolCalls.ts`: the client tool whose name, put through the template with
    `{server}` = `TOOL_SERVER_NAME`, equals `toolName`. Without a template, the plain name is used.
  - `agentToolNameOf(adapter: Pick<AgentAdapter, 'toolNameOf'>, update): string | undefined`: the
    adapter's answer, else `update.name` when it is a string, else `update.title`.
  - Wire: `| { type: 'update'; update: Record<string, unknown>; clientTool?: string }`. Doc comment:
    "Set when the tool call is the agent calling one of the client's tools, by the name the client
    listed it under."

- [ ] **Step 1: Write the failing tests.**
  - `clientToolCalls.test.ts`:
    - `clientToolOf('mcp__hub__run_in_terminal', 'mcp__{server}__{tool}', ['run_in_terminal'])`
      is `'run_in_terminal'`.
    - `clientToolOf('mcp_hub_read_file', 'mcp_{server}_{tool}', ['read_file'])` is `'read_file'`.
    - `clientToolOf('Bash', 'mcp__{server}__{tool}', ['run_in_terminal'])` is `undefined`.
    - `clientToolOf(undefined, …)` is `undefined`.
  - `claude.test.ts`: `toolNameOf` returns `'mcp__hub__run_in_terminal'` from
    `{ _meta: { claudeCode: { toolName: 'mcp__hub__run_in_terminal' } } }`, and `undefined` without
    `_meta`.
  - `runService.test.ts`: `update events of a client tool call carry clientTool`.
    - Set up a run on target key `claude` with client tool `run_in_terminal`. The fake agent emits a
      `tool_call` (id `t1`, `toolName` given through the fake adapter's `toolNameOf`), then a
      `tool_call_update` for `t1` without the name, then a built-in `tool_call` `t2`.
    - Expect `clientTool: 'run_in_terminal'` on both `t1` events, and none on `t2`.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `RunService` resolves the template once per run with `registryAgentOf(target.key)?.mcpToolName`.
  - It keeps a `Map<toolCallId, clientTool>` per turn. The first `tool_call`/`tool_call_update` of
    an id decides; later updates reuse the answer.
  - It pushes `{ type: 'update', update, clientTool }`, leaving `clientTool` out when there is none.
- [ ] **Step 4: Run** the three files, plus `test/unit/boundaries.test.ts`,
  `test/unit/noAgentBranching.test.ts` and `test/unit/serverBundle.test.ts` (after `npm run compile`
  if that test reads `dist/server.js`). Expected: PASS.
- [ ] **Step 5: Commit**: `feat(runs): label the agent's calls to client tools`.

### Task 3: Edit events from diff blocks

**Files:**
- Create: `src/engine/agentRuns/editTracker.ts`
- Modify:
  - `src/engine/agentRuns/RunService.ts`: keep the run's `cwd` on `Run`, give each turn a tracker,
    and push edits before the update.
  - `src/hosts/http/wire.ts`: `RunEditWire`, the `edit` event, and `API_VERSION = 7`.
- Test:
  - `test/unit/engine/editTracker.test.ts` (new);
  - `test/unit/engine/runService.test.ts`;
  - the tests that assert API version 6 (`test/unit/server.test.ts`, `test/unit/serverLink.test.ts`).

**Interfaces:**
- Produces:
  - `interface RunEditWire { toolCallId: string; path: string; before: string | null; after: string | null }`
    (absolute path).
  - `beforeOf(snapshot: string | null | undefined, diff: { oldText?: string | null; newText: string } | undefined, after: string | null): string | null | undefined`.
    `undefined` means it cannot be told.
  - `class EditTracker { constructor(cwd: string, read: (path: string) => string | null | undefined); observe(update: Readonly<Record<string, unknown>>): RunEditWire[] }`.
    - `read` returns `null` for a missing file.
    - It returns `undefined` for an unreadable, binary or too-large file.
  - `readEditable(path: string): string | null | undefined`: the Node implementation, using
    `MAX_EDIT_BYTES`.

- [ ] **Step 1: Write the failing tests** in `editTracker.test.ts`, with an in-memory `read`:
  - `beforeOf` rules, in this order:
    1. A snapshot that differs from `after` is `before`.
    2. With no diff, the result is `undefined`.
    3. `oldText` null or absent, with `after === newText`, gives `null` (a created file).
    4. `after === newText` gives `oldText` (whole file, written before the snapshot).
    5. `newText` found exactly once in `after` gives `after` with that one occurrence replaced by
       `oldText`.
    6. Anything else is `undefined`.
  - `a snippet edit announced before the write uses the snapshot`.
    - Claude shape: a `pending` `tool_call`, with diff `{ path, oldText: 'b', newText: 'B' }`, on a
      file `'a\nb\nc\n'`.
    - Then the file becomes `'a\nB\nc\n'` and a `completed` update arrives.
    - Expect one edit `{ before: 'a\nb\nc\n', after: 'a\nB\nc\n' }`. Nothing is emitted before
      `completed`.
  - `a whole-file diff that arrives only on completion is reversed`. Antigravity shape: one
    `tool_call` with `status: 'completed'`, `path: '/C:/w/f.txt'`, `oldText: 'x\n'`,
    `newText: 'y\n'`, and the disk at `'y\n'`. Expect `path: 'C:\\w\\f.txt'` on Windows (use
    `path.win32` in the test, or skip it off Windows) and `before: 'x\n'`.
  - `a new file has before null`.
  - `a failed tool call emits nothing`.
  - `an unchanged file emits nothing`.
  - `an unreadable file emits nothing`: `read` returns `undefined`.
  - `a relative path resolves against cwd`.
  - `a kind edit tool call with locations only is snapshotted`: completes with a changed file and
    gives `before` from the snapshot.

  In `runService.test.ts`, add `edit events precede the completing update and are stored`, using a
  temp dir file.
- [ ] **Step 2: Run** `npx vitest run test/unit/engine/editTracker.test.ts test/unit/engine/runService.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The tracker keys state by `(toolCallId, path)`.
  - Paths come from `content[]` items of `type: 'diff'`, and, when `kind` is
    `edit`/`delete`/`move`, from `locations[].path`.
  - The latest diff for a path wins.
  - The snapshot is read on first sight.
  - On `completed`, emit and forget the id; on `failed`, just forget it.
  - Normalize paths: `/X:/…` becomes `X:/…`, then `path.resolve(cwd, p)`.
  - `RunService` builds one tracker per turn with `readEditable`, and pushes `{ type: 'edit', edit }`
    for each result before pushing the update.
- [ ] **Step 4: Run** both files, then the full gate. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(runs): report file edits with before and after content`.

### Task 4: Live cards in the view

**Files:**
- Modify:
  - `src/hosts/vscode/agentRuns/render.ts`;
  - `src/hosts/vscode/agentRuns/turn.ts` (`drive`);
  - `src/hosts/vscode/agentRuns/handler.ts`: `new RunRenderer(surface, { live: true })`;
  - `src/hosts/vscode/agentRuns/history.ts`: pass `entry.clientTool`.
- Test: `test/unit/agentRuns/render.test.ts`, `test/unit/agentRuns/history.test.ts`,
  `test/unit/agentRuns/transcript.test.ts`

**Interfaces:**
- Consumes: the wire `update.clientTool` and `RunEditWire` (Tasks 2 and 3).
- Produces:
  - `new RunRenderer(surface, options?: { live: boolean })`. The default is `{ live: false }`.
  - `update(update, clientTool?: string)`.
  - `edited(toolCallId: string): void`.

- [ ] **Step 1: Write the failing tests.**
  - `render.test.ts`:
    - `live: a client tool call draws no card`.
    - `live: an edit card waits and is dropped when the call edited`: a `tool_call` of kind `edit`,
      then `edited(id)`, then `completed`. No `toolCard` call.
    - `live: an edit card with no edit is drawn once when it ends`: `tool_call` kind `edit`, then
      `failed`. Exactly one `toolCard` call, with `first: true` and status `failed`.
    - `history: client tool and edit cards are drawn as before`.
  - `history.test.ts`: a log holding an `edit` entry renders the same turns as one without it.
  - `transcript.test.ts`: an `edit` entry adds nothing.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** the options in `RunRenderer`.
  - In `drive`, `update` calls `renderer.update(event.update, event.clientTool)`.
  - `edit` calls `renderer.edited(event.edit.toolCallId)`, then hands the edit to Task 5's applier.
    Until Task 5, it only marks the card.
- [ ] **Step 4: Run** the three files and `test/unit/agentRuns/turn.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(vscode): hide the cards VS Code draws itself in ACP Hub chats`.

### Task 5: Apply edits with Keep/Undo

**Files:**
- Create: `src/hosts/vscode/agentRuns/edits.ts`
- Modify:
  - `src/hosts/vscode/agentRuns/turn.ts`: add `edits` to `TurnPorts`, and add the barrier.
  - `src/hosts/vscode/agentRuns/handler.ts`: bind the ports.
- Test: `test/unit/agentRuns/edits.test.ts` (new), `test/unit/agentRuns/turn.test.ts`

**Interfaces:**
- Consumes: `RunEditWire` (Task 3).
- Produces:
  - `interface EditPorts { read(path: string): Promise<string | null>; write(path: string, text: string | null): Promise<void>; externalEdit(path: string, change: () => Promise<void>): Promise<void> }`.
    `write(path, null)` deletes the file.
  - `class EditApplier { constructor(ports: EditPorts, log: (message: string) => void); apply(edit: RunEditWire): void; idle(): Promise<void> }`.
    - `apply` queues the edit; edits run one at a time.
    - `idle` settles when the queue is empty, and never rejects.
  - `TurnPorts.edits: EditApplier`.

- [ ] **Step 1: Write the failing tests.**
  - `edits.test.ts`, with fake ports that record calls:
    - `writes before, then after inside externalEdit`: disk `'after'`, edit `before: 'b'`,
      `after: 'after'`. The calls are `write('b')`, then `externalEdit`, whose change does
      `write('after')`.
    - `skips the before write when the disk already holds before`.
    - `a created file is deleted, then written inside the callback`: `before: null`.
    - `edits run in arrival order`: two edits, where the first's `externalEdit` resolves later.
    - `a failing externalEdit leaves the file at after`: `externalEdit` rejects, and the last write
      is `after`. The failure is logged.
    - `idle waits for queued edits`.
  - `turn.test.ts`:
    - `a permission reply waits for edits queued before it`: an `edit` event, then a `permission`
      request. `client.reply` is called only after the edit's `externalEdit` resolved.
    - `a cancelled turn still finishes its queued edits`.
- [ ] **Step 2: Run** `npx vitest run test/unit/agentRuns/edits.test.ts test/unit/agentRuns/turn.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `drive`:
    - each `request` reply starts after `ports.edits.idle()`;
    - `edit` calls `ports.edits.apply`;
    - the turn awaits `ports.edits.idle()` before it returns.
  - The handler binds the ports:
    - `read` uses `vscode.workspace.fs.readFile`, decoded as UTF-8; `FileNotFound` gives `null`.
    - `write` uses `writeFile`, or `delete` with `useTrash: false` for `null`.
    - `externalEdit` is `stream.externalEdit(vscode.Uri.file(path), change)`. When the call throws
      because the proposal is missing, it runs `change()` directly.
- [ ] **Step 4: Run** both files, then the full gate. Expected: PASS.
- [ ] **Step 5: Commit**: `feat(vscode): give agent edits in ACP Hub chats Keep and Undo`.

### Task 7: Permission kind from the tool call seen earlier (found in the live check)

**Problem:** Claude's `session/request_permission` sends a `toolCall` that carries `toolCallId` and
`title`, but no `kind` and no `locations`. The run log for the edit of `notes.txt` shows
`permissionKind: "other"`. As a result every edit shows a confirmation card instead of being
allowed under VS Code's edit rules.

**Files:**
- Modify: `src/engine/agentRuns/RunService.ts`, `src/engine/agentRuns/permissionKind.ts`
- Test: `test/unit/engine/runService.test.ts`, `test/unit/engine/permissionKind.test.ts` (create it if
  it is missing)

**Interfaces:**
- `permissionDetailOf` also reads the `path` of each `content[]` item of `type: 'diff'` when there
  are no `locations`.
- `RunService` keeps, per turn, a merged view of each tool call. This is the latest non-empty
  `kind`, `locations`, `rawInput` and `content` seen in its `tool_call`/`tool_call_update` events.
  `askPermission` reads a field from that view only when `ask.toolCall` lacks it.

- [ ] **Step 1: Write the failing tests.**
  - `runService.test.ts`: `a permission for a tool call seen as an edit is an edit permission`.
    - The fake agent sends a `tool_call` `{ toolCallId: 'e1', kind: 'edit' }`.
    - Then it sends a `tool_call_update` with a diff for `/w/notes.txt`.
    - Then it sends a permission request whose `toolCall` is `{ toolCallId: 'e1', title: 'Edit notes.txt' }`.
    - Expect `permissionKind: 'edit'` and `detail: '/w/notes.txt'`.
  - `permissionKind.test.ts`: `permissionDetailOf` gives the diff path when no `locations` are given.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement**, then run both files. Expected: PASS.
- [ ] **Step 4: Commit**: `fix(runs): read a permission's kind from the tool call it is for`.

### Task 8: History and cards as Copilot draws them (found in the live check)

**Problem:** After a reload, the history shows bare titles. `mcp__hub__run_in_terminal` appears with
no command or output, and "Edit notes.txt" appears with no `+1 -1`. VS Code's Copilot CLI session
(`C:\Users\cnmid\repos\vscode\extensions\copilot\src\extension\chatSessions`) draws them this way:
- **Terminal:** `ChatToolInvocationPart.toolSpecificData = { commandLine: { original }, language, output: { text } }`.
  See `copilotCLIToolInvocations.ts` `formatShellInvocationCompleted`. Its output uses `\r\n` line
  ends.
- **Edit:** it saves the string `stream.externalEdit(...)` resolves to (the edit id) per tool call.
  In history it pushes the tool part with `presentation: 'hidden'`, then for each file:
  - `ChatResponseMarkdownPart('\n````\n')`;
  - `ChatResponseCodeblockUriPart(uri, true, editId)`;
  - `ChatResponseTextEditPart(uri, [])`;
  - `ChatResponseTextEditPart(uri, true)`;
  - `ChatResponseMarkdownPart('\n````\n')`.

  See `sessionEventRenderer.ts` lines 215–230.

Everything here is client code under `src/hosts/vscode/agentRuns/`.

**Files:**
- Modify:
  - `render.ts`: `ToolCard` gains `input?: Record<string, unknown>`, the latest `rawInput`, and
    `clientTool?: string`.
  - `edits.ts`: `EditPorts.externalEdit` resolves to the edit id, `string | undefined`.
    `EditApplier` takes an `onApplied(toolCallId, path, editId)` callback.
  - `itemStore.ts`: `RunItem.edits?: Record<string, Array<{ path: string; editId: string }>>`, keyed
    by tool call id. Add `addEdit(resource, toolCallId, path, editId)`.
  - `history.ts`: `historyOf(logs, edits?)`.
  - `parts.ts`: terminal data.
  - `register.ts`: the edit parts.
  - `handler.ts`: store edit ids, and return the id from `externalEdit`.
- Test:
  - `test/unit/agentRuns/history.test.ts`, `edits.test.ts`, `itemStore.test.ts`, `render.test.ts`;
  - `test/unit/agentRuns/parts.test.ts`, created with `test/unit/vscode-mock.ts`. Add any missing
    constructors to the mock.

**Interfaces:**
- `terminalOf(card: ToolCard): { command: string; output?: string } | undefined`, in `parts.ts`.
  - A card is a terminal when its `clientTool` is `run_in_terminal`, or when its `kind` is
    `execute`. Its `input.command` must also be a non-empty string.
  - `output` is the card's output with `\n` turned into `\r\n`.
- `toolPartOf(card)` sets `toolSpecificData = { commandLine: { original: command }, language, output }`
  when `terminalOf` gives one. `language` is `'powershell'` on Windows and `'bash'` elsewhere. This
  applies live and in history; a live client terminal card stays hidden as before.
- A history card with `clientTool` that is not a terminal gets the title ``Ran `<clientTool>` `` and
  `toolSpecificData = { input: JSON.stringify(input, null, 2), output }`.
- `HistoryTurn.parts` gains `{ kind: 'edit'; card: ToolCard; files: Array<{ path: string; editId?: string }> }`.
  It is used for a tool call that has `edit` entries in the log. `editId` comes from
  `RunItem.edits`.
- `register.ts` draws an `edit` part as Copilot does (above) when every file has an `editId`.
  Otherwise it shows the card with past tense `Edited <basename>, …`.

- [ ] **Step 1: Write the failing tests.**
  - `history.test.ts`:
    - `a client terminal call keeps its command and output`. Use a log shaped like the live one: a
      `tool_call` with `clientTool: 'run_in_terminal'`, a `tool_call_update` with
      `rawInput.command: 'ping -n 3 127.0.0.1'`, then a `completed` update whose content text holds
      `Reply from`.
    - `an edited call becomes an edit part with its edit ids`.
    - `an edited call without a stored id keeps its files and no id`.
  - `parts.test.ts`:
    - terminal data for a `run_in_terminal` card, and for a `kind: 'execute'` card with
      `input.command`;
    - none for a `read` card.
  - `edits.test.ts`: `onApplied` gets the id `externalEdit` resolved to, and is not called when it
    resolved to `undefined`.
  - `itemStore.test.ts`: `addEdit` appends under the tool call id.
- [ ] **Step 2: Run** the files. Expected: FAIL.
- [ ] **Step 3: Implement**, then run the files and the full gate. Expected: PASS.
- [ ] **Step 4: Commit**: `feat(vscode): show terminal output and edit summaries in ACP Hub history`.

### Task 6: Live check and records

**Files:**
- Modify:
  - `docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md`: the "Edits and Keep/Undo"
    note on `oldText`, and the gate table's G1 row.
  - `docs/superpowers/specs/2026-11-29-native-agent-sessions-brainstorm.md`: add a "Plan 4
    end-to-end check" section.

- [ ] **Step 1: Build and install.** Run `npm run package:native`. Use the isolated-window recipe from
  Plan 3 Task 10: a temp `ACP_HUB_HOME`, port 8792, and a junction to the real Claude config,
  **removed with `cmd /c rmdir` before any recursive delete**.
- [ ] **Step 2: Check with the user**, using Claude and the Agent tools preset:
  1. "Run `ping -n 3 127.0.0.1` in the terminal". Only VS Code's terminal card appears, with output
     arriving line by line, and no second card for the same call.
  2. "In `notes.txt` (five lines), change line 3". One "Edited" entry with Keep/Undo, and no extra
     edit card. Undo restores line 3.
  3. "Create `new.txt` with one line". Undo removes the file.
  4. "Edit line 1, then line 5, of `notes.txt`" in one request. Both edits land; Undo of each gives
     the right content.
  5. Reload the window and reopen the chat. History shows the terminal call and the edit calls as
     cards.
  6. Turn `run_in_terminal` off in the tool picker and start a new chat. The agent runs a command with
     its own shell.
- [ ] **Step 3: Record.** Note each result with the run log ids in the brainstorm. Update the design's
  `oldText` note to "Claude: snippet; Codex, Antigravity: whole file; `before` comes from a snapshot",
  then commit with `docs: record the plan 4 end-to-end check`.
- [ ] **Step 4: Clean up.** Remove the junction first, check that no reparse points remain, then
  delete the temp folder.
