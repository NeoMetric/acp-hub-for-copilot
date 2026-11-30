# Agent Runs, plan 3 of 6: the Agent Runs view (VS Code) and the native VSIX

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** VS Code shows an **ACP Hub** session type, built only into a separate native VSIX. In it,
a Claude run started with the Agent tools or Client tools preset streams its text, thinking and tool
cards, asks for permissions through VS Code's own confirmation card, runs client tools through
`vscode.lm.invokeTool`, survives a closed or restarted run, and shows its history when reopened.

**Architecture:**
- **Server:** gains run closing (an idle limit and a `DELETE` route), and a `run_closed` error code
  so the client knows to continue in a fresh run.
- **Client:** everything lives in `src/hosts/vscode/agentRuns/`.
  - Pure modules hold the logic and are unit-tested: the HTTP client, event rendering, request
    answering, tool categories, the transcript and the model filter.
  - Thin modules bind them to the proposed VS Code APIs: registration and the request handler.
- **Entry point:** a second entry, `src/extension.native.ts`, activates the normal extension and then
  registers the view. Only the native build bundles it.

**Tech Stack:** TypeScript (strict), proposed VS Code APIs (`chatSessionsProvider`,
`chatParticipantPrivate`, `chatParticipantAdditions`, `chatProvider`) on stable 1.148.0, esbuild,
`@vscode/vsce`, vitest with `test/unit/vscode-mock.ts`, and GitHub Actions.

**Spec:** [docs/superpowers/specs/2026-11-30-native-agent-sessions-design.md](../specs/2026-11-30-native-agent-sessions-design.md).
This plan covers the sections "Agent Runs view (VS Code client)", "Permissions and approvals",
"History", "Packaging and release" and "Decided after review", and gate G6. The spike
`docs/superpowers/spikes/2026-11-29-native-agent-sessions/extension.js` shows every API call
working. Read it before Tasks 6 and 7.

**Deferred:**
- live terminal and `liveExecute` routing: plan 4;
- `edit` events and Keep/Undo: plan 4;
- subagent cards: plan 5;
- Codex and Antigravity presets: plan 6.

In this plan, client tools such as `run_in_terminal` already work through `client_tool_call`.

## Global Constraints

- **The server stays client-neutral** (`.github/copilot-instructions.md`). Server changes in Task 1
  add no client name.
  - All client-written text lives under `src/hosts/vscode/agentRuns/`. That covers the transcript
    wording, notices and tool categories.
- **The Marketplace build contains no Agent Runs view code.**
  - `src/extension.ts` and anything it imports never import `src/hosts/vscode/agentRuns/**` or
    `src/extension.native.ts`.
  - The Marketplace `package.json` gets no `enabledApiProposals` and no `chatSessions` contribution.
- **Both builds:** the same extension id (`NeoMetric.acp-hub-for-copilot`), the same version, and the
  same `dist/server.js`.
- **Session type:**
  - The session type id and the participant id are both `acp-hub`. The `chatSessions` contribution
    has `canDelegate: true` and `requiresCustomModels: true`.
  - The LM vendor for its models is `acp-hub-runs`, and each model has `targetChatSessionType: 'acp-hub'`.
  - Models are resolved at startup with `vscode.lm.selectChatModels({ vendor: 'acp-hub-runs' })`.
- **Input state:** one option group, `preset`, filled from `GET /v1/runs/options`. The default is
  `agent-tools` when the agent offers it, else `client-tools`. After the first message, the group
  holds only the chosen preset (locked).
- **Approvals follow VS Code's rules, as Copilot does:**
  - An `edit` permission is allowed without a card unless a `chat.tools.edits.autoApprove` pattern set
    to `false` matches its path.
  - Global auto-approve (`chat.tools.global.autoApprove === true`) or an auto-approve
    `request.permissionLevel` allows everything.
  - Every other permission uses `vscode.lm.invokeTool('vscode_get_confirmation', { input: { title,
    message, confirmationType: 'basic' }, toolInvocationToken }, token)`. The answer `"yes"` allows,
    and anything else rejects.
  - The view keeps no approval memory of its own (G7).
- **Client tools:**
  - A tool comes from `request.tools` only when it is `true` there.
  - If a call fails with "does not have an implementation registered", the agent gets a tool error
    and the tool is dropped for the rest of that chat (G5).
