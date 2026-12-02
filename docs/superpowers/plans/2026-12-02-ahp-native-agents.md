# AHP Native Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AHP sessions run Claude and Codex in their own processes with the CLI's default behaviour, while the chat-completions path stays byte-for-byte the same.

**Architecture:**
- Native profiles in `src/adapters/native/` wrap each registered adapter (base or extra account),
  replacing only its launch-and-session hooks.
- A new holder in `src/engine/agentRuns/nativeAgents.ts` owns one AHP process per agent.
- `RunService` and the run targets switch from `ChatService` to that holder, and stop importing
  anything from `src/engine/chat`.

**Tech Stack:** TypeScript (Node16, CommonJS), vitest, ACP over stdio.

**Spec:** `docs/superpowers/specs/2026-12-02-ahp-native-agents-design.md`

## Global Constraints

- **Frozen files.** The chat-completions path must not change in any way. Never edit:
  - `src/engine/chat/**`;
  - `src/adapters/claude.ts`, `src/adapters/codex.ts` and `src/adapters/codexHome.ts`;
  - `src/core/adapter.ts`, `src/core/accounts.ts` and `src/core/presets.ts`;
  - `src/engine/acp/**`;
  - the `/v1/chat/completions` code in `src/hosts/http`.

  In `src/composition/headless.ts`, only add the AHP wiring. The `ChatService` construction stays
  as it is.
