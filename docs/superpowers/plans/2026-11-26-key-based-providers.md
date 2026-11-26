# Key-based Providers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a second kind of provider to ACP Hub: a key-based HTTP model API (OpenCode Go and OpenRouter first). Its models are published next to the agents' models, and its chat requests are forwarded through a stateless pass-through.

**Architecture:** A new `ProviderAdapter` contract (`src/core/provider.ts`) has one adapter file per type under `src/adapters/providers/` and data in `registry/providers.json`.
- **Configured providers.** Records in `config.json` with keys in `secrets.json`, read by a `ProviderDirectory`.
- **Models and forwarding.** A `ProviderCatalog` lists the models. Pure request and stream transforms live in `src/engine/providers/`. The HTTP forwarding lives in `src/hosts/http/providerRoute.ts`, and the server branches into it before any agent-path code.
- **Dashboard.** A `ProviderControl` feeds new `providers` fields of `ControlState`.
- **Extension.** It registers one picker group per provider.

`AgentAdapter`, `ChatService`, `ControlService` behaviour and the ACP engine are not changed.

**Tech Stack:** TypeScript, Node `http`, global `fetch`, vitest, esbuild.

**Spec:** `docs/superpowers/specs/2026-11-26-key-based-providers-design.md`. Read it before any task. This plan argues from it.

## Global Constraints

- **Client-neutral server.** `src/main`, `src/composition`, `src/engine`, `src/adapters` (including `src/adapters/providers`), `src/hosts/http` and the `src/core` they import must never name VS Code, Copilot, or any client. Client work goes only in `src/hosts/vscode` and `src/extension.ts`.
- **No agent behaviour changes.** Every existing test must pass unchanged. Only `test/unit/support/boundaries.ts`, `test/unit/boundaries.test.ts` and `test/unit/noAgentBranching.test.ts` gain lines, and nothing in them is removed.
- **Keys stay in `secrets.json`.** A key never appears in `config.json`, `state.json`, logs, request dumps, `ControlState` or error messages.
- **Model ids** are `<providerId>/<model>`, split at the first `/` (`splitModelId`). Provider ids look like `<idPrefix>-<slug(label)>`.
- **Labels** have 1–20 characters: letters, digits, spaces and hyphens, with at least one letter or digit. The slug is the label lowercased, with runs of spaces and hyphens joined into one `-`.
- **Base URLs.** The OpenCode Go default is `https://opencode.ai/inference/go/v1`. The OpenRouter default is `https://openrouter.ai/api/v1`. Chat requests go to `${baseUrl}/chat/completions`.
- **Default metadata.** The context window defaults to `128000` and the max output to `16384`. `defaultEffort` is `medium` when offered, else the first effort. Each effort label is its value capitalised, with an empty description.
- **Upstream headers.**
  - The hub always sets `Authorization: Bearer <key>`, `Content-Type: application/json`, `Accept` (`text/event-stream` when streaming, else `application/json`) and `User-Agent: acp-hub/<VERSION>`. Then the adapter's headers, then the provider's extra headers.
  - Extra headers may not set `authorization`, `content-type`, `host` or `content-length`, in any case.
  - No client header is forwarded.
- **No `n` refusal** on the provider path, and no agent-path parsing. The body passes through except for the changes the spec lists.
- Pure provider transforms in `src/engine/providers/` import no `node:http`.
- **Test commands:** `npx vitest run <file>`, `npm run typecheck`, `npm run lint`, `npm test`.

## Review Focus

1. **SSE split across reads.** An upstream event can arrive cut across TCP chunks, or several events can arrive in one chunk, or lines can end in `\r\n`. The reader buffers by line, and each event reaches the client whole and in order. Tested in Task 6.
2. **The client leaves mid-stream.** The upstream fetch is aborted, nothing throws, and no usage is recorded from a partial reply. Tested in Task 7.
3. **A provider's model list hangs or errors.** `GET /v1/models` still answers the agents' models within the list timeout. A provider with a saved list keeps serving it. Tested in Task 5 (catalog) and Task 8 (route).
4. **An upstream error echoes the key.** Some APIs repeat the `Authorization` value in their error text. Every message the hub sends or logs has the key replaced by `***`. Tested in Task 7.
5. **Extra-header injection.** A header name or value containing CR or LF, or a reserved name in any case (`AUTHORIZATION`), is refused when saved and ignored when sent. Tested in Task 4 (records) and Task 6 (headers).

---

## File Structure

| File | Responsibility |
| --- | --- |
| `src/core/provider.ts` (create) | `ProviderAdapter` contract and its types; `openAiUsageOf` default usage mapping; `effortWiresOf` helper |
| `registry/providers.json` (create) | Data for each provider type |
| `src/core/providers.ts` (create) | Pairs registry entries with adapters: `PROVIDER_ADAPTERS`, `findProviderAdapter` |
| `src/adapters/providers/opencodeGo.ts` (create) | OpenCode Go adapter |
| `src/adapters/providers/openRouter.ts` (create) | OpenRouter adapter |
| `src/core/providerRecords.ts` (create) | Reading and validating `acpHub.providers` records, ids and labels |
| `src/engine/providers/directory.ts` (create) | `ProviderDirectory`: configured providers, their enabled switch, keys and call context |
| `src/engine/providers/catalog.ts` (create) | `ProviderCatalog`: saved and fresh model lists, `ModelWire` mapping, timeouts |
| `src/engine/providers/requestBody.ts` (create) | Pure transforms: upstream body, conversation id, upstream headers, key redaction |
| `src/engine/providers/sse.ts` (create) | Pure SSE line reader and chunk rewrite (model rewrite, usage capture) |
| `src/engine/providers/runtime.ts` (create) | `ProviderRuntime` type the HTTP host consumes |
| `src/engine/providers/control.ts` (create) | `ProviderControl`: dashboard operations, key checks, meters |
| `src/hosts/http/providerRoute.ts` (create) | HTTP forwarding of one chat request, streamed or not |
| `src/hosts/http/server.ts` (modify) | Branch to providers in `complete`; provider models in `/v1/models` and `/v1/models/<id>`; refresh |
| `src/hosts/http/modelsSurface.ts` (modify) | Models page entries for providers |
| `src/composition/headless.ts` (modify) | Builds the runtime and control; usage history includes providers |
| `src/main/server.ts` (modify) | Passes the provider control to the page |
| `src/ui/messages.ts`, `src/ui/controlPage.ts`, `src/ui/render.ts`, `src/ui/page.ts` (modify) | Provider state, actions and Providers section |
| `src/hosts/vscode/requestMapping.ts`, `serverClient.ts`, `serverProvider.ts`, `src/sidebar/agentChanges.ts`, `src/extension.ts` (modify) | Extension: provider picker groups and body |
| `test/unit/engine/serverHarness.ts` (modify) | Optional `providers` option |