- Proposed-API typings are vendored from microsoft/vscode tag `1.148.0`, unchanged, under
  `src/hosts/vscode/agentRuns/proposed/`.
- Native `engines.vscode` is `^1.148.0`. Marketplace `engines.vscode` stays `^1.105.0`.
- Commands:
  - targeted: `npx vitest run <file>`;
  - full gate: `npm run typecheck`, `npm run lint`, `npm test`;
  - native build: `npm run package:native`.
- Commit trailer: `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Known flaky test: `test/unit/sidebarRelay.test.ts` fails about 50 % of full runs on `main`. If it
  is the only failure, rerun once.

## Review Focus

1. **The run behind a chat was closed (idle limit) or its agent restarted** when the user sends the
   next message. The view starts a new run, sends it the transcript of the earlier runs, and the user
   sees an answer, not an error. Pinned in Tasks 1 and 7.
2. **The user switches to another agent's model mid-chat.** It continues the same way as 1, with a
   transcript in a new run on the new agent, and the preset stays the chosen one. Pinned in Task 7.
3. **VS Code without the `argv.json` line.** Every proposed call throws. The native build still
   activates everything the Marketplace build does, logs once, and shows one notice with the exact
   `argv.json` line. Pinned in Task 8.
4. **The user cancels mid-turn while a confirmation card is open.** The run is cancelled, the pending
   permission is answered with a reject (never an allow), and the next message works. Pinned in
   Tasks 5 and 7.
5. **A chat reopened after the server restarted, or whose run log is gone.** History shows what is
   available, and a missing log shows one line saying the history is unavailable instead of failing
   to open. Pinned in Task 6.

---

### Task 1: Server, closing runs

**Files:**
- Modify: `src/engine/agentRuns/RunService.ts`
- Modify: `src/hosts/http/runsRoute.ts`
- Modify: `src/hosts/http/wire.ts`
- Test: `test/unit/engine/runService.test.ts`
- Test: `test/unit/runsRoute.test.ts`

**Interfaces:**
- Produces:
  - `RunError` gains `readonly code?: 'run_closed'`. The route writes it into `error.code`.
  - `RunService.close(runId: string): Promise<boolean>`. It ends a running turn as `cancel` does,
    unregisters the bridge session, closes the ACP session (best effort), and keeps the log.
  - New route `DELETE /v1/runs/{id}` → 204, or 404 for an unknown run.
  - Idle closing: a run with no turn for `RUN_IDLE_MS = 30 * 60_000` is closed. A sweep runs every
    60 s on an `unref`'d timer, cleared in `dispose`. `RunServiceDeps` gains optional
    `now?(): number` and `idleMs?: number` for tests.
  - `begin` / `prompt` on a closed run, or on a run whose agent restarted, throw
    `RunError(…, 409, 'run_closed')` with the message `"This run is closed; continue in a new run."`.
    This replaces Plan 2's `error` event for the restarted case, so update that test.
  - `wire.ts`: export `RUN_CLOSED_CODE = 'run_closed'`.

- [ ] **Step 1: Write the failing tests.**
  - `close` → `true`, and then `prompt` throws 409 with code `run_closed`.
  - `close` of an unknown run → `false`.
  - With `idleMs: 50` and a fake `now`, after the sweep the run is closed, and a run with a turn in
    progress is not.
  - Restart test: a prompt after `service.restart()` throws 409 `run_closed`.
  - Route: `DELETE` → 204 and then 404, a prompt after it → 409 with body `error.code ===
    'run_closed'`, and `GET` of the log still → 200.
- [ ] **Step 2: Run.**
  `npx vitest run test/unit/engine/runService.test.ts test/unit/runsRoute.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(engine): close idle runs and say so with run_closed`.

### Task 2: Proposed API typings

**Files:**
- Create: `src/hosts/vscode/agentRuns/proposed/vscode.proposed.chatSessionsProvider.d.ts`
- Create: `src/hosts/vscode/agentRuns/proposed/vscode.proposed.chatParticipantPrivate.d.ts`
- Create: `src/hosts/vscode/agentRuns/proposed/vscode.proposed.chatParticipantAdditions.d.ts`
- Create: `src/hosts/vscode/agentRuns/proposed/vscode.proposed.chatProvider.d.ts`
- Create: `src/hosts/vscode/agentRuns/proposed/README.md`
- Modify: `eslint.config.mjs`, only if lint rejects the vendored files

- [ ] **Step 1: Download each file** from
  `https://raw.githubusercontent.com/microsoft/vscode/1.148.0/src/vscode-dts/<name>`, byte for byte.
  - If `tsc` reports a missing type that a fifth proposal file declares, vendor that file too.
  - `README.md` gives the source tag and URL, and says these files are never edited by hand.
