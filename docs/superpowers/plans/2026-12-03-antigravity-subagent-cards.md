# Antigravity Subagent Cards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the AHP path, Antigravity's own `invoke_subagent` calls show as subagent cards with the child's live
work, name, task, model and effort.

**Architecture:**
- The Antigravity hook reads the child's id from the parent's transcript.
- A new loader in `src/engine/agentRuns` holds back the call's completion, makes the card, loads the child with
  `session/load` and routes the child's updates under the call through `NativeSessionUpdates`.
- The completion is released once the child stops, or when the parent's prompt ends.
- The AHP host already renders such children. It only learns a `task` field.

**Tech Stack:** TypeScript, vitest, ACP over JSON-RPC (`agy acp` v1.5.3).

**Spec:** `docs/superpowers/specs/2026-12-03-antigravity-subagent-cards-design.md`

## Global Constraints

- AHP path only (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`). The chat-completions path must
  stay byte-for-byte the same. `test/unit/pathBoundary.test.ts` must pass.
- Only spec constructs on the wire: what Claude and Codex children already use. No new methods, fields or `_meta` keys.
- No client knowledge in the server. All Antigravity knowledge goes in `src/adapters/native/googleSubagents.ts`.
- The user has unrelated uncommitted work in `src/adapters/native/{codex,google,hooks,index}.ts`,
  `src/engine/agentRuns/nativeClient.ts`, `codexPlugins.ts`, `googleSkills.ts` and their tests. Never revert it.
  Commit only the hunks this plan adds (`git add -p`), and say so when a file holds both.
- Commit messages end with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
- Windows/PowerShell. Run one test file with `npx vitest run <path>`.

## Review Focus

1. **Cancel or turn end while the transcript lookup or the load is in flight.** The held completion is still
   delivered once, and a late lookup result does nothing (Task 4).
2. **Two `invoke_subagent` calls with identical arguments in one step.** Each gets its own child, in step order
   (Task 1).
3. **The transcript lags behind the completion by about 0.2 s.** The lookup retries and finds it (Task 1).
4. **`session/load` fails.** The completion is released at once and the turn never hangs (Task 4).
5. **The child sits quietly in a long tool call.** The completion stays held while `stopped` is false (Task 4).

---

### Task 1: Antigravity subagent knowledge

**Files:**
- Create: `src/adapters/native/googleSubagents.ts`
- Modify: `src/adapters/native/hooks.ts`, `src/adapters/native/google.ts`, `src/adapters/native/index.ts`
- Test: `test/unit/native/googleSubagents.test.ts`

**Interfaces:**
- Produces, in `hooks.ts`:
  ```ts
  export interface FoundSubagent { sessionId: string; name?: string; task?: string }
  export interface NativeSubagents {
  	/** For an update completing a call that started one of the agent's own subagents, that subagent; undefined (not a promise) for any other update. */
  	childOf(parentSessionId: string, update: Readonly<Record<string, unknown>>, claimed: ReadonlySet<string>): Promise<FoundSubagent | undefined> | undefined;
  	/** Whether the subagent has stopped and waits for a message. */
  	stopped(childSessionId: string): Promise<boolean>;
  }
  ```
  and `subagents?: NativeSubagents` on `NativeHooks`.
- Produces, in `index.ts`: `export function nativeSubagentsOf(adapter: AgentAdapter): NativeSubagents | undefined`
  (`HOOKS[typeIdOf(adapter)]?.subagents`).
- Produces, in `googleSubagents.ts`, all exported for tests:
  - `parseSteps(text: string): TranscriptStep[]`. Skips lines that don't parse.
  - `childIdIn(steps: readonly TranscriptStep[], input: Readonly<Record<string, unknown>>, claimed: ReadonlySet<string>): string | undefined`
  - `isStopped(steps: readonly TranscriptStep[]): boolean`
  - `findChild(file: string, input: Readonly<Record<string, unknown>>, claimed: ReadonlySet<string>, retry?: { attempts: number; delayMs: number }): Promise<string | undefined>`.
    The retry defaults to `{ attempts: 12, delayMs: 250 }`.
  - `googleSubagents: NativeSubagents`. It finds the file with `transcriptFile` from `../googleTranscript`.
- `TranscriptStep` is `{ type?: string; status?: string; content?: string; tool_calls?: Array<{ name?: string; args?: Record<string, string> }> }`.

Rules from the spec and the probe:
- Transcript `args` values are JSON-encoded strings (`"Role": "\"Pinger\""`). Decode each with `JSON.parse`, and keep
  the raw value when that fails.
- A call matches when its decoded `Prompt`, `Role`, `TypeName` and `Model` equal the `rawInput` values, for every key
  present in either.
- For a planner step `i`, take its `invoke_subagent` calls in order. Take the steps after `i` up to the next
  `PLANNER_RESPONSE`. Within those, the m-th step whose content matches `/"conversationId":\s*"([^"]+)"/` belongs to
  the m-th call.