---

### Task 1: Provider contract, registry and boundaries

**Files:**
- Create: `src/core/provider.ts`, `registry/providers.json`, `src/core/providers.ts`
- Modify: `test/unit/support/boundaries.ts`, `test/unit/boundaries.test.ts`, `test/unit/noAgentBranching.test.ts`
- Test: `test/unit/providers/contract.test.ts`

**Interfaces:**
- Produces, all in `src/core/provider.ts`:
  - The spec's types, verbatim: `ProviderAdapter`, `ProviderCall`, `ProviderTurn`, `ProviderModel`, `KeyCheck`, `ProviderError`.
  - `interface ProviderTypeEntry { type: string; idPrefix: string; displayName: string; defaultBaseUrl: string; keyPrefix?: string; keyHelpUrl?: string }`.
  - `openAiUsageOf(usage: unknown): AcpTokenUsage | undefined`.
  - `effortWiresOf(efforts: readonly string[]): EffortWire[]`.
  - `defaultEffortOf(efforts: readonly string[]): string | undefined`.
  - `DEFAULT_CONTEXT_WINDOW = 128_000` and `DEFAULT_MAX_OUTPUT = 16_384`.
  - `class ProviderHttpError extends Error { constructor(readonly status: number, message: string) }`. Adapters throw it for a non-2xx answer.
- Produces in `src/core/providers.ts`: `PROVIDER_REGISTRY: ProviderTypeEntry[]`, `PROVIDER_ADAPTERS: ProviderAdapter[]` and `findProviderAdapter(type: string): ProviderAdapter | undefined`. Adapters are built as `{ ...entry, ...behaviour }`, the way `src/core/agents.ts` pairs agents, and an entry without an adapter throws.

- [ ] **Step 1: Write the failing tests**

```ts
// test/unit/providers/contract.test.ts
it('maps OpenAI usage, taking cached and cache-write tokens out of input', () => {
  expect(openAiUsageOf({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 5 } }))
    .toEqual({ inputTokens: 60, cachedReadTokens: 30, cachedWriteTokens: 10, outputTokens: 20, totalTokens: 120, reasoningOutputTokens: 5 });
});
it('never gives negative input', () => { expect(openAiUsageOf({ prompt_tokens: 5, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 9 } })?.inputTokens).toBe(0); });
it('answers undefined for a reply without usage numbers', () => { expect(openAiUsageOf(undefined)).toBeUndefined(); expect(openAiUsageOf({})).toBeUndefined(); });
it('labels efforts by their capitalised value', () => { expect(effortWiresOf(['low', 'xhigh'])).toEqual([{ value: 'low', label: 'Low', description: '' }, { value: 'xhigh', label: 'Xhigh', description: '' }]); });
it('defaults to medium when offered, else the first', () => { expect(defaultEffortOf(['low', 'medium'])).toBe('medium'); expect(defaultEffortOf(['high'])).toBe('high'); expect(defaultEffortOf([])).toBeUndefined(); });
it('pairs every registry entry with an adapter and has unique types and prefixes', () => {
  expect(PROVIDER_ADAPTERS.map(a => a.type).sort()).toEqual(['opencode-go', 'openrouter']);
  expect(new Set(PROVIDER_ADAPTERS.map(a => a.idPrefix)).size).toBe(PROVIDER_ADAPTERS.length);
});
```