- [ ] **Step 2: Run** `npm run typecheck` and `npm run lint`. Expected: 0 errors. If lint flags the
  vendored files, add `src/hosts/vscode/agentRuns/proposed/**` to the lint ignores, with a comment.
- [ ] **Step 3: Check that the typings cover the API.** Write a throwaway
  `src/hosts/vscode/agentRuns/typecheck-probe.ts` using:
  - `vscode.chat.createChatSessionItemController`;
  - `vscode.chat.registerChatSessionContentProvider`;
  - `ChatRequestTurn2` and `ChatResponseTurn2`;
  - `ChatToolInvocationPart`;
  - `ChatResponseStream.beginToolInvocation`;
  - the `targetChatSessionType` model field;
  - `request.toolInvocationToken`, `request.tools` and `request.permissionLevel`.

  Run `npm run typecheck` (expected: PASS), then delete the file. Record `permissionLevel`'s exact
  type in the README; Task 5 uses it.
- [ ] **Step 4: Commit** with message `chore(vscode): vendor the proposed chat-session API typings (1.148.0)`.

### Task 3: Runs HTTP client

**Files:**
- Create: `src/hosts/vscode/agentRuns/runsClient.ts`
- Modify: `src/hosts/vscode/serverClient.ts` (export the existing `send`, renamed `sendToServer`, with
  no behaviour change)
- Test: `test/unit/agentRuns/runsClient.test.ts`

**Interfaces:**
- Consumes: `ServerEndpoint` (`serverLink.ts`) and the wire types (`wire.ts`).
- Produces:

```ts
export class RunClosedError extends Error {}
export interface RunsClient {
	options(): Promise<RunOptionsWire>;
	create(input: RunCreateWire): Promise<RunCreatedWire>;
	/** Resolves after `end`/`error`/abort; throws RunClosedError on 409 run_closed, ServerChatError on other refusals. */
	prompt(runId: string, input: RunPromptWire, onEvent: (event: RunEventWire) => void, signal: AbortSignal): Promise<void>;
	reply(runId: string, reply: RunReplyWire): Promise<void>;   // 404 is swallowed (already settled)
	cancel(runId: string): Promise<void>;
	close(runId: string): Promise<void>;                         // 404 swallowed
	log(runId: string): Promise<RunLogWire | undefined>;          // 404 → undefined
}
export function runsClient(endpoint: () => Promise<ServerEndpoint>): RunsClient;
```

- SSE parsing matches `streamChat`: `data:` lines, partial chunks buffered, comment lines ignored.