- Return the first matching call's id that is not in `claimed`.
- Read only the last 256 KiB, as `googleTranscript.ts` does, and drop the first, possibly cut, line.
- `childOf` answers only when all of these hold: `sessionUpdate === 'tool_call_update'`, `status === 'completed'`,
  `name === 'invoke_subagent'`, a string `toolCallId`, and an object `rawInput`. It then gives
  `{ sessionId, name: Role, task: Prompt }`.
- `isStopped`: the last step is a `PLANNER_RESPONSE` with no `tool_calls`, or an empty list.

- [ ] **Step 1: Write the failing tests.** Fixture helpers in the test:
  - `planner(...calls)` writes a `PLANNER_RESPONSE` line with JSON-encoded args.
  - `created(id)` writes a `GENERIC` line, with content
    `Created the following subagent:\n{\n  "conversationId":  "<id>",\n  "logAbsoluteUri": "file:///x"\n}`.
  - `reply(text)` writes a `PLANNER_RESPONSE` with `content` and no `tool_calls`.

  Tests:
  - `finds the child that follows the matching call`: steps `[planner(a), created('c1')]`, input a → `'c1'`.
  - `gives calls with identical arguments their children in step order`: steps `[planner(a, a), created('c1'),
    created('c2')]` → `'c1'`; with `claimed = {'c1'}` → `'c2'`.
  - `ignores a call with other arguments`: input b → `undefined`.
  - `waits for a transcript written after the call completes`: write the file 30 ms after calling
    `findChild(file, a, new Set(), { attempts: 10, delayMs: 10 })` → `'c1'`. A missing file after all attempts →
    `undefined`.
  - `tells a stopped child from a working one`: `isStopped([..., reply('done')])` is `true`.
    `isStopped([..., planner(x)])` is `false`.
  - `answers only completed invoke_subagent updates`: `googleSubagents.childOf('p', { sessionUpdate:
    'tool_call_update', status: 'in_progress', name: 'invoke_subagent', toolCallId: 't', rawInput: {} },
    new Set())` → `undefined`. The same with `name: 'read_file'` → `undefined`.
- [ ] **Step 2:** Run `npx vitest run test/unit/native/googleSubagents.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `googleSubagents.ts`, add the hook types, set `subagents: googleSubagents` in
  `googleNativeHooks`, and add `nativeSubagentsOf`.
- [ ] **Step 4:** Run the test again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(ahp): find Antigravity's own subagents in its transcript`.

### Task 2: A subagent's task reaches its card

**Files:**
- Modify: `src/hosts/http/wire.ts` (`RunEventWire` `subagent` gains `task?: string`)
- Modify: `src/engine/agentRuns/RunService.ts`:
  - `Turn.subagents` value type gains `task?`;
  - the `reported` branch of `nativeSubagentOfCall` also copies a string `task` and `reasoningEffort`.
- Modify: `src/hosts/ahp/children.ts`:
  - in `note()`, `prompt: event.subagent?.task ?? stringOf(input.prompt)`;
  - `description: stringOf(input.description) ?? event.subagent?.task`.
- Test: `test/unit/engine/runService.test.ts`, `test/unit/ahp/turns.test.ts`

**Interfaces:** Produces the wire field `subagent.task`, which Task 4 sends.