- [ ] **Step 2: Add the guards**
  - `boundaries.ts`: add `'provider'` to `allowedAdapterCoreImports`.
  - `boundaries.test.ts`: `adapters()` also lists `src/adapters/providers/*.ts`.
  - `noAgentBranching.test.ts`: add `const PROVIDER_LITERAL = /['"`](opencode-go|openrouter|opencode)['"`]/;` and assert it does not match in the same three folders. `src/core/providers.ts` imports adapters by path only, so it stays clean.

- [ ] **Step 3: Run the tests to see them fail.** Run `npx vitest run test/unit/providers/contract.test.ts`. Expected: FAIL, the module is not found.

- [ ] **Step 4: Implement the three files.** `registry/providers.json` is `{ "providers": [ … ] }` with:
  - `opencode-go`: `idPrefix` `opencode`, `displayName` "OpenCode Go", base URL `https://opencode.ai/inference/go/v1`, `keyHelpUrl` `https://opencode.ai/console`.
  - `openrouter`: `idPrefix` `openrouter`, `displayName` "OpenRouter", base URL `https://openrouter.ai/api/v1`, `keyPrefix` `sk-or-`, `keyHelpUrl` `https://openrouter.ai/keys`.

  `src/core/providers.ts` imports the two adapter behaviours from Tasks 2 and 3. Until they exist, stub them as `{ listModels: async () => [] }` in those files so the pairing test runs. Tasks 2 and 3 replace the stubs.

- [ ] **Step 5: Run the tests.** Run `npx vitest run test/unit/providers/contract.test.ts test/unit/boundaries.test.ts test/unit/noAgentBranching.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit** with `feat(providers): provider contract and registry`.

### Task 2: OpenCode Go adapter

**Files:**
- Create: `src/adapters/providers/opencodeGo.ts`
- Test: `test/unit/adapters/providers/opencodeGo.test.ts`, `test/fixtures/providers/opencode-models.json` (one chat model with full fields, one with only OpenAI fields, one `type: "embedding"`, one `type: "decision"`), `test/fixtures/providers/opencode-usage.json`

**Interfaces:**
- Consumes: Task 1 types.
- Produces: `export const openCodeGoBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry>`, consumed by `src/core/providers.ts`.

- [ ] **Step 1: Write the failing tests.** Use a `fetch` stub that records the URL and headers and answers the fixture.

```ts
it('lists chat models only, with limits, tools, images and efforts', async () => {
  const models = await adapter.listModels(call(fixture('opencode-models.json')), signal);
  expect(models.map(m => m.id)).toEqual(['glm-5.3', 'bare-model']);
  expect(models[0]).toMatchObject({ name: 'GLM-5.3', contextWindow: 200000, maxOutputTokens: 32000, toolCalling: true, imageInput: true, efforts: ['low', 'medium', 'high'], family: 'glm' });
  expect(models[1]).toMatchObject({ name: 'bare-model', contextWindow: undefined, toolCalling: true, imageInput: false, efforts: [] });
});
it('asks {baseUrl}/models with the key', async () => { /* expect url 'https://x/v1/models', header authorization 'Bearer k' */ });
it('sends x-opencode-session from the conversation id', () => { expect(adapter.requestHeaders!({ conversationId: 'c1', model: 'm' })).toEqual({ 'x-opencode-session': 'c1' }); });
it('maps the usage meters to 5-hour, Weekly and Monthly', async () => {
  const reading = await adapter.readMeters!(call(fixture('opencode-usage.json')), signal);
  expect(reading?.windows.map(w => [w.label, w.usedPercent])).toEqual([['5-hour', 30], ['Weekly', 100], ['Monthly', 50]]);
  expect(reading?.windows[0].resets).toBeTypeOf('string');
});
it('keeps the EntitlementError message on a 403', () => {
  expect(adapter.mapError!(403, { type: 'error', error: { type: 'EntitlementError', message: 'OpenCode Go subscription required.' } }))
    .toEqual({ status: 403, message: 'OpenCode Go subscription required.', type: 'invalid_request_error', code: 'entitlement' });
});
```

Notes for the tests:
- A model with no `type` counts as chat, and so does `bare-model`.
- For tools on a bare model, `toolCalling` is `true` when `capabilities` is absent: a listing without capabilities is assumed to carry tools, because Go is built for coding agents.
- For the meters, `rate-limited` with any percent shows 100.

- [ ] **Step 2: Run the tests to see them fail.** Run `npx vitest run test/unit/adapters/providers/opencodeGo.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `openCodeGoBehaviour`.** It has no `checkKey`, so the default `listModels` call is used. `resets` is the ISO string formatted with `toLocaleString()`. A failed fetch (`!ok`) throws `ProviderHttpError(status, message)`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): OpenCode Go adapter`.

### Task 3: OpenRouter adapter

**Files:**
- Create: `src/adapters/providers/openRouter.ts`
- Test: `test/unit/adapters/providers/openRouter.test.ts`, `test/fixtures/providers/openrouter-models.json` (a text model with `tools`, `reasoning` and image input; a text model with neither; an image-output-only model)

**Interfaces:**
- Produces: `export const openRouterBehaviour: Omit<ProviderAdapter, keyof ProviderTypeEntry>`.

- [ ] **Step 1: Write the failing tests.**

```ts
it('lists text-output models with context, max output, tools, images and efforts', async () => {
  const models = await adapter.listModels(call(fixture('openrouter-models.json')), signal);
  expect(models.map(m => m.id)).toEqual(['anthropic/claude-x', 'meta/llama-y']);
  expect(models[0]).toMatchObject({ contextWindow: 200000, maxOutputTokens: 64000, toolCalling: true, imageInput: true, efforts: ['low', 'medium', 'high'] });
  expect(models[1]).toMatchObject({ toolCalling: false, imageInput: false, efforts: [] });
});
it('checks the key against /key, not the public model list', async () => { /* 200 -> { ok: true }; 401 -> { ok: false, rejected: true }; network error -> { ok: false, rejected: false } */ });
it('moves reasoning_effort into reasoning.effort unless the body has reasoning', () => {
  expect(adapter.prepareBody!({ model: 'm', reasoning_effort: 'high' }, turn)).toEqual({ model: 'm', reasoning: { effort: 'high' } });
  expect(adapter.prepareBody!({ model: 'm', reasoning_effort: 'high', reasoning: { max_tokens: 9 } }, turn)).toEqual({ model: 'm', reasoning_effort: 'high', reasoning: { max_tokens: 9 } });
});
it('sends the attribution title', () => { expect(adapter.requestHeaders!(turn)).toMatchObject({ 'X-Title': 'ACP Hub' }); });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.** Before you code `requestHeaders`, check OpenRouter's current API docs for a per-conversation session header. If one is documented, add it from `turn.conversationId` and add a test for it. If not, send only `X-Title`. Write what you found in the commit message.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): OpenRouter adapter`.

### Task 4: Provider records

**Files:**
- Create: `src/core/providerRecords.ts`
- Test: `test/unit/providers/records.test.ts`

**Interfaces:**
- Consumes: `ConfigReader` from `src/core/settings`, and `findProviderAdapter` from Task 1.
- Produces:
  - `interface ProviderRecord { id: string; type: string; label: string; baseUrl?: string; headers?: Record<string, string> }`;
  - `PROVIDERS_KEY = 'providers'`;
  - `providerIdOf(idPrefix: string, label: string): string`;
  - `validateProviderLabel(label: string, takenIds: ReadonlySet<string>, idPrefix: string): string | undefined`, which returns the reason or undefined;
  - `validateHeaders(headers: Record<string, string>): string | undefined`;
  - `validateBaseUrl(url: string): string | undefined`, which accepts only `http:` and `https:`;
  - `readProviders(config: ConfigReader, warn?: (m: string) => void): ProviderRecord[]`.

- [ ] **Step 1: Write the failing tests.**

```ts
it('builds the id from prefix and slug', () => { expect(providerIdOf('opencode', '  My  Work-- Key ')).toBe('opencode-my-work-key'); });
it('refuses bad labels and taken ids', () => {
  expect(validateProviderLabel('', new Set(), 'opencode')).toMatch(/1 to 20/);
  expect(validateProviderLabel('a'.repeat(21), new Set(), 'opencode')).toMatch(/1 to 20/);
  expect(validateProviderLabel('wörk', new Set(), 'opencode')).toMatch(/letters, digits/);
  expect(validateProviderLabel('Work', new Set(['opencode-work']), 'opencode')).toMatch(/already/);
  expect(validateProviderLabel('Work', new Set(['claude', 'claude-work']), 'opencode')).toBeUndefined();
});
it('refuses reserved, CR/LF and malformed headers', () => {
  expect(validateHeaders({ AUTHORIZATION: 'x' })).toMatch(/reserved/);
  expect(validateHeaders({ 'X-A': 'a\r\nb' })).toMatch(/line break/);
  expect(validateHeaders({ 'bad name': 'v' })).toMatch(/name/);
  expect(validateHeaders({ 'X-Org': 'acme' })).toBeUndefined();
});
it('reads records defensively', () => {
  const warns: string[] = [];
  const records = readProviders(configOf({ providers: [
    { id: 'opencode-work', type: 'opencode-go', label: 'work' },
    { id: 'opencode-work', type: 'opencode-go', label: 'work' },          // duplicate
    { id: 'openrouter-x', type: 'opencode-go', label: 'x' },             // prefix does not match type
    { id: 'zz-a', type: 'nope', label: 'a' },                            // unknown type
    'junk',
  ] }), m => warns.push(m));
  expect(records.map(r => r.id)).toEqual(['opencode-work']);
  expect(warns).toHaveLength(4);
});
it('drops stored headers that fail validation, keeping the record', () => { /* record with headers { authorization: 'x' } -> headers undefined, one warning */ });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.** Header names must match `/^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/`. The reserved names are `authorization`, `content-type`, `host` and `content-length`. The id must equal `providerIdOf(adapter.idPrefix, label)` and match `/^[a-z0-9]+(-[a-z0-9]+)*$/`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): provider records`.