- [ ] **Step 1: Write the failing tests** against a local `http.createServer` stub on port 0:
  - `prompt` delivers 3 events split across odd chunk boundaries, in order, and then resolves.
  - A 409 with `error.code: 'run_closed'` → `RunClosedError`.
  - Any other 409 → `ServerChatError` carrying the server's message.
  - The bearer token is sent.
  - `reply` and `close` with 404 resolve.
  - `log` with 404 → `undefined`.
  - Aborting during `prompt` resolves without throwing.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentRuns/runsClient.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Then run `npx vitest run test/unit/serverClient.test.ts`.
  Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(vscode): runs client for the Agent Runs API`.

### Task 4: Rendering run events (pure)

**Files:**
- Create: `src/hosts/vscode/agentRuns/render.ts`
- Test: `test/unit/agentRuns/render.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ToolCard { readonly id: string; title: string; kind: string; status: 'pending' | 'in_progress' | 'completed' | 'failed'; output?: string }
export interface RunSurface {
	markdown(text: string): void;
	thinking(text: string): void;
	toolCard(card: ToolCard, first: boolean): void;   // first=true on tool_call, false on each update
	plan(entries: ReadonlyArray<{ content: string; status: string }>): void;
}
export class RunRenderer {
	constructor(surface: RunSurface);
	/** Applies one `update` event; other event types are ignored here. */
	update(update: Record<string, unknown>): void;
}
```

- The mapping:
  - `agent_message_chunk` → `markdown(content.text)`.
  - `agent_thought_chunk` → `thinking`.
  - `tool_call` creates a card: title from `title`, then `kind` (else `'other'`), and `status` (else
    `'pending'`).
  - `tool_call_update` merges `title`, `status`, and text `content` (joined into `output`) into the
    known card. An unknown id creates the card.
  - `plan` → `plan`.
  - Anything else (`usage_update`, `available_commands_update`, unknown kinds) → nothing.

- [ ] **Step 1: Write the failing tests.**
  - Text and thinking chunks reach the surface in order.
  - `tool_call` followed by two `tool_call_update`s gives one `first: true` call and then two
    `first: false` calls on the same card object, ending as `completed`.
  - An update for an unknown id creates the card.
  - A `usage_update` makes no surface call.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentRuns/render.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(vscode): render run events onto a chat surface`.

### Task 5: Answering run requests, tool categories, transcripts, the model filter (pure)

**Files:**
- Create: `src/hosts/vscode/agentRuns/requests.ts`
- Create: `src/hosts/vscode/agentRuns/toolCategories.ts`
- Create: `src/hosts/vscode/agentRuns/transcript.ts`
- Create: `src/hosts/vscode/agentRuns/models.ts`
- Test: `test/unit/agentRuns/requests.test.ts`
- Test: `test/unit/agentRuns/toolCategories.test.ts`
- Test: `test/unit/agentRuns/transcript.test.ts`
- Test: `test/unit/agentRuns/models.test.ts`

**Interfaces:**
- Produces:

```ts
// requests.ts
export interface ApprovalPolicy { readonly approveAll: boolean; readonly editRules: Readonly<Record<string, boolean>> }
export interface RequestPorts {
	confirm(title: string, message: string): Promise<boolean>;          // true only for "yes"
	invokeTool(name: string, input: unknown): Promise<ToolResultWire>;
}
export type ToolResultWire = Extract<RunReplyWire, { toolResult: unknown }>['toolResult'];
export class RequestAnswerer {
	constructor(ports: RequestPorts, policy: () => ApprovalPolicy, dropped: Set<string>);
	answer(request: RunRequestWire, cancelled: () => boolean): Promise<RunReplyWire>;
}
// toolCategories.ts
export function categoryOf(tool: { name: string; tags: readonly string[] }): { category: ToolCategoryWire; liveExecute?: boolean };
// transcript.ts
export function transcriptOf(logs: readonly RunLogWire[]): string | undefined;   // undefined when no turns
// models.ts
export function runModelsOf(models: readonly ModelWire[], options: RunOptionsWire): ModelWire[]; // models whose acp.account is an options agent key
```

- **Permissions:** `allow` picks the first `allow_once` option, else `allow_always`. `reject` picks
  `reject_once`, else `{ cancelled: true }`.
  - `approveAll` → allow.
  - `edit` → allow, unless a rule `pattern: false` matches `detail` (any comma-separated path,
    checked with `path.matchesGlob`) → confirm.
  - Any other kind → `confirm(title, detail ?? title)`.
  - If `cancelled()` returns true before or after the card, reject.
  - If `confirm` throws, reject.
- **Client tool calls:**
  - A name in `dropped` gives an error result without calling anything.
  - An `invokeTool` error containing `does not have an implementation registered` adds the name to
    `dropped` and returns `isError: true` with that message.
  - Any other error is returned as an error result.
- **Tool category table** (client knowledge; unknown → `other`):
  - `execute` with `liveExecute: true`: `run_in_terminal`, `send_to_terminal`.
  - `execute`: `get_terminal_output`, `kill_terminal`, `terminal_last_command`, `terminal_selection`,
    `run_task`, `get_task_output`, `create_and_run_task`, `runTests`.
  - `read`: `read_file`, `read_page`, `screenshot_page`, `testFailure`.
  - `search`: `file_search`, `grep_search`, `semantic_search`, `vscode_listCodeUsages`.
  - `edit`: `create_file`, `replace_string_in_file`, `insert_edit_into_file`, `vscode_renameSymbol`.
  - `fetch`: `fetch_webpage`, `open_browser_page`, `navigate_page`.
  - `subagent`: `runSubagent`.