- **No cross imports.**
  - AHP-path code (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`) imports nothing
    from `src/engine/chat` or `src/hosts/http/server.ts`.
  - Chat-completions code imports nothing from those AHP folders.
- **Shared code** only where it never needs to differ per path: `src/core/*` read-only helpers,
  `src/engine/acp`, `src/engine/mcp`, and the shared parts of `src/adapters/*`. When in doubt, copy.
- **Client neutrality** (`AGENTS.md`): no VS Code or Copilot names, conventions or prompt text in
  server code.
- **Home folders.** Everything stays under `~/.acp-hub`. AHP processes use the account folder they
  are given (`LaunchContext.storageDir`). Process records, logs and the process root go under
  `<storageDir>/ahp`.
- **Style.** Simple, obvious code; no clever abstractions. Copy small helpers instead of sharing
  them across the paths.
- **Commits** end with `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.
  Stage explicit paths only.

## Review Focus

- **Extra accounts.** An AHP run on an extra account (for example `claude-2`) must use that
  account's own folder and sign-in. Pinned in Task 2.
- **Both paths at once.** A chat-completions process and an AHP process of the same agent run
  side by side, and starting one must not kill or forget the other. Pinned in Task 3.
- **Long turns.** A turn that runs longer than the idle limit must not have its process stopped
  under it. Pinned in Task 3.
- **Turned-off agents.** An agent that is turned off, or has no native profile (Google), fails
  with a clear message, not a hang. Pinned in Task 4.
- **Bad `CODEX_CONFIG`.** A user `CODEX_CONFIG` that is not valid JSON fails with the same message
  as on the chat-completions path. Pinned in Task 2.

---

### Task 1: Freeze the chat-completions path in tests

**Files:**
- Create: `test/unit/chatPathFrozen.test.ts` (and its `__snapshots__` file)

**Interfaces:**
- Consumes: `claudeAdapter` (`src/adapters/claude.ts`), `codexAdapter` (`src/adapters/codex.ts`),
  `accountAdapter` and `namedAdapter` (`src/core/accounts.ts`).
- Produces: nothing for other tasks. This test must pass unchanged at the end of every task.

- [ ] **Step 1: Write the snapshot tests.** For each of `claudeAdapter`, `codexAdapter`,
  `namedAdapter(claudeAdapter, () => ({ id: 'claude', name: '' }))` and
  `accountAdapter(claudeAdapter, 'claude-2', () => ({ id: 'claude-2', name: 'Work' }))`, record:
  - `launch(ctx)`;
  - `mergeConfig(settings, env)`;
  - `sessionParams(input)`;
  - `defaultSessionMode`;
  - `disableBuiltInTools(settings)`.

  Use these inputs:
  - `ctx`: `{ entryPath: 'C:/agents/x/entry.js', installDir: 'C:/agents/x', storageDir: <temp dir>, settings: {}, workspaceFolder: 'C:/ws' }`.
  - `sessionParams` inputs:
    - `{ systemPromptAppend: 'S', replaceSystemPrompt: false, model: 'm', disableBuiltInTools: true, builtInTools: [], plugins: ['C:/p'], reportEachModelCall: true, ephemeral: false, settings: {}, isNewSession: true }`;
    - the same with `builtInTools: ['read', 'shell']`;
    - the same with `replaceSystemPrompt: true`.
  - `mergeConfig` environments:
    - `{ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', CLAUDE_CODE_X: '1', CODEX_CONFIG: '{"a":1}' }`;
    - the same with settings `{ toolSearch: 'on', maxContextWindow: true }`.

  Before snapshotting, replace the temp dir with `<storage>` and `process.execPath` with `<node>`.
  Use `expect(value).toMatchSnapshot()`.
- [ ] **Step 2: Run to record.** `npx vitest run test/unit/chatPathFrozen.test.ts` writes the
  snapshot file. Expected: PASS. Open the snapshot and check that it holds:
  - `settingSources: []` and `strictMcpConfig: true` for Claude;
  - `INITIAL_AGENT_MODE: 'agent-full-access'` and the disabled `features` for Codex.
- [ ] **Step 3: Commit** the test and its snapshot: `test: freeze the chat-completions launch and
  session settings`.

### Task 2: Native profiles

**Files:**
- Create: `src/adapters/native/claude.ts`, `src/adapters/native/codex.ts`,
  `src/adapters/native/index.ts`
- Test: `test/unit/native/profiles.test.ts`

**Interfaces:**
- Consumes:
  - `AgentAdapter`, `LaunchContext`, `LaunchSpec`, `SessionParamsInput` and `AgentSettings`
    (`src/core/adapter.ts`);
  - `typeIdOf` and `accountEnvironment` (`src/core/accounts.ts`);
  - `ensureCodexHome` (`src/adapters/codexHome.ts`);
  - `TOOL_SERVER_NAME` (where `claude.ts` imports it from);
  - `booleanSetting` (`src/adapters/settingValues.ts`).
- Produces:
  - `nativeAdapterOf(adapter: AgentAdapter): AgentAdapter | undefined`, from
    `src/adapters/native/index.ts`. It returns `undefined` unless `typeIdOf(adapter)` is `'claude'`
    or `'codex'`.

- [ ] **Step 1: Write the failing tests** in `test/unit/native/profiles.test.ts`. Use the same
  `ctx` as Task 1.

  **Claude, from `nativeAdapterOf(claudeAdapter)`:**
  - `sessionParams(...)._meta.claudeCode.options` equals
    `{ allowedTools: ['mcp__hub__*'], settingSources: ['user', 'project', 'local'], model: 'm', plugins: [{ type: 'local', path: 'C:/p' }], thinking: { type: 'adaptive', display: 'summarized' } }`.
  - It has no `tools` and no `strictMcpConfig`, and `_meta.disableBuiltInTools` is `undefined`.
  - `systemPromptAppend: 'S'` gives `_meta.systemPrompt` equal to `{ append: 'S' }`.
    `replaceSystemPrompt: true` is ignored.
  - `ephemeral: true` gives `persistSession: false` and no `thinking`.
  - `reportEachModelCall: true` gives `claudeCode.emitRawSDKMessages` equal to
    `[{ type: 'assistant' }]`.
  - `launch(ctx).env` has no `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, and `CLAUDE_AGENT_LOGS` is
    `<storage>/ahp/logs`.
  - `mergeConfig({}, { ANTHROPIC_API_KEY: 'k' })` drops the key and sets `MCP_TOOL_TIMEOUT` and
    `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` to `String(24 * 60 * 60_000)`. Values the user already
    set are kept.
  - `defaultSessionMode` is `undefined`, and `disableBuiltInTools({})` is `false`.

  **Codex, from `nativeAdapterOf(codexAdapter)`:**
  - `launch(ctx).env` has `CODEX_HOME` equal to `ensureCodexHome(<storage>)` and
    `DISABLE_MCP_CONFIG_FILTERING: 'true'`, and no `INITIAL_AGENT_MODE`.
  - `mergeConfig({}, { CODEX_CONFIG: '{"a":1}', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_X: '1' })`
    gives `CODEX_CONFIG` equal to `'{"a":1,"model_reasoning_summary":"concise"}'`. That means no
    `features`, `agents`, `tools` or `web_search` keys. All four variables are dropped.
  - `mergeConfig({}, { CODEX_CONFIG: 'nope' })` throws the same message as `codexAdapter.mergeConfig`
    does for that input.
  - `sessionParams` for a new session with an append gives
    `{ systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'S' }] } }`. Otherwise it
    gives `{}`.
  - `defaultSessionMode` is `undefined`.

  **Accounts and the rest:**
  - For `accountAdapter(claudeAdapter, 'claude-2', ...)`, the native `launch(ctx).env` holds
    `CLAUDE_CONFIG_DIR` equal to `<storage>/claude-config`. `id` stays `'claude-2'`, and
    `displayName` stays live: change the record's name and it follows.
  - `nativeAdapterOf(googleAdapter)` is `undefined`.
  - The Task 1 snapshots still pass.
- [ ] **Step 2: Run to fail.** `npx vitest run test/unit/native/profiles.test.ts`. Expected: FAIL,
  module not found.
- [ ] **Step 3: Implement.**
  - **`native/claude.ts`** exports `claudeNativeHooks: Pick<AgentAdapter, 'launch' | 'mergeConfig' | 'sessionParams'>`.
    - Keep the key-variable list and the 24-hour timeout as local copies.
    - Leave out the tool-search setting.
  - **`native/codex.ts`** exports `codexNativeHooks` with the same `Pick`. It holds local copies
    of:
    - the key list;
    - the env-cleaning loop from `codex.ts mergeConfig`;
    - `readUserConfig` (the same messages).
  - **`native/index.ts`** builds the copy:
    - `Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(adapter), launch, mergeConfig, sessionParams, defaultSessionMode: { value: undefined }, disableBuiltInTools: { value: () => false } })`,
      so live name getters stay live.
    - Its `launch` adds `accountEnvironment(adapter, ctx.storageDir)` to the env, and puts
      `adapter.accounts.inheritedCredentials` that aren't in that env into `unsetEnv`. This is a
      local copy of what `withAccountEnvironment` in `core/accounts.ts` does.
- [ ] **Step 4: Run to pass.** Run `npx vitest run test/unit/native test/unit/chatPathFrozen.test.ts`
  (expected: PASS). Then run `npm run typecheck` and `npm run lint` (expected: 0).
- [ ] **Step 5: Commit** `feat(native): Claude and Codex profiles with CLI defaults`.

### Task 3: The AHP agent holder

**Files:**
- Create: `src/engine/agentRuns/nativeAgents.ts`, `src/engine/agentRuns/agentApi.ts`
- Test: `test/unit/agentRuns/nativeAgents.test.ts`

**Interfaces:**
- Consumes:
  - `nativeAdapterOf` (Task 2);
  - `AgentClient`, `AgentClientDeps` and `AdapterNotInstalledError`
    (`src/engine/acp/agentClient.ts`);
  - `AgentAdapter`, `AgentSettings` and `LaunchContext`;
  - `Log`.
- Produces:
  - In `agentApi.ts`: `export type AgentApi`, a copy of the `Pick<AgentClient, …>` in
    `src/engine/chat/types.ts`. Also
    `export function bridgeServer(endpoint: BridgeEndpoint): AcpMcpHttpServer`, a copy of
    `engine/chat/warmSession.ts`, and `export function openingPromptOf(sections)`, a copy of
    `engine/chat/promptSections.ts`, plus the `BridgeEndpoint` and `ToolBridge` types it needs,
    copied.
  - In `nativeAgents.ts`:
    ```ts
    export interface RunAgent {
      readonly adapter: AgentAdapter;               // the native copy
      readonly enabled: boolean;
      readonly settings: AgentSettings | undefined; // as last resolved
      client(): Promise<AgentApi>;
      retain(): () => void;                         // keeps the process up until the returned release is called
    }
    export interface NativeAgentsDeps {
      adapterOf(id: string): AgentAdapter | undefined;
      isEnabled(adapter: AgentAdapter): boolean;
      resolveLaunch(adapter: AgentAdapter): Promise<LaunchContext | undefined>;
      readonly log: Log;
      readonly clientVersion?: string;
      readonly idleMs?: number;   // NATIVE_IDLE_MS = 5 * 60_000 when absent
      createClient?(adapter: AgentAdapter, ctx: LaunchContext, deps: AgentClientDeps): AgentApi;
    }
    export class NativeAgents {
      constructor(deps: NativeAgentsDeps);
      agentOf(id: string): RunAgent | undefined; // undefined: unknown id or no native profile
      dispose(): Promise<void>;                   // stops every process
    }
    ```

- [ ] **Step 1: Write the failing tests.** Use `createClient` to record calls and return a fake
  `AgentApi` with a `dispose` spy.
  - `agentOf('google')` is `undefined`, and so is an unknown id. `agentOf('claude')` returns the
    same object every time.
  - `client()` with `resolveLaunch` giving `undefined` rejects with `AdapterNotInstalledError`.
  - Two `client()` calls create one client. It's created with:
    - the native adapter (its `defaultSessionMode` is `undefined`);
    - a context whose `workspaceFolder` is `<storage>/ahp/workspace`, which exists afterwards;
    - deps whose `storageDir` is `<storage>/ahp`.
  - **Idle stop.** With `idleMs: 50` and fake timers:
    - after `const release = agent.retain(); release();` and 50 ms, the client is disposed, and
      the next `client()` creates a new one;
    - while a retain is held, no time passes that disposes it (this is the long-turn case).
  - `enabled` follows `isEnabled` at each read.
  - `dispose()` disposes every created client.
- [ ] **Step 2: Run to fail.** `npx vitest run test/unit/agentRuns/nativeAgents.test.ts`.
  Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Use one small class per agent with a retain counter and one
  `setTimeout` that starts when the counter reaches 0. If the client reports that it exited, the
  next `client()` starts a new one. The `settings` returned are those of the last resolved launch
  context.
- [ ] **Step 4: Run to pass.** Run the test, then typecheck and lint, all expected clean.
- [ ] **Step 5: Commit** `feat(runs): AHP agent processes of their own`.

### Task 4: Runs on AHP processes

**Files:**
- Modify: `src/engine/agentRuns/RunService.ts`, `src/engine/agentRuns/targets.ts`,
  `src/engine/agentRuns/SubagentService.ts` (only if it reads `RunTarget.service`),
  `src/composition/headless.ts` (wiring only)
- Test: the existing `test/unit/engine/runService.test.ts` (and the other tests that build a
  `RunTarget`), plus `test/unit/agentRuns/targets.test.ts` (create if missing)

**Interfaces:**
- Consumes: `NativeAgents`, `RunAgent`, `AgentApi`, `bridgeServer` and `openingPromptOf`
  (Task 3); `acpModelValue`, `findModelOption` and `findEffortOption` from `src/core/models.ts`.
- Produces:
  - `RunTarget` is now `{ readonly agent: RunAgent; readonly agentModel: string; readonly key: string }`.
  - `RunTargetSource.serviceOf` is replaced by `agentOf(agentId: string): RunAgent | undefined`.
  - `headless.ts` returns `nativeAgents: NativeAgents` and disposes it in `close`.

- [ ] **Step 1: Update and write the tests.**
  - Replace fake `ChatService` targets with fake `RunAgent`s.
  - New assertions:
    - `createSession` gets `builtInTools: undefined`, and every client tool is offered, including
      an `execute` one. Hub tools still win name clashes.
    - The `preset` of the input isn't checked: `'nope'` opens fine.
    - `retain` is called once when a run opens; its release is called once when the run closes.
    - A disabled agent fails with the existing "turned off or has no account" message.
    - In `targets.test.ts`, `resolveRunTarget` for a model of an agent whose `agentOf` is
      `undefined` returns `{ error: 'Unknown agent "google" in model "google/x".' }`.
- [ ] **Step 2: Run to fail.** `npx vitest run test/unit/engine/runService.test.ts test/unit/agentRuns`.
  Expected: FAIL on the new assertions.
- [ ] **Step 3: Implement.**
  - **`RunService`:**
    - remove the preset lookup (`enabledGroupsOf` and `clientToolsFor`) from `create`;
    - read `adapter` and `settings` from `target.agent`;
    - call `retain` on open and release in `close`;
    - drop `touch`;
    - switch the imports to the Task 3 copies and `core/models`.
  - **`options()`** keeps its output as it is, for the dormant `/v1/runs` route.
  - **`targets.ts`:** `serviceOf` becomes `agentOf`, and `acpModelValue` comes from `core/models`.
  - **`headless.ts`:**
    - build `new NativeAgents({ adapterOf: id => services.get(id)?.adapter, isEnabled: adapter => isServing(adapter, host.settings), resolveLaunch, log })`;
    - pass `agentOf: id => nativeAgents.agentOf(id)` to the targets;
    - the `models` filter uses `nativeAgents.agentOf(owner.key)?.enabled`;
    - `close` awaits `nativeAgents.dispose()`.
- [ ] **Step 4: Run to pass.**
  - Run `npx vitest run test/unit/engine test/unit/agentRuns test/unit/ahp test/unit/chatPathFrozen.test.ts`,
    then typecheck and lint.
  - Then the full `npx vitest run`. Known flakes, to rerun once:
    - `sidebarRelay.test.ts`;
    - `migrations/server/2026-11-29-account-folders.test.ts`;
    - `googleCli.test.ts` AgyInstaller;
    - `subagents.test.ts` "stopping the parent's turn".
- [ ] **Step 5: Commit** `feat(runs): run on AHP processes, not the chat-completions ones`.

### Task 5: AHP host: no presets, full shell cards

**Files:**
- Modify: `src/hosts/ahp/sessions.ts`, `src/hosts/ahp/turnFlow.ts`, `src/hosts/ahp/turns.ts`
- Test: `test/unit/ahp/sessions.test.ts`, `test/unit/ahp/turns.test.ts`

**Interfaces:**
- Consumes: `RunService.options()` (unchanged).
- Produces: the session config schema has no `preset` property. `turnFlow` passes `preset: ''`.

- [ ] **Step 1: Write the failing tests.**
  - **sessions:** the config schema for `claude` has no `preset` key, and a client config with
    `preset: 'x'` is accepted and ignored.
  - **turns:** a shell call shows the command whose input arrives late.
    - An agent `tool_call` with `kind: 'execute'` and `rawInput: {}` first, then a
      `tool_call_update` with `rawInput: { command: 'echo hi' }`, emits a
      `chat/toolCallContentChanged` or `chat/toolCallReady` whose `toolInput` is
      `JSON.stringify({ command: 'echo hi' })`.
    - No emitted `toolInput` after the update equals `'{}'`.
- [ ] **Step 2: Run to fail.** `npx vitest run test/unit/ahp/sessions.test.ts test/unit/ahp/turns.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **`sessionConfigOf`:** drop the preset property, its validation and its value.
  - **`turns.ts`:** when an agent call (not client-owned) was readied with empty input and a later
    update carries a non-empty `rawInput`, emit `chat/toolCallReady` again with that input. Check
    `node_modules/@microsoft/agent-host-protocol` for whether a second `toolCallReady` is allowed;
    if it isn't, delay the first `toolCallReady` of an `execute` call until its input is non-empty
    or it completes.
- [ ] **Step 4: Run to pass.** Run `npx vitest run test/unit/ahp`, then typecheck and lint.
- [ ] **Step 5: Commit** `fix(ahp): drop presets and show the shell command`.

### Task 6: Path boundary test

**Files:**
- Create: `test/unit/pathBoundary.test.ts`

**Interfaces:**
- Consumes: the folder lists from the Global Constraints.
- Produces: nothing.

- [ ] **Step 1: Write the test.** Read every `.ts` file under each folder and collect its relative
  `import … from '…'` specifiers, resolved to repo paths.
  - Files in `src/hosts/ahp`, `src/engine/agentRuns` and `src/adapters/native` resolve to nothing
    under `src/engine/chat/` and not to `src/hosts/http/server.ts`.
  - Files in `src/engine/chat`, `src/hosts/http/server.ts` and `src/hosts/http/providerRoute.ts`
    resolve to nothing under `src/hosts/ahp/`, `src/engine/agentRuns/` or `src/adapters/native/`.
- [ ] **Step 2: Run it.** `npx vitest run test/unit/pathBoundary.test.ts`.
  - Expected: PASS.
  - If it fails, move the offending AHP-side import to a Task 3 copy or a `src/core` helper. Never
    edit a frozen file to fix it.
- [ ] **Step 3: Update `AGENTS.md`.** Under "Two paths, kept apart", add one line naming the AHP
  folders (`src/hosts/ahp`, `src/engine/agentRuns`, `src/adapters/native`) and the test that
  guards them.
- [ ] **Step 4: Commit** `test: keep the chat-completions and AHP paths apart`.

### Task 7: Live check (controller, with the user)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-02-ahp-native-agents-design.md` (a "Live check"
  section)

- [ ] **Step 1: Build and install.** Run `npm run package:native`, install it into the test env
  (`C:\Users\cnmid\AppData\Local\Temp\hub-e2e5-5e764f`), and reload the test window.
  - The test workspace keeps `AGENTS.md` ("end with MANGO") and `CLAUDE.md` ("end with PINEAPPLE").
  - Delete `CLAUDE.md` before the Claude check, so Claude falls back to `AGENTS.md`.
- [ ] **Step 2: The user runs the checks.** Evidence is a screenshot or the server log.
  1. **Claude:** "read a file, run `echo hi`, then edit a file". Expect:
     - a terminal card showing `echo hi`;
     - an approval;
     - the edit pill, with Keep/Undo;
     - a reply ending in MANGO.
  2. **Codex:** the same prompt. Expect its own shell, an approval, and a reply ending in MANGO.
  3. **Child chat:** a Claude `task` with a Codex child shows the subagent pill, and the child
     chat opens to the side.
  4. **Reload:** reloading the window keeps history.
  5. **Chat-completions path:** a Copilot turn through it behaves as before, and its log shows
     `settingSources` unchanged.
- [ ] **Step 3: Record and commit.** Write the results into the design doc and commit
  `docs: AHP native agents live check`.