### Task 5: Directory and catalog

**Files:**
- Create: `src/engine/providers/directory.ts`, `src/engine/providers/catalog.ts`
- Test: `test/unit/providers/catalog.test.ts`

**Interfaces:**
- Consumes:
  - Tasks 1 and 4.
  - `SecretStore`, `StateStore` and `ConfigReader` from `src/engine/ports/state`.
  - `settingKey` from `src/core/settings`.
  - `modelsStateKey` and `ModelEntry` from `src/core/modelInfo`.
  - `ModelNames`.
  - `MODEL_VERSION` and `EFFORT_TITLE` from `src/core/models`.
  - `ModelWire` from `src/hosts/http/wire`. It is a types-only file that engine code already reaches through `core/modelInfo`.
- Produces:

```ts
export interface ConfiguredProvider { readonly id: string; readonly record: ProviderRecord; readonly adapter: ProviderAdapter; readonly displayName: string; readonly baseUrl: string; readonly headers: Record<string, string>; }
export class ProviderDirectory {
  constructor(deps: { settings: ConfigReader; secrets: SecretStore; adapters?: readonly ProviderAdapter[]; fetch?: typeof fetch; log: Log });
  list(): ConfiguredProvider[];                    // read live from config each call
  find(id: string): ConfiguredProvider | undefined;
  isEnabled(id: string): boolean;                  // config `<id>.enabled` !== false
  keyOf(id: string): Promise<string | undefined>;
  callOf(id: string): Promise<ProviderCall | undefined>;  // undefined without a key
  readonly fetch: typeof fetch;
}
export const PROVIDER_LIST_TIMEOUT_MS = 10_000;
export class ProviderCatalog {
  constructor(deps: { directory: ProviderDirectory; state: StateStore; names: ModelNames; created: number; log: Log; timeoutMs?: number });
  savedOf(id: string): ModelEntry[];
  modelsOf(id: string): Promise<ModelWire[]>;     // saved at once + background refresh, else a bounded lookup
  refresh(id: string): Promise<ModelEntry[]>;     // joins the lookup in flight; saves a non-empty list
  forget(id: string): Promise<void>;              // removes the saved list
}
```

`displayName` is `` `${adapter.displayName} · ${record.label}` ``. `ModelEntry.info` is filled in as the spec says:
- `detail` is the provider's display name;
- `maxInputTokens` is the window minus the output;
- `efforts` come from `effortWiresOf`;
- `defaultEffort`, and `effortTitle: EFFORT_TITLE` only when efforts exist.

`modelsOf` applies `names.modelName(id, value, info.name)`, as `ModelCatalog.wireOf` does.

- [ ] **Step 1: Write the failing tests.** Use a temp `createFileStore` root and a stub adapter whose `listModels` you control.

```ts
it('publishes listed models as <id>/<model> with defaults for missing numbers', async () => {
  const wires = await catalog.modelsOf('opencode-work');
  expect(wires[0]).toMatchObject({ id: 'opencode-work/glm-5.3', owned_by: 'opencode-work', object: 'model', acp: { maxInputTokens: 200000 - 32000, maxOutputTokens: 32000, defaultEffort: 'medium', detail: 'OpenCode Go · work' } });
  expect(wires[1].acp).toMatchObject({ maxInputTokens: 128000 - 16384, maxOutputTokens: 16384, efforts: [] });
  expect(wires[1].acp?.effortTitle).toBeUndefined();
});
it('saves the list under server.models.<id> and serves it while a refresh fails', async () => { /* first call ok, then listModels rejects: modelsOf still returns the saved list */ });
it('answers [] within the timeout when the list hangs and nothing is saved', async () => {
  // listModels never resolves; timeoutMs: 50
  const started = Date.now();
  expect(await catalog.modelsOf('opencode-work')).toEqual([]);
  expect(Date.now() - started).toBeLessThan(1000);
});
it('asks a provider once for a burst of lookups', async () => { /* 3 parallel refresh() -> listModels called once */ });
it('gives no call context without a key, and skips headers that fail validation', async () => { /* callOf -> undefined; record headers { 'X-Org': 'a' } -> call.headers equals it */ });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.** The lookup runs with an `AbortSignal.timeout(timeoutMs)`. A thrown or timed-out lookup is logged at `warn` with the key redacted, and the answer is then `[]`. Create `src/engine/providers/requestBody.ts` here with `redactKey` alone; Task 6 adds the rest of that file, and its `redactKey` test.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): directory and model catalog`.

### Task 6: Pure request and stream transforms

**Files:**
- Create: `src/engine/providers/requestBody.ts`, `src/engine/providers/sse.ts`
- Test: `test/unit/providers/requestBody.test.ts`, `test/unit/providers/sse.test.ts`

**Interfaces:**
- Produces in `requestBody.ts`:

```ts
export function conversationIdOf(input: { header?: string; acp?: Record<string, unknown>; providerId: string; messages: unknown }): string;
export function upstreamBodyOf(body: Record<string, unknown>, model: string): Record<string, unknown>;   // before adapter.prepareBody
export function upstreamHeadersOf(input: { key: string; stream: boolean; version: string; adapterHeaders: Record<string, string>; extra: Record<string, string> }): Record<string, string>;
export function redactKey(text: string, key: string | undefined): string;
```

- Produces in `sse.ts`:

```ts
export class SseLineReader { push(chunk: string): string[]; end(): string[]; }   // complete lines, `\r\n` or `\n`, without the ending
export interface ChunkResult { readonly line: string | undefined; readonly usage?: unknown; }   // line undefined = drop it
export function rewriteDataLine(line: string, publicModel: string, keepUsageChunk: boolean): ChunkResult;
export function rewriteReply(reply: unknown, publicModel: string): { reply: unknown; usage?: unknown };
```

- [ ] **Step 1: Write the failing tests.**