- **Transcript:**
  - One block per earlier turn: `User: <prompt text>` then `Agent: <joined agent_message_chunk
    text>`.
  - It starts with exactly: `This conversation continues from an earlier session. What was said so
    far:`
  - It is capped at 40 000 characters, dropping the oldest turns first.
- **Model filter:** keep a model only when `model.acp?.account` is one of `options.agents[].key`.

- [ ] **Step 1: Write the failing tests**, covering each rule above:
  - approveAll;
  - an edit with no rules;
  - an edit matching a `false` rule → confirm, and "no" → reject option;
  - fetch → confirm, and "yes" → `allow_once` id;
  - cancelled before the card → reject without calling `confirm`;
  - confirm throws → reject;
  - a dropped tool;
  - "no implementation" → dropped and an error result;
  - category lookups, including the unknown case;
  - a transcript of two logs and its cap;
  - the model filter.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentRuns`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(vscode): answer run requests the way VS Code would`.

### Task 6: Registering the session type, the item store, and history

**Files:**
- Create: `src/hosts/vscode/agentRuns/itemStore.ts`
- Create: `src/hosts/vscode/agentRuns/history.ts`
- Create: `src/hosts/vscode/agentRuns/register.ts`
- Test: `test/unit/agentRuns/itemStore.test.ts`
- Test: `test/unit/agentRuns/history.test.ts`

**Interfaces:**
- Consumes: `RunsClient` (Task 3), `RunRenderer` and `RunSurface` (Task 4), and `runModelsOf`
  (Task 5).
- Produces:

```ts
// itemStore.ts — persisted in context.globalState under 'acpHub.agentRuns.items'
export interface RunItem { readonly resource: string; label: string; preset?: string; agent?: string; runs: string[]; created: number }
export class RunItemStore {
	constructor(state: { get<T>(key: string, fallback: T): T; update(key: string, value: unknown): Thenable<void> });
	list(): RunItem[]; get(resource: string): RunItem | undefined;
	add(item: RunItem): Promise<void>; update(resource: string, change: Partial<RunItem>): Promise<void>; appendRun(resource: string, runId: string): Promise<void>;
}
// history.ts — pure: turns as plain data, so it is testable without VS Code
export interface HistoryTurn { readonly prompt: string; readonly parts: ReadonlyArray<{ kind: 'markdown'; text: string } | { kind: 'tool'; card: ToolCard }> }
export function historyOf(logs: ReadonlyArray<RunLogWire | undefined>): { turns: HistoryTurn[]; missing: boolean };
// register.ts
export function registerAgentRuns(deps: { context: vscode.ExtensionContext; endpoint: () => Promise<ServerEndpoint>; promptFiles: PromptFiles; log: Log }): vscode.Disposable;
```

- `historyOf` runs each log's entries through a `RunRenderer` with a collecting surface, grouping by
  `turn`. Thinking is left out of history. Agent text chunks are joined into one markdown part per
  run of text.
- `register.ts` uses the spike's calls, as listed under Global Constraints:
  - **LM provider:** `acp-hub-runs`. `provideLanguageModelChatInformation` returns `runModelsOf` of
    `/v1/models` and `/v1/runs/options`, with `targetChatSessionType: 'acp-hub'`.
    `provideLanguageModelChatResponse` throws `"ACP Hub models answer only in ACP Hub sessions."`.
  - **Item controller:**
    - The refresh handler fills from `RunItemStore`.
    - `newChatSessionItemHandler` stores a new `RunItem` whose resource is
      `acp-hub:/<crypto.randomUUID()>` and whose label is the first 40 characters of the prompt.
    - `getChatSessionInputState` fills the `preset` group. When the item already has a preset, the
      group holds that preset only.
  - **Participant** `acp-hub`: the handler from Task 7.
  - **Content provider:** `history` is built from `historyOf` of `log()` for each of the item's runs,
    using `ChatRequestTurn2(prompt, undefined, [], 'acp-hub', [], [], undefined, undefined, undefined)`
    and `ChatResponseTurn2(parts, {}, 'acp-hub')`. If `missing`, it adds a final response part
    `_Part of this chat's history is no longer available._`. `requestHandler` is the same handler.