- [ ] **Step 1: Write the failing tests.**
  - In `runService.test.ts`, `passes on the task a reported subagent names`:
    1. A native run's agent sends `{ sessionUpdate: 'tool_call_update', toolCallId: 'c', subagent: { name: 'Pinger',
       task: 'Say PONG' } }`.
    2. The pushed event has `subagent: { name: 'Pinger', task: 'Say PONG' }`.
    3. Follow the existing "later-update subagent learning" test for setup.
  - In `turns.test.ts`, `makes a card for a call that learns it started a subagent only when it completes`:
    1. Send `tool_call` `inv-1` (title `Run invoke_subagent`), with no subagent.
    2. Send `{ type: 'update', subagent: { name: 'Pinger', task: 'Say PONG' }, update: { sessionUpdate:
       'tool_call_update', toolCallId: 'inv-1' } }`.
    3. Send a child-routed `config_option_update` with `model` `gemini-4-hydrogen` and `thought_level` `high`.
    4. Send a child text chunk.
    5. Expect the child's `activeTurn.message` to be `{ text: 'Say PONG', origin: { kind: 'tool' }, model: { id:
       'google/gemini-4-hydrogen', config: { thinkingLevel: 'high' } } }`. Use `reduced('google/gemini-4-hydrogen')`.
    6. Expect the parent call's content to hold the `subagent` block.
- [ ] **Step 2:** Run `npx vitest run test/unit/engine/runService.test.ts test/unit/ahp/turns.test.ts`. Expected: the
  two new tests FAIL.
- [ ] **Step 3:** Make the three edits listed under Files.
- [ ] **Step 4:** Run the same command. Expected: PASS, including every existing test.
- [ ] **Step 5:** Commit `feat(ahp): show the task a native subagent reports on its card`.

### Task 3: Route a child under the agent's own call

**Files:**
- Modify: `src/engine/agentRuns/nativeSessionUpdates.ts`
- Test: `test/unit/native/sessionUpdates.test.ts`

**Interfaces:**
- Produces `adopt(childId: string, parentSessionId: string, callId: string): void`. It registers a `Child` with
  `root` taken from the parent's root, `parent`, and `callId`. It sends nothing.
- Produces `childrenOf(rootSessionId: string): string[]`, the child ids whose `root` is that session.

- [ ] **Step 1: Write the failing test** `adopts a child under a call the agent made itself`:
  1. `adopt('child', 'root', 'inv-1')`.
  2. Expect `route({ sessionId: 'child', update: { sessionUpdate: 'agent_message_chunk' } })` to equal
     `[{ sessionId: 'root', update: { sessionUpdate: 'agent_message_chunk', parentToolCallId: 'inv-1' } }]`.
  3. Expect `childrenOf('root')` to equal `['child']`.
  4. After `forget('root')`, expect `childrenOf('root')` to equal `[]`.
- [ ] **Step 2:** Run `npx vitest run test/unit/native/sessionUpdates.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement both methods.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(ahp): route a native child under the call that started it`.

### Task 4: The loader

**Files:**
- Create: `src/engine/agentRuns/nativeSubagentLoader.ts`
- Test: `test/unit/native/subagentLoader.test.ts`

**Interfaces:**
- Consumes `NativeSubagents` and `FoundSubagent` (Task 1), and the `subagent.task` wire field (Task 2).
- Produces:
  ```ts
  export interface SubagentLoaderDeps {
  	subagents: NativeSubagents;
  	/** `session/load`s the child with its parent's cwd and MCP servers; resolves to the load result's configOptions. */
  	load(childId: string, parentSessionId: string): Promise<readonly unknown[]>;
  	adopt(childId: string, parentSessionId: string, callId: string): void;
  	/** Routes a notification as if the agent had sent it. */
  	deliver(notification: { sessionId: string; update: Record<string, unknown> }): void;
  	log(message: string): void;
  	quietMs?: number; // default 1500
  }
  export class NativeSubagentLoader {
  	constructor(deps: SubagentLoaderDeps);
  	/** Sees each update before it is routed; false when the loader keeps it, to deliver later. */
  	accept(sessionId: string, update: Record<string, unknown>): boolean;
  	/** Removes and returns the completions still held for calls of a parent session. */
  	settle(parentSessionId: string): Record<string, unknown>[];
  	clear(): void;
  }
  ```

Behaviour (spec, Design §Routing 1–4):
- `accept`:
  - An update of a child whose load is pending is buffered (returns `false`).
  - An update of a loaded child restarts that child's quiet timer (returns `true`).
  - When `childOf` returns `undefined`, return `true`.
  - When `childOf` returns a promise, hold the update (returns `false`).
- When `childOf` resolves to a child:
  1. Add its id to `claimed`.
  2. `adopt`.
  3. `deliver` `{ sessionId: parent, update: { sessionUpdate: 'tool_call_update', toolCallId, subagent: { name,
     task } } }`.
  4. `load`.
  5. Then `deliver` `{ sessionId: child, update: { sessionUpdate: 'config_option_update', configOptions } }`.
  6. Then the buffered updates, in order.
  7. Mark the child loaded and start its quiet timer.
- When `childOf` resolves `undefined` or rejects, deliver the held update as it was.
- When `load` rejects: `log`, deliver the buffer, and deliver the held completion.
- When the quiet timer fires: call `stopped`. On `true`, deliver the held completion. On `false`, re-arm the timer.
- A completion is delivered at most once. `settle` removes it, and anything that resolves later skips a completion
  that is gone. `settle` also stops the parent's children's timers.

- [ ] **Step 1: Write the failing tests** with fake deps, `vi.useFakeTimers()`, and a `delivered` array:
  - `passes on updates that start no subagent`: `childOf` returns `undefined` → `accept` is `true`.
  - `makes the card, loads the child and routes its work before the call completes`:
    1. `childOf` resolves `{ sessionId: 'kid', name: 'Pinger', task: 'Say PONG' }`.
    2. Accept the completion; it returns `false`.
    3. Accept a `kid` chunk while the load is pending; it returns `false`.
    4. Resolve the load with `[model option]`.
    5. Expect `delivered`, in order: the `subagent` update, the `config_option_update`, then the `kid` chunk.
    6. The completion is not delivered yet.
  - `completes the call once the child stops`:
    1. After loading, advance 1500 ms with `stopped` → `false`. Expect no completion.
    2. Advance 1500 ms with `stopped` → `true`. Expect the completion delivered once.
  - `keeps the call open while the child works quietly in a long tool call` (Review Focus 5): `stopped` stays
    `false` across 5 quiet periods. Expect no completion.
  - `hands back held completions when the prompt ends, and ignores what resolves later` (Review Focus 1):
    1. Accept the completion while `childOf` is still pending.
    2. Expect `settle('p')` to return `[completion]`.
    3. Resolve `childOf`. Expect nothing delivered.
  - `releases the call when the child cannot be loaded` (Review Focus 4): the load rejects → the completion is
    delivered and `log` is called.
  - `leaves the call as it is when no child is found`: `childOf` resolves `undefined` → `delivered` equals
    `[{ sessionId: 'p', update: completion }]`.
- [ ] **Step 2:** Run `npx vitest run test/unit/native/subagentLoader.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `NativeSubagentLoader`.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(ahp): load an agent's own subagent and follow it under its call`.