```ts
// requestBody.test.ts
it('takes x-chat-id, then acp.chatId, then acp.sessionKey', () => {
  expect(conversationIdOf({ header: 'h', acp: { chatId: 'c', sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('h');
  expect(conversationIdOf({ acp: { chatId: 'c', sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('c');
  expect(conversationIdOf({ acp: { sessionKey: 's' }, providerId: 'p', messages: [] })).toBe('s');
});
it('derives a stable id from the provider and the first user message', () => {
  const turn1 = [{ role: 'system', content: 'x' }, { role: 'user', content: 'hello' }];
  const turn2 = [...turn1, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'more' }];
  const a = conversationIdOf({ providerId: 'p', messages: turn1 });
  expect(a).toBe(conversationIdOf({ providerId: 'p', messages: turn2 }));
  expect(a).not.toBe(conversationIdOf({ providerId: 'q', messages: turn1 }));
  expect(a).toMatch(/^acp-[0-9a-f]{32}$/);
});
it('rewrites the model, drops acp and keeps everything else', () => {
  const body = { model: 'opencode-work/glm', acp: { chatId: 'c' }, n: 2, temperature: 0.2, tools: [{ type: 'function', function: { name: 't' } }], messages: [{ role: 'assistant', content: '', reasoning_content: 'why', tool_calls: [] }] };
  expect(upstreamBodyOf(body, 'glm')).toEqual({ model: 'glm', n: 2, temperature: 0.2, tools: body.tools, messages: body.messages });
});
it('makes the acp sections the one system message', () => {
  const out = upstreamBodyOf({ model: 'x', messages: [{ role: 'system', content: 'old' }, { role: 'user', content: 'u' }], acp: { systemPrompt: { sections: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B', kind: 'chat' }] } } }, 'm');
  expect(out.messages).toEqual([{ role: 'system', content: 'A\n\nB' }, { role: 'user', content: 'u' }]);
});
it('treats acp.systemGuidance the same when there are no sections', () => { /* -> [{ role: 'system', content: 'G' }, user] */ });
it('turns usage on for a stream', () => { expect(upstreamBodyOf({ model: 'x', stream: true, messages: [] }, 'm').stream_options).toEqual({ include_usage: true }); });
it('sets the hub headers, then the adapter, then extras that are not reserved or broken', () => {
  const h = upstreamHeadersOf({ key: 'k', stream: true, version: '1.2.3', adapterHeaders: { 'x-opencode-session': 's' }, extra: { 'X-Org': 'acme', AUTHORIZATION: 'evil', 'X-Bad': 'a\nb' } });
  expect(h).toEqual({ Authorization: 'Bearer k', 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'acp-hub/1.2.3', 'x-opencode-session': 's', 'X-Org': 'acme' });
});
it('redacts the key', () => { expect(redactKey('bad key sk-123 given', 'sk-123')).toBe('bad key *** given'); expect(redactKey('x', undefined)).toBe('x'); });

// sse.test.ts
it('assembles lines cut across chunks and splits several per chunk, CRLF or LF', () => {
  const r = new SseLineReader();
  expect(r.push('data: {"a"')).toEqual([]);
  expect(r.push(':1}\r\n\r\ndata: {"b":2}\n\ndata: [DO')).toEqual(['data: {"a":1}', '', 'data: {"b":2}', '']);
  expect(r.push('NE]\n')).toEqual(['data: [DONE]']);
  expect(r.end()).toEqual([]);
});
it('rewrites the model and captures usage', () => {
  const res = rewriteDataLine('data: {"model":"glm","choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":1}}', 'opencode-work/glm', true);
  expect(JSON.parse(res.line!.slice(6))).toMatchObject({ model: 'opencode-work/glm', choices: [{ delta: { content: 'hi' } }] });
  expect(res.usage).toEqual({ prompt_tokens: 1 });
});
it('drops a usage-only chunk the client did not ask for, but still captures it', () => {
  const res = rewriteDataLine('data: {"model":"g","choices":[],"usage":{"prompt_tokens":1}}', 'p/g', false);
  expect(res.line).toBeUndefined(); expect(res.usage).toEqual({ prompt_tokens: 1 });
});
it('passes [DONE], comments, blank and unparsable lines unchanged', () => {
  for (const line of ['data: [DONE]', ': ping', '', 'data: not json', 'event: x']) { expect(rewriteDataLine(line, 'p/g', true).line).toBe(line); }
});
it('rewrites an unstreamed reply', () => { expect(rewriteReply({ model: 'g', usage: { prompt_tokens: 2 } }, 'p/g')).toEqual({ reply: { model: 'p/g', usage: { prompt_tokens: 2 } }, usage: { prompt_tokens: 2 } }); });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement both files.**
  - The derived id is `acp-` + the first 32 hex characters of `sha256(providerId + '\n' + firstUserText)`, using `node:crypto`. `firstUserText` is the first `role: 'user'` message's string content, or the joined `text` parts of an array content.
  - `upstreamHeadersOf` reuses `validateHeaders` rules per entry (Task 4) and silently skips any entry that fails.
  - `rewriteDataLine` adds a client-requested usage block back unchanged; it only rewrites `model`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): request and stream transforms`.

### Task 7: The forwarding route

**Files:**
- Create: `src/engine/providers/runtime.ts`, `src/hosts/http/providerRoute.ts`
- Test: `test/unit/providers/providerRoute.test.ts`, with a real loopback "upstream" `http.createServer` and a real client server on `127.0.0.1:0`

**Interfaces:**
- Consumes: Tasks 5 and 6; `AcpTokenUsage`; `Log`.
- Produces:

```ts
// runtime.ts
export interface ProviderRuntime {
  readonly directory: ProviderDirectory;
  readonly catalog: ProviderCatalog;
  /** Records a finished turn in the ledger and the usage store. */
  recordTurn(providerId: string, usage: AcpTokenUsage, workspace: string | undefined): void;
}
// providerRoute.ts
export const PROVIDER_HEADERS_TIMEOUT_MS = 120_000;
export async function forwardProviderChat(input: {
  runtime: ProviderRuntime; provider: ConfiguredProvider; model: string; publicModel: string;
  body: Record<string, unknown>; request: http.IncomingMessage; response: http.ServerResponse;
  keepAliveMs: number; version: string; log: Log; headersTimeoutMs?: number;
}): Promise<void>;
```

- [ ] **Step 1: Write the failing tests.** Drive `forwardProviderChat` from a tiny test server. The fake upstream records the request it got and answers per test.