- [ ] **Step 1: Write the failing tests.**
  - `itemStore`: add, update and appendRun all round-trip through a fake `state`.
  - `history`:
    - two logs give their turns in order, with tool cards as `tool` parts;
    - thinking is left out;
    - one `undefined` log gives `missing: true` and keeps the other's turns.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentRuns`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `itemStore.ts`, `history.ts` and `register.ts`. `register.ts` is not
  unit-tested; Task 10 checks it.
- [ ] **Step 4: Run.** `npx vitest run test/unit/agentRuns` (expected: PASS), then
  `npm run typecheck` (expected: PASS).
- [ ] **Step 5: Commit** with message `feat(vscode): register the ACP Hub session type and its history`.

### Task 7: The request handler

**Files:**
- Create: `src/hosts/vscode/agentRuns/handler.ts`
- Create: `src/hosts/vscode/agentRuns/turn.ts` (pure orchestration)
- Test: `test/unit/agentRuns/turn.test.ts`

**Interfaces:**
- Consumes: Tasks 3–6, and `instructionFilesSection` (`src/hosts/vscode/promptSections.ts`) with
  `PromptFiles.get`.
- Produces:

```ts
// turn.ts — no vscode import; everything through ports
export interface TurnPorts {
	readonly client: RunsClient;
	readonly items: RunItemStore;
	readonly answerer: RequestAnswerer;
	readonly renderer: RunRenderer;
}
export interface TurnInput {
	readonly resource: string; readonly model: string; readonly agentKey: string; readonly preset: string; readonly cwd: string;
	readonly prompt: RunContentBlockWire[]; readonly clientTools: RunClientToolWire[]; readonly instructions?: AcpPromptSection[];
}
export function runTurn(ports: TurnPorts, input: TurnInput, signal: AbortSignal): Promise<{ stopReason: string }>;
// handler.ts
export function agentRunsHandler(deps: …): vscode.ChatRequestHandler;
```

- **`runTurn`:**
  - Find the item.
  - The current run is the last in `item.runs`. A new run is needed when:
    - there is no run;
    - `item.agent !== input.agentKey` (an agent switch);
    - `prompt` throws `RunClosedError`. This is retried once.
  - A new run is made with `create`, `appendRun`, and `update({ agent, preset })`. If the item has
    earlier runs, `transcriptOf(await logs)` goes before the user's blocks as a `text` block.
  - Every request event goes to `answerer.answer(request, () => signal.aborted)`, and the result
    goes to `client.reply`.
  - On `signal` abort it calls `client.cancel(runId)`.
  - An `error` event is thrown as `Error(message)`.
- **`handler.ts`:**
  - The resource comes from `context.chatSessionContext?.chatSessionItem.resource ??
    request.sessionResource`.
  - The model is `request.model.id`.
  - `agentKey` comes from the model's `acp.account`, cached from the provider's last list.
  - The preset is the `preset` group's selection, falling back to the item's stored preset.
  - `cwd` is the first workspace folder, else the window folder.
  - `prompt` is the text, plus `request.references`:
    - a `Uri` → `resource_link`;
    - a `Location` → a `text` block with `path:line-line` and the selected text;
    - a string → `text`.
  - `clientTools`:
    1. Take `[...request.tools].filter(([, on]) => on)`.
    2. Remove `dropped` names.
    3. Map each tool to name, description, `inputSchema` and `categoryOf`.
  - `instructions` are `[instructionFilesSection(await promptFiles.get(folders), undefined)]`, with
    `undefined` filtered out.
  - The surface binds to the `ChatResponseStream`:
    - `markdown` → `stream.markdown`;
    - `thinking` → `stream.push(new ChatResponseThinkingProgressPart(text))`, if that class exists in
      the typings, else markdown in a `> ` quote;
    - `toolCard` → `ChatToolInvocationPart(card.kind, card.id)`, with `invocationMessage = title`,
      `pastTenseMessage = title`, `isComplete` for `completed` or `failed`, `isError` for `failed`,
      and `enablePartialUpdate = true`, re-pushed on each update;
    - `plan` → markdown checklist.
  - Ports:
    - `confirm` uses `vscode_get_confirmation` with `request.toolInvocationToken`;
    - `invokeTool` uses `vscode.lm.invokeTool(name, { input, toolInvocationToken })`, with its parts
      mapped to wire content (text or image).
  - Policy: `approveAll` is true when `chat.tools.global.autoApprove === true`, or when
    `request.permissionLevel` is the auto-approve value recorded in Task 2. `editRules` is
    `chat.tools.edits.autoApprove ?? {}`.