### Task 5: Wire it into the native client, then verify

**Files:**
- Modify: `src/engine/acp/agentClient.ts`. This is additive only. Add
  `protected async loadSession(sessionId: string, cwd: string, mcpServers: CreateSessionOptions['mcpServers']): Promise<{ configOptions?: readonly AcpConfigOption[] }>`,
  which runs `requireConnection().request('session/load', { sessionId, cwd, mcpServers }, { timeoutMs: NEW_SESSION_TIMEOUT_MS })`.
- Modify: `src/engine/agentRuns/nativeClient.ts`:
  - Keep `opened: Map<string, { cwd; mcpServers }>`, filled by the create, resume and fork overrides.
  - Build `loader` when `nativeSubagentsOf(nativeAdapter)` is defined:
    - `deliver` routes through `this.updates.route` and then `super.handleNotification`;
    - `adopt` is `this.updates.adopt`;
    - `load` uses `opened.get(parent)` and `loadSession`.
  - In `handleNotification`, call `loader.accept` after `nativeToolUpdateOf` and before `route`.
  - Override `prompt`: `try { return await super.prompt(...) } finally { for (const u of loader.settle(sessionId))
    handlers.onUpdate?.(u) }`.
  - Override `cancel`: call `super.cancel` for the session and for each of `updates.childrenOf(session)`.
  - `closeSession` settles the session and drops it from `opened`.
  - `onDidChange` clears the loader.
- Modify: `CHANGELOG.md`. Under Unreleased add: "Antigravity's own subagents show as subagent cards in AHP sessions,
  with their live work, task, model and effort."
- Test: `test/unit/pathBoundary.test.ts` (existing).

- [ ] **Step 1:** Make the edits.
- [ ] **Step 2:** Run `npm run typecheck`, then `npx eslint` on the changed files. Expected: no errors.
- [ ] **Step 3:** Run `npx vitest run`. Expected: every test passes. `sidebarRelay.test.ts` is known to flake under
  load, so rerun it alone if it fails.
- [ ] **Step 4:** Run `npm run compile`. Expected: the build succeeds.
- [ ] **Step 5:** Commit `feat(ahp): follow Antigravity's own subagents in the native client`, staging only this
  plan's hunks.
- [ ] **Step 6: Live check (the user, after reinstalling the extension and restarting the hub).**
  1. In an Antigravity AHP chat, ask the agent to invoke a `research` subagent that reads `package.json` and messages
     back.
  2. Expect a card named after `Role`, with task, model and effort.
  3. Expect the child chat to show its tool calls live.
  4. Expect the card to finish when the child stops.