```ts
it('streams chunks through as they arrive, model rewritten, tool-call deltas and reasoning_content intact', async () => { /* upstream writes 3 events with 50ms gaps incl. delta.tool_calls[0].function.arguments pieces and delta.reasoning_content; client sees them in order, each before the next is written; model === 'opencode-work/glm' */ });
it('sends the upstream body and headers the spec lists', async () => { /* upstream sees model 'glm', no acp, stream_options.include_usage true, Authorization 'Bearer k', x-opencode-session === x-chat-id sent by client, no x-chat-id forwarded */ });
it('records usage once from the final chunk, and drops the usage chunk the client did not ask for', async () => { /* recordTurn called once with openAiUsageOf mapping and workspace from acp.cwd; client stream has no choices:[] chunk */ });
it('records nothing when the reply has no usage', async () => {});
it('answers unstreamed replies with the model rewritten and usage recorded', async () => {});
it('passes the upstream status and message, with the key redacted', async () => {
  // upstream answers 401 {"error":{"message":"bad key Bearer k-secret"}}
  // client gets 401 and error.message 'bad key Bearer ***'; no log line contains 'k-secret'
});
it('uses the adapter mapError when it answers', async () => { /* 403 EntitlementError -> its message */ });
it('answers 502 when the upstream cannot be reached, and 504 when headers time out', async () => { /* closed port -> 502; upstream that never answers with headersTimeoutMs: 100 -> 504 */ });
it('ends a stream that fails after it started with one error event and [DONE]', async () => { /* upstream destroys the socket after one event -> last two events are {error:{type:'server_error',code:'provider_error'}} then [DONE] */ });
it('aborts the upstream when the client leaves mid-stream and records no usage', async () => { /* client aborts after first event; upstream sees 'close'; recordTurn not called; no unhandled rejection */ });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.**
  - Order of work:
    1. `callOf`; when it gives none, answer 401 `invalid_api_key` with "The provider <displayName> has no API key; add one on the control page.".
    2. `conversationIdOf`.
    3. `upstreamBodyOf`, then `adapter.prepareBody`.
    4. `upstreamHeadersOf`.
    5. `fetch(`${baseUrl}/chat/completions`)`, with an `AbortController` that is aborted on `response.on('close')` (before the response ends) and by the headers timeout.
  - **Streaming.** Write `200` with the same three SSE headers `stream()` in `server.ts` uses. Read `upstream.body` with a `TextDecoder`, feed `SseLineReader`, and write each kept line plus `\n`; blank lines keep event boundaries. Run the keep-alive interval as `stream()` does.
  - **Usage.** Record from the last captured `usage` via `adapter.usageOf ?? openAiUsageOf`, only after the upstream ended normally.
  - **Errors.** The error JSON shape is `{ error: { message, type, code, param: null } }`. The default `type` is `invalid_request_error` for 4xx and `server_error` for 5xx, and the default `code` is `provider_error`. Every message goes through `redactKey`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): forward chat completions`.

### Task 8: Server and composition wiring

**Files:**
- Modify: `src/hosts/http/server.ts`, `src/composition/headless.ts`, `test/unit/engine/serverHarness.ts`
- Test: `test/unit/providers/serverProviders.test.ts`

**Interfaces:**
- Consumes: Tasks 5 and 7.
- Produces:
  - `HeadlessComposition` gains `readonly providers?: ProviderRuntime`.
  - `createHeadlessComposition` builds a `ProviderDirectory` and a `ProviderCatalog` over `host.settings`, `host.secrets` and `host.state`, with `created` = the server's `MODEL_CREATED`. Export `MODEL_CREATED` from `server.ts`, or pass `Math.floor(Date.now()/1000)` from the composition; both are stable for the process. The composition gives the runtime a `recordTurn` that calls `ledger.record({ at: Date.now(), agent: id, workspace, usage })` and `usage.recordTurn(id, usage, false)`.
  - `usageHistory`'s `agents()` returns the agents plus `directory.list().map(p => ({ id: p.id, displayName: p.displayName }))`.
  - The harness `ServerOptions` gains `providers?: { records: ProviderRecord[]; keys?: Record<string, string>; adapters: ProviderAdapter[] }`. It writes the records and keys into its temp store and builds the runtime the same way.

- [ ] **Step 1: Write the failing tests** using `start()` with the mock agent plus one provider whose stub adapter points at a fake upstream.

```ts
it('lists agent models first, unchanged, then enabled provider models', async () => { /* ids: mock/... then opencode-work/glm */ });
it('finds a provider model by id, including ids with a second slash', async () => { /* GET /v1/models/openrouter-main%2Fanthropic%2Fclaude-x -> 200 */ });
it('hides a disabled provider and refuses its chats with 404 saying it is disabled', async () => {});
it('forwards a chat for a provider model, n: 2 included, without touching the agent path', async () => { /* upstream receives n: 2; agent mock never started for this request */ });
it('keeps answering agent models fast when the provider list hangs', async () => { /* provider listModels never resolves, timeout 100 -> /v1/models answers with mock models */ });
it('refreshes providers on POST /v1/models/refresh and names them', async () => { /* refreshed includes 'opencode-work' */ });
it('leaves agent behaviour unchanged with no providers configured', async () => { /* existing harness start() without providers -> /v1/models identical to before */ });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.**
  - **In `complete()`.** Right after `const target = splitModelId(model)` and its 404, add a branch before `composition.serviceOf`. If `composition.providers?.directory.find(target.agentId)` finds the provider:
    - a disabled provider gets 404 `model_not_found`: "The provider of model "<model>" is disabled; enable it on the control page.";
    - otherwise `await forwardProviderChat(...)` with `version: VERSION`, then `return`.

    Move the `unsupportedOf` check below this branch. Its behaviour for agents is unchanged, because it still runs before any agent work.
  - **`sendModels`.** Append `await providers.catalog.modelsOf(p.id)` for each enabled provider, after the agents.
  - **`sendModel`.** Also search the providers.
  - **`ModelCatalog.refreshAll`.** The route handler also refreshes each enabled provider and appends the ids that gave a non-empty list. `refreshAll`'s own signature stays.
- [ ] **Step 4: Run** `npx vitest run test/unit/providers test/unit/engine test/unit/server.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): serve provider models and chats`.

### Task 9: Dashboard operations (`ProviderControl`)

**Files:**
- Create: `src/engine/providers/control.ts`
- Modify: `src/composition/headless.ts` (build it and expose `providerControl`), `src/engine/control/ControlService.ts` (type only: widen `ConfigValue` with `ProviderRecord[] | Record<string, string>`)
- Test: `test/unit/providers/control.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4 and 5; `SecretStore`; and the set of taken ids, which is every adapter id (agents and accounts) plus every provider id.
- Produces:

```ts
export type KeyStatus = 'ok' | 'rejected' | 'unchecked' | 'checking';
export interface ProviderOutcome { readonly ok: boolean; readonly message?: string; }
export const METER_MIN_INTERVAL_MS = 60_000;
export class ProviderControl {
  constructor(deps: { directory: ProviderDirectory; catalog: ProviderCatalog; secrets: SecretStore; state: StateStore; writeConfig(key: string, value: ConfigValue): Promise<void>; takenIds(): ReadonlySet<string>; log: Log; now?: () => number; timeoutMs?: number });
  types(): ProviderTypeEntry[];
  list(): ConfiguredProvider[];
  keyStatus(id: string): KeyStatus;
  modelCount(id: string): number;
  meters(id: string): UsageState;                 // the existing UsageState shape from engine/chat/usage
  add(type: string, label: string, key: string): Promise<ProviderOutcome>;
  remove(id: string): Promise<void>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  replaceKey(id: string, key: string): Promise<ProviderOutcome>;
  setBaseUrl(id: string, baseUrl: string): Promise<ProviderOutcome>;      // '' restores the default (removes the field)
  setHeaders(id: string, headers: Record<string, string>): Promise<ProviderOutcome>;
  refreshModels(id: string): Promise<ProviderOutcome>;
  refreshMeters(id: string, force: boolean): Promise<void>;   // force=false honours METER_MIN_INTERVAL_MS
  afterTurn(id: string): void;                                // refreshMeters(id, false), errors logged
  onChange(listener: (id: string) => void): () => void;
}
```

- [ ] **Step 1: Write the failing tests.**

```ts
it('adds a provider: record, key, enabled, models refreshed', async () => { /* config providers has { id:'opencode-work', type, label:'work' }; secrets.get('opencode-work') === 'k'; modelCount > 0 */ });
it('refuses an add whose key the provider rejects, creating nothing', async () => { /* checkKey -> { ok:false, rejected:true, message:'401' } -> outcome.ok false, message mentions rejected; no record, no secret */ });
it('saves the key with a warning when the check cannot reach the provider', async () => { /* rejected:false -> ok true, message warns, keyStatus 'unchecked' */ });
it('refuses a label that collides with an agent, account or provider id', async () => { /* takenIds has 'opencode-work' -> message /already/ */ });
it('refuses an unknown type, a bad label, and a key with spaces', async () => {});
it('keeps the old key when a replacement is rejected', async () => {});
it('removes record, key, saved models and enabled setting', async () => {});
it('validates base URLs and headers before saving; empty base URL restores the default', async () => {});
it('reads meters at most once a minute after turns, always on force', async () => { /* now() controlled: afterTurn twice within 60s -> readMeters called once; refreshMeters(id,true) -> again */ });
it('reports a type without meters as unsupported', () => { expect(control.meters('openrouter-main').status).toBe('unsupported'); });
it('never puts the key in an outcome message', async () => {});
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.**
  - The key check uses `adapter.checkKey ?? (call => listModels(call).then(() => ({ ok: true }), …))`. A thrown `ProviderHttpError` (Task 1) with status 401 or 403 counts as `rejected: true`; anything else counts as `rejected: false`.
  - The key is validated with `validateApiKey(key, adapter.keyPrefix)` from `src/core/auth.ts`: an error refuses, a warning is passed on in `message`.
  - Meters are kept in memory as `UsageState`: `status` is `'loading'`, then `'ok'` or `'error'`.
  - Every change calls the listeners.
  - In `createHeadlessComposition`, set `takenIds = new Set([...adapters.map(a => a.id), ...directory.list().map(p => p.id)])`, and give the runtime's `recordTurn` a call to `providerControl.afterTurn(id)`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): dashboard operations`.

### Task 10: Control state, page actions and the Providers section

**Files:**
- Modify: `src/ui/messages.ts`, `src/ui/controlPage.ts`, `src/ui/render.ts`, `src/ui/page.ts`, `src/hosts/http/server.ts` (`ControlPageOptions.providers?` passed to `ControlPage`), `src/main/server.ts` (pass `composition.providerControl`), `media/sidebar.css` (only if new classes are needed; reuse the card classes)
- Test: `test/unit/controlPage.test.ts` (new cases), `test/unit/sidebarRender.test.ts` (new cases)

**Interfaces:**
- Consumes: Task 9.
- Produces, in `messages.ts`:
  - `ProviderCardState`, with exactly the fields the spec lists. `usage` is a `UsageView`, mapped from `meters()` the way agent usage is mapped.
  - `ControlState.providers?: ProviderCardState[]` and `ControlState.providerTypes?: Array<{ type: string; displayName: string; defaultBaseUrl: string; keyPrefix?: string; keyHelpUrl?: string }>`.
  - The eight `FromWebview` variants named in the spec, with those exact `type` names and fields.
- `ControlPage` takes a new optional constructor parameter `providers?: ProviderControl`, after `server`. It adds `providers` and `providerTypes` to the snapshot only when that parameter is given. It subscribes to `onChange` to republish.

- [ ] **Step 1: Write the failing tests.**

```ts
// controlPage.test.ts
it('adds providers and provider types to the state only when given a provider control', async () => { /* without: state.providers undefined; with: providers[0] matches { id:'opencode-work', displayName:'OpenCode Go · work', vendor:'OpenCode Go · work', hasKey:true, keyStatus:'ok', modelCount:2, enabled:true } */ });
it('routes each provider action to the provider control', async () => { /* table over the 8 actions -> matching method called with the action's fields */ });
it('shows a refused add on the add row, not as a card', async () => { /* add -> { ok:false, message } -> state has no new card and carries the message where the page reads it (ControlState.providerNotice) */ });
it('never puts a key in the state', async () => { /* JSON.stringify(state) does not contain the key */ });
// sidebarRender.test.ts
it('draws a Providers section with an add row and one card per provider', () => { /* renderProviders(state) contains data-action="addProvider", a <select> with both type names, and a card per provider with switch, base URL, headers rows, Replace key, Refresh models, Remove */ });
it('draws meter bars only for a provider whose usage has windows', () => {});
```

  To make the add-row message travel, add `providerNotice?: string` to `ControlState`, holding the last add outcome's message. Write it into the spec's "Left to the builder" wording when you commit (see Task 12).

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.**
  - `export function renderProviders(providers: ProviderCardState[], types: ProviderTypes, ui: ProviderUi): string` in `render.ts` reuses `renderWindow` for the meters. `renderCards` callers in `page.ts` append it below the agent cards when `state.providers` is present.
  - Remove asks for confirmation inline, as `removeAccount` does with `cancelRemoveAccount`.
  - Header editing uses name/value rows plus an "Add header" row, and sends the whole map with `setProviderHeaders`.
  - No provider type name appears in code under `src/ui`.