- [ ] **Step 1: Write the failing `turn.test.ts`.** Use a fake `RunsClient` scripted per test and
  real `RunItemStore`, `RequestAnswerer` and `RunRenderer` over fakes:
  - The first turn creates a run, stores the agent and preset, and sends no transcript.
  - The second turn reuses the run.
  - `RunClosedError` on prompt creates a second run, whose first prompt starts with a `text` block
    beginning `This conversation continues from an earlier session.`, and the turn succeeds.
  - An agent switch (another `agentKey`) creates a new run on the new model with the transcript and
    the **same** preset.
  - A permission request is answered and replied with the answerer's result.
  - An abort while a permission request is pending gives exactly one `cancel(runId)`, a reply that
    is a reject or cancelled (never allow), and resolves.
  - An `error` event rejects with its message.
- [ ] **Step 2: Run.** `npx vitest run test/unit/agentRuns/turn.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `turn.ts` and `handler.ts`, and wire the handler into `register.ts`.
- [ ] **Step 4: Run.** `npx vitest run test/unit/agentRuns` (expected: PASS), then `npm run typecheck`.
- [ ] **Step 5: Commit** with message `feat(vscode): run a chat turn on the Agent Runs API`.

### Task 8: The native entry, the manifest overlay, and the build

**Files:**
- Create: `src/extension.native.ts`
- Create: `package.native.json`
- Create: `scripts/package-native.mjs`
- Modify: `esbuild.js` (`--native` builds `src/extension.native.ts` → `dist/extension.js`; nothing
  else changes)
- Modify: `package.json` scripts: `compile:native` (`npm run typecheck && node esbuild.js --native`)
  and `package:native` (`node scripts/package-native.mjs`)
- Modify: `.vscodeignore`, only if needed
- Test: `test/unit/packaging.test.ts`
- Test: `test/unit/nativeEntry.test.ts`

**Interfaces:**
- **`src/extension.native.ts`:**
  - It re-exports `deactivate` from `./extension`.
  - `activate(context)` awaits the base `activate(context)`.
  - Then, in a try/catch, it calls `registerAgentRuns(...)`. Export from `extension.ts` whatever
    `registerAgentRuns` needs (the `ServerLink` endpoint getter, `PromptFiles` and `log`) through a
    small `export function hostServices(): {…} | undefined` set during `activate`. This export
    exists in both builds and imports nothing native.
  - If the error message contains `CANNOT use API proposal`, it logs once and shows one information
    message:
    `` `ACP Hub sessions need VS Code to allow this extension's proposed APIs. Add "enable-proposed-api": ["NeoMetric.acp-hub-for-copilot"] to argv.json (Command Palette → "Preferences: Configure Runtime Arguments"), then restart VS Code.` ``
  - Any other error is logged at error level.
- **`package.native.json`:** a shallow-merge overlay holding:
  - `engines.vscode: "^1.148.0"`;
  - `enabledApiProposals: ["chatSessionsProvider", "chatParticipantAdditions", "chatParticipantPrivate", "chatProvider"]`;
  - `contributes.chatSessions`: the spike's entry, with `type: "acp-hub"`, `name: "acphub"`,
    `displayName: "ACP Hub"`, `canDelegate: true`, `requiresCustomModels: true` and
    `capabilities.supportsFileAttachments: true`;
  - an entry `{ vendor: "acp-hub-runs", displayName: "ACP Hub" }` appended to
    `contributes.languageModelChatProviders`;
  - `scripts["vscode:prepublish"]: "npm run compile:native"`.
- **`scripts/package-native.mjs`:**
  1. Read `package.json`, deep-merge the overlay (arrays under `contributes.languageModelChatProviders`
     are concatenated), and write it.
  2. Run `npx vsce package --out acp-hub-for-copilot-native-<version>.vsix`.
  3. In `finally`, restore `package.json` byte for byte.
  4. Exit non-zero on failure.

- [ ] **Step 1: Write the failing tests.**
  - `packaging.test.ts`:
    - Build the Marketplace entry with esbuild `metafile: true`. No input path contains `agentRuns`
      or `extension.native`, and the output text has no `createChatSessionItemController`.
    - Build the native entry. Its inputs include `src/hosts/vscode/agentRuns/register.ts`.
    - Merging the overlay into `package.json` keeps `name`, `publisher`, `version` and `main`, and
      adds `enabledApiProposals`.
    - The root `package.json` has no `enabledApiProposals` and no `chatSessions`.
  - `nativeEntry.test.ts`:
    - With `vscode.chat.createChatSessionItemController` in the mock throwing `CANNOT use API
      proposal`, `activate` resolves and shows exactly one information message containing
      `enable-proposed-api`.
    - The base activation's registrations happened. Assert one existing side effect that
      `extension.test.ts` already checks, using its helpers.
- [ ] **Step 2: Run.**
  `npx vitest run test/unit/packaging.test.ts test/unit/nativeEntry.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Extend `vscode-mock.ts` only with what `nativeEntry.test.ts` needs
  (`chat.createChatSessionItemController` and `chat.registerChatSessionContentProvider` stubs).
- [ ] **Step 4: Run** the same command (expected: PASS), then `npm run package:native`. Expected:
  - a `.vsix` file;
  - `git status` shows `package.json` unchanged;
  - `npx vsce ls` output, or unzipping the VSIX, shows `extension/package.json` with
    `enabledApiProposals`.
- [ ] **Step 5: Run the full gate.** Then commit with message
  `feat: native build with the ACP Hub session type`. Delete the built `.vsix` before committing; it
  is not committed.

### Task 9: Release workflow and README

**Files:**
- Modify: `.github/workflows/release.yml`
- Modify: `README.md`

- [ ] **Step 1: Change the workflow.**
  - Keep the existing Marketplace steps unchanged.
  - After publishing, add `npm run package:native`.
  - Then add `gh release create v<version> <native vsix> --title "v<version>" --notes "…"`, using
    `GH_TOKEN: ${{ github.token }}`.
  - Give that job `permissions: contents: write`, and keep `contents: read` elsewhere.
- [ ] **Step 2: Add a README section, "ACP Hub sessions (native build)".** It covers:
  - downloading the native VSIX from GitHub Releases;
  - installing it with "Extensions: Install from VSIX…";
  - the exact `argv.json` line, and restarting;
  - turning off auto-update for this extension, so the Marketplace build doesn't replace it;
  - that it's the same extension, settings and accounts.
- [ ] **Step 3: Validate the workflow syntax** with `npx --yes @action-validator/cli .github/workflows/release.yml`.
  If that tool isn't available, read it carefully and check it against the existing workflow.
- [ ] **Step 4: Commit** with message `ci: attach the native VSIX to each GitHub Release`.

### Task 10: End-to-end check in an isolated VS Code (the lead engineer and the user)

This task is done by the lead engineer with the user, not by the implementer. It uses the user's
real Claude account.

- [ ] Build with `npm run package:native`, and install into an isolated profile with
  `--enable-proposed-api NeoMetric.acp-hub-for-copilot` and a visible window. Reuse the patterns in
  `run-probe.js`.
- [ ] Pick **ACP Hub**, a Claude model and the **Agent tools** preset, and send "Read README.md and
  tell me its first heading."
  - Expected: a native Read tool card and the answer.
  - Then send a message asking to fetch a URL. Expected: VS Code's confirmation card.
- [ ] Reload the window and reopen the chat. Expected: the history shows both turns with their tool
  cards (G6).
- [ ] Close the run with `DELETE` via curl, then send another message. Expected: the answer
  continues, with the earlier context (Review Focus 1).
- [ ] Record the results in the design's gates table (G6), and add the evidence to the brainstorm
  record.