- [ ] **Step 4: Run** `npx vitest run test/unit/controlPage.test.ts test/unit/sidebarRender.test.ts test/unit/noAgentBranching.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): Providers section on the control page`.

### Task 11: Models page includes providers

**Files:**
- Modify: `src/hosts/http/modelsSurface.ts`, `src/hosts/http/server.ts` (pass the provider source)
- Test: `test/unit/modelsSurface.test.ts` (new cases)

**Interfaces:**
- `ModelsSurfaceDeps` gains `providers?: { list(): Array<{ id: string; displayName: string }>; savedOf(id: string): ModelEntry[]; refresh(id: string): Promise<ModelEntry[]>; isEnabled(id: string): boolean }`.

- [ ] **Step 1: Write the failing tests.** Check that `view()` lists enabled providers after the agents, with `provider.default` set to the display name. Check that `setModelName('opencode-work', 'glm', 'GLM')` saves through `ModelNames`, so `/v1/models` shows the new name. Check that `setProviderName` works for a provider id. Check that `refresh()` names refreshed providers in its notice. Check that with no `providers` dep, `view()` is identical to today.
- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.** `defaultProviders()` includes the provider display names.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** with `feat(providers): rename provider models on the Models page`.

### Task 12: VS Code extension shows provider models

**Files:**
- Modify:
  - `src/hosts/vscode/requestMapping.ts`: add `providerBodyOf`.
  - `src/hosts/vscode/serverClient.ts`: read `delta.reasoning`.
  - `src/hosts/vscode/serverProvider.ts`: a `body` dep.
  - `src/sidebar/agentChanges.ts`: provider offered and changed.
  - `src/extension.ts`: register providers from state, manifest vendor sync, Sync Models.
- Test: `test/unit/requestMapping.test.ts`, `test/unit/serverClient.test.ts`, `test/unit/serverProvider.test.ts`, `test/unit/agentChanges.test.ts`, `test/unit/extension.test.ts` (new cases only)

**Interfaces:**
- `export function providerBodyOf(model: vscode.LanguageModelChatInformation, providerId: string, messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions, windowFolder: string): unknown` builds:
  - `model: `${providerId}/${acpModelValue(model.id)}``, `stream: true` and `stream_options.include_usage`;
  - messages mapped **without** `stripHostSections` and without moving chat context out. System messages stay as they are, identity included. Images and tool calls and results are mapped as `wireMessagesOf` does.
  - `tools`, and `reasoning_effort`;
  - `acp: { chatId, sessionKey, cwd }` only: no `systemPrompt`, `systemGuidance` or `chatContext`.
- `ServerProviderDeps` gains `body?: (model, messages, options, windowFolder) => unknown`. When it is given, it replaces the `bodyOf` call, and the prompt-file lookup is skipped.
- `offeredIn(state, id)` and `changedAgents(prev, next)` also cover `state.providers`. A provider is offered when it is `enabled` and `hasKey`.

- [ ] **Step 1: Write the failing tests.**

```ts
it('builds a provider body with the whole prompt and no hub sections', () => {
  const body = providerBodyOf(model, 'opencode-work', [systemMsg('You are Copilot... <environment_info>x</environment_info>'), userMsg('hi')], options, 'C:/w') as any;
  expect(body.messages[0]).toEqual({ role: 'system', content: expect.stringContaining('You are Copilot') });
  expect(body.messages[0].content).toContain('<environment_info>');
  expect(body.acp).toEqual({ chatId: expect.any(String), sessionKey: expect.any(String), cwd: expect.any(String) });
  expect(JSON.stringify(body)).not.toMatch(/MCP server|"hub"/);
});
it('leaves bodyOf for agents unchanged', () => { /* existing snapshot-style assertions still pass; no edit to them */ });
it('reads delta.reasoning as thinking too', async () => { /* SSE with delta.reasoning 'r' -> onEvent({ type:'thought', text:'r' }) */ });
it('offers a provider only when enabled with a key, and reports it changed', () => {});
it('registers one picker group per provider from the relayed state and drops a removed one', () => { /* extension.test with vscode-mock: state.providers [p] -> registerLanguageModelChatProvider(p.vendor, …) */ });
```

- [ ] **Step 2: Run the tests to see them fail.**
- [ ] **Step 3: Implement it.**
  - **In `extension.ts`.** Next to `accountVendors`, keep `providerVendors`, filled from `state.providers` in the `relay.onState` handler. Register each new one with `registerProvider(id, vendor)` plus `body: providerBodyOf` (thread a `body?` argument through `registerProvider`). Include providers in `syncAccountVendors`'s `vendors` and in the `syncModels` agents list.
  - **Reading thinking.** The `reasoning` field is read only when `reasoning_content` is absent from the same delta.
- [ ] **Step 4: Run** `npx vitest run test/unit/requestMapping.test.ts test/unit/serverClient.test.ts test/unit/serverProvider.test.ts test/unit/agentChanges.test.ts test/unit/extension.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(vscode): show key-based provider models in the picker`.

### Task 13: Docs and full verification

**Files:**
- Modify: `README.md` (a "Key-based providers" section: what they are, adding one, ids, the known DeepSeek limitation in the VS Code picker), `CHANGELOG.md` (Unreleased entry), `.github/copilot-instructions.md` (one line: `src/adapters/providers` is server code), and the spec (add the `providerNotice` field and the OpenRouter session-header finding under "Decided")

- [ ] **Step 1: Write the docs.** Follow the house style: short sentences, plain words.
- [ ] **Step 2: Run** `npm run typecheck`. Expected: no errors.
- [ ] **Step 3: Run** `npm run lint`. Expected: no errors.
- [ ] **Step 4: Run** `npm test`. Expected: every suite passes, including all pre-existing ones, unchanged.
- [ ] **Step 5: Run** `node esbuild.js`, then confirm the server bundle names no client: `Select-String -Path dist\server.js -Pattern 'vscode|Copilot' -SimpleMatch` must find nothing new compared with `main`. Compare the hit count before and after on a `main` build.
- [ ] **Step 6: Manual check with a real key.**
  1. Start the server, add an OpenCode Go provider on `/`, and check that its models appear in `GET /v1/models`.
  2. Run one streamed chat with a tool, using `curl -N` and a tools array.
  3. Check that the card's meters read.
  4. Check that the usage chart shows the provider.
- [ ] **Step 7: Commit** with `docs: key-based providers`.
