# Key-based providers

## Intent

ACP Hub serves one kind of provider today: the **ACP agents** (Claude, Codex, Antigravity). Each is a process the hub installs, launches and signs in with the agent's own official sign-in, behind the `ChatService` engine and the MCP `hub` tool bridge.

This adds a second kind: **key-based providers**. A key-based provider is a plain HTTP model API reached with an API key: no process, no install, no sign-in, no session engine. The hub forwards OpenAI Chat Completions requests to it and publishes its models next to the agents' models, so one hub serves both the owner's subscriptions (through the agents) and their API-key providers (through a pass-through) under the same `provider/model` ids, bearer token, dashboard and usage history.

The first two provider types are **OpenCode Go** and **OpenRouter**. Adding provider type N+1 should take one small adapter file and one registry entry.

The owner runs the server on their laptop and ships it inside the VS Code extension. The server is the product; the extension is a convenience client of it.

## Goals

- Add a key-based provider **from the dashboard**: pick its type, give it a label, paste its key.
- Each provider has **one key**. Several keys of the same type (the owner has several OpenCode Go subscriptions) are several providers, each with its own label, id and models: `opencode-work/glm-5.3` and `opencode-personal/glm-5.3`. The client picks the key by picking the model.
- Each provider publishes **every model its API lists** on `GET /v1/models` and `GET /v1/models/<id>`, with the metadata the agents' models carry (`acp` field of `ModelWire`): context window, max output, tool calling, image input, reasoning efforts.
- `POST /v1/chat/completions` for a provider model is **forwarded as is**, streamed or not, tool calls included, `reasoning_content` included in both directions.
- The provider type adds the headers its API wants. OpenCode Go gets `x-opencode-session`, with one stable value per conversation.
- `reasoning_effort` passes through; an adapter may move it to the field its API wants.
- What each turn spends goes into the existing usage ledger and the card's usage figures, under the provider's id.
- The **Models page** lists provider models and renames them exactly as it does for agents.
- **OpenCode Go plan meters** (5-hour, weekly, monthly) show on its card with the bars the agent cards already use.
- **Per-provider extra headers**: a free-form set of headers sent upstream with every request of that provider.
- The **VS Code extension shows provider models in its picker** from day one.

## Non-goals

- Key rotation, pooling, load spreading, failover, cooldowns. The owner wants the providers first; routing may come later.
- The OpenAI Responses API, Anthropic Messages, Gemini generate-content, embeddings, decision models. Chat Completions only. OpenCode's docs say every Go text model also works over Chat Completions, because OpenCode translates between the APIs.
- Remembering `reasoning_content` in the hub. Copilot's own BYOK path keeps reasoning on the client and sends it back. The hub copies that and stays stateless.
- A per-provider model allowlist. Every listed model is published.
- OAuth or subscription sign-ins over HTTP. Taking or reusing agents' OAuth tokens.
- Running on a Linux VPS, a configurable listen address, packaging for it.
- Any change to Alfred, or any decision shaped by Alfred.

## Anti-goals

These would make it a failure even if it works:

- **Any change in what an ACP agent does.** That covers requests, sessions, model lists, accounts, cards, usage and the Models page, in the server and in the extension. The provider path is added beside the agent path. It does not run through it, and it does not change it.
- **Client knowledge in the server.** The rule in `.github/copilot-instructions.md` holds in full: no VS Code or Copilot names, tags, prompt parsing or branches in `src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http` or the `src/core` they import. Whatever the extension needs, it reads from neutral fields.
- **A key anywhere but `secrets.json`.** No keys in `config.json`, `state.json`, logs, request dumps, control state or error messages.
- **A provider that is down or misconfigured emptying `/v1/models`** or slowing the agents' entries.

## Constraints

- The server must stay client-neutral; see the rule and `docs/superpowers/specs/2026-11-22-client-owned-system-prompt-design.md`.
- `test/unit/noAgentBranching.test.ts` keeps `src/core`, `src/sidebar` and `src/ui` free of agent names. Provider type names are held to the same rule in those folders.
- `test/unit/boundaries.test.ts` holds adapters to the declared core surface, with no `vscode` import.
- Model ids are `<id>/<model>`, split at the **first** `/` (`splitModelId` in `src/hosts/http/server.ts`). OpenRouter's own ids hold a `/` (`anthropic/claude-sonnet-5`), so `openrouter-main/anthropic/claude-sonnet-5` already splits correctly.
- The store is shared by the server and the extension (`config.json`, `state.json`, `secrets.json`; `src/engine/store/fileStore.ts`).
- The sidebar is a relay of the server's control page (`src/sidebar/relay.ts` over `/api/state`, `/api/events` and `/api/action`). Anything the server's page draws, the sidebar draws too.

## Approaches considered

**A. A provider contract of its own, next to the agent contract (chosen).** It adds a new `ProviderAdapter` interface and a small `ProviderService` that forwards requests. The server routes by id prefix before the agent code runs. The catalog, Models page, control surface and dashboard each gain a second source. `AgentAdapter`, `ChatService` and the ACP engine stay untouched. The cost is a provider branch in each of those surfaces. The owner chose this approach: "we have 2 master types now… ACP provider… and Key based providers."

**B. A provider as a kind of agent.** This would use an `AgentAdapter` with an install of kind `none` and a stand-in for `ChatService`. Cards, catalog and accounts would come for free. It was rejected: `AgentAdapter` is built around a process (install, launch, ACP, sign-in), so this needs fake installs and "if provider" checks in code every agent runs. That is the highest risk of breaking existing features.

**C. Configuration-only providers.** One generic forwarder, with each type described only in JSON. It was rejected: OpenCode and OpenRouter shape their model lists differently and the plan meters need parsing, so code returns as ever-growing JSON rules, with no room for a real quirk.

## Decided

### Terms

- **Provider type**: OpenCode Go or OpenRouter. It is code (an adapter) plus data (a registry entry), and it ships with the hub.
- **Provider**: one configured instance of a type, with a label and one key. It is created from the dashboard. Its **id** is `<idPrefix>-<slug(label)>`, for example `opencode-work` or `openrouter-main`.

### Provider type contract

The contract is a new file, `src/core/provider.ts`, which is agent-neutral and client-neutral:

```ts
export interface ProviderAdapter {
	/** Stable type id, as stored in a provider record: "opencode-go", "openrouter". */
	readonly type: string;
	/** Start of every id of this type: "opencode", "openrouter". */
	readonly idPrefix: string;
	readonly displayName: string;          // "OpenCode Go"
	readonly defaultBaseUrl: string;       // ends in /v1; requests go to `${baseUrl}/chat/completions`
	readonly keyPrefix?: string;           // a key without it only warns, as validateApiKey does
	readonly keyHelpUrl?: string;          // where the card says to get a key

	/** Every chat model the key can use, with what the picker needs. */
	listModels(call: ProviderCall, signal: AbortSignal): Promise<ProviderModel[]>;
	/** Whether the key is accepted; defaults to a listModels call. For an API whose list is public. */
	checkKey?(call: ProviderCall, signal: AbortSignal): Promise<KeyCheck>;
	/** Headers this type adds to a chat request, from neutral turn facts. */
	requestHeaders?(turn: ProviderTurn): Record<string, string>;
	/** Field quirks on the outgoing body (for example where the effort goes). Returns the body to send. */
	prepareBody?(body: Record<string, unknown>, turn: ProviderTurn): Record<string, unknown>;
	/** Reads the `usage` block of a reply; absent uses the OpenAI mapping below. */
	usageOf?(usage: unknown): AcpTokenUsage | undefined;
	/** Plan meters for the card, for a type whose API reports them. */
	readMeters?(call: ProviderCall, signal: AbortSignal): Promise<UsageReading | undefined>;
	/** Turns an upstream failure into the error the client sees; undefined keeps the default mapping. */
	mapError?(status: number, body: unknown): ProviderError | undefined;
}

export interface ProviderCall { readonly baseUrl: string; readonly key: string; readonly headers: Record<string, string>; readonly fetch: typeof fetch; }
export interface ProviderTurn { readonly conversationId: string; readonly model: string; readonly effort?: string; }
export interface ProviderModel {
	readonly id: string; readonly name: string;
	readonly contextWindow?: number; readonly maxOutputTokens?: number;
	readonly toolCalling: boolean; readonly imageInput: boolean;
	readonly efforts: readonly string[];
	readonly family?: string;
}
export type KeyCheck = { ok: true } | { ok: false; rejected: boolean; message: string };
export interface ProviderError { readonly status: number; readonly message: string; readonly type: string; readonly code?: string; }
```

`UsageReading` and `AcpTokenUsage` are the existing types.

### Registry and files

- **Data.** It lives in `registry/providers.json`, a new file, so `registry/agents.json` and everything that reads it stays as is. Each entry holds `type`, `idPrefix`, `displayName`, `defaultBaseUrl`, `keyPrefix?` and `keyHelpUrl?`.
- **Code.** It lives in `src/adapters/providers/<type>.ts`, inside `src/adapters`, so the client-neutral rule already covers it.
- **Pairing.** `src/core/providers.ts` pairs registry entries with adapters, the way `src/core/agents.ts` does, and fails on an entry that has no adapter.
- **Imports.** Provider adapters import core only through the declared adapter surface. `allowedAdapterCoreImports` gains `provider`, and the boundary test also walks `src/adapters/providers`.

### OpenCode Go adapter

- **Base URL.** The default is `https://opencode.ai/inference/go/v1`, the URL OpenCode's current docs give. The owner's `https://opencode.ai/zen/go/v1` is the older one. The base URL can be changed on each provider.
- **Models.** They come from `GET {baseUrl}/models` with the key. Only `type: "chat"` (or no type) is kept; decision and embedding models are dropped. `limit.context` becomes the context window and `limit.output` the max output. `capabilities.tools.supported` sets tool calling. `modalities.input` containing an `image/*` sets image input. `capabilities.reasoning.effort` gives the efforts. `name` and `family` are kept as given. When models.dev data is missing, items carry only OpenAI's fields, and the defaults below apply.
- **Headers.** Every request gets `x-opencode-session: <conversationId>`. OpenCode also asks clients to name themselves, so the hub sends `User-Agent: acp-hub/<version>` on every provider type.
- **Meters.** `GET {baseUrl}/usage` is mapped to three windows: `rolling` becomes "5-hour", plus "Weekly" and "Monthly", using `percent` and `resetsAt`. A `rate-limited` status shows as 100%.
- **Errors.** A 403 `EntitlementError` keeps OpenCode's message ("OpenCode Go subscription required.").

### OpenRouter adapter

- **Base URL.** The default is `https://openrouter.ai/api/v1`.
- **Models.** They come from `GET {baseUrl}/models`. `context_length` becomes the context window and `top_provider.max_completion_tokens` the max output. `supported_parameters` containing `tools` sets tool calling. `architecture.input_modalities` containing `image` sets image input. `supported_parameters` containing `reasoning` gives the efforts `low`, `medium` and `high`. Only models whose output modalities include text are kept.
- **Key check.** The model list is public, so `checkKey` calls OpenRouter's key-info endpoint instead.
- **Effort.** `prepareBody` moves `reasoning_effort` into OpenRouter's `reasoning: { effort }` when the body has no `reasoning` of its own.
- **Headers.** OpenRouter's optional attribution headers (`X-Title: ACP Hub`) are sent. The session header is sent only if OpenRouter documents one; see "Left to the builder".

### Model metadata on the wire

A provider model becomes a `ModelWire`:

- `id` is `<providerId>/<model.id>`, `owned_by` is `<providerId>`, and `created` is the same `MODEL_CREATED` the agents use.
- The `acp` field (`ModelInfoWire`) is filled in as follows:
  - `name` is the model's name after Models-page renames (`ModelNames.modelName`).
  - `family` is the model's family or its id, and `version` is `MODEL_VERSION`.
  - `detail` is the provider's display name.
  - `maxOutputTokens` is the model's max output. `maxInputTokens` is the context window minus the max output.
  - `toolCalling`, `imageInput` and `efforts` come from the model. Each effort is labelled with its own value capitalised and has no description.
  - `defaultEffort` is `medium` when the model offers it, otherwise the first effort. `effortTitle` is the shared `EFFORT_TITLE`.
- When the list gives no numbers, the context window defaults to 128,000 and the max output to 16,384.

Lists are saved where agents' lists are saved (`state.json`, key `server.models.<providerId>`, `modelsStateKey`). A saved list answers at once while a refresh runs in the background, as `ModelCatalog` does for agents. A provider that fails to list keeps its saved list. A provider with no saved list and a failing lookup publishes nothing; it never publishes a placeholder `default` model. Lookups are bounded by a timeout, so `/v1/models` never waits long on a provider.

### Stored configuration

- **Provider records.** These go in `config.json` under `acpHub.providers`, as an array of `{ id, type, label, baseUrl?, headers? }`. A missing `baseUrl` uses the type's default. `headers` maps header names to values. Entries are read defensively, the way `readAccounts` reads accounts: an entry that is broken, has an unknown type, an id of the wrong shape or prefix, or a duplicate id is dropped with a warning.
- **Enabled switch.** It is stored under `acpHub.<id>.enabled` (default on), the same key shape agents use.
- **Key.** The key goes in `secrets.json` under the provider id, as agents' API keys do.
- **Label rules.** These are the same as account names: 1–20 letters, digits, spaces or hyphens. The id is `<idPrefix>-<label lowercased, runs of spaces and hyphens joined into one hyphen>`. Adding is refused when the id equals any agent id, account id or provider id.
- **Removal.** Removing a provider deletes its record, its key, its saved models and its enabled setting. Its usage history stays in the ledger.

### Request path

`POST /v1/chat/completions` reads the body and splits the model id as it does now. When the id names a provider, the request goes to `ProviderService`. It branches **before** any agent-path check (`unsupportedOf`, `messagesOf`, tool-call parking, the user-message check), and the agent path is not touched. Provider ids and agent ids never collide, by the rule above.

`ProviderService` does the following:

1. **Refusals.** It answers 404 `model_not_found` for a disabled provider, saying it is disabled. It answers 401 or 404 when the provider has no key, saying a key is missing.
2. **Conversation id.** `conversationId` is taken from the first of these that is present:
   1. the `x-chat-id` header;
   2. `acp.chatId`;
   3. `acp.sessionKey`;
   4. otherwise a stable id the server derives from the provider id and the conversation's first user message.

   The last one is the same idea as the host's existing chat identity for stock clients; reuse it if it fits without dragging in the engine.
3. **Upstream body.** The client's body is copied with these changes only:
   - `model` becomes the provider's own model id.
   - `acp` is removed.
   - When `acp.systemPrompt.sections` is present, its texts, joined in order with blank lines, become the single system message at the start of `messages`, and any system messages already in `messages` are dropped. The wire contract says those sections are the system prompt. Without `acp.systemPrompt`, a body with `acp.systemGuidance` is treated the same way. With neither, the body's own system messages pass unchanged.
   - For a streamed request, `stream_options.include_usage` is set to true.
   - Then the adapter's `prepareBody` runs.

   Everything else passes unchanged: sampling knobs, `tools`, `tool_choice`, `response_format`, `n`, `reasoning_effort`, and `reasoning_content` in messages.
4. **Upstream headers.**
   - The hub sets `Authorization: Bearer <key>`, `Content-Type: application/json`, `Accept` (`text/event-stream` for a stream) and `User-Agent: acp-hub/<version>`.
   - Then the adapter's `requestHeaders`, then the provider's extra headers.
   - Extra headers cannot override `Authorization`, `Content-Type`, `Host` or `Content-Length`.
   - No client header is forwarded; `x-chat-id` and `x-acp-cwd` are read, not sent.
5. **Streamed reply.**
   - Each SSE `data:` line is parsed. `model` is rewritten to `<providerId>/<model>`, and a `usage` block is captured. The chunk is then written to the client and flushed at once.
   - A usage-only chunk is dropped when the client did not ask for usage.
   - `data: [DONE]` passes through. Lines that do not parse pass through unchanged.
   - The server's existing keep-alive comment runs while the upstream is quiet.
   - The upstream fetch is aborted when the client disconnects.
6. **Unstreamed reply.** The reply is parsed, `model` is rewritten, `usage` is captured, and the reply is returned.
7. **Errors.**
   - An upstream non-2xx is answered with the upstream status and an OpenAI-shaped `{ error: { message, type, code } }`. The message is built from the upstream's own error message, after `mapError`.
   - A network failure or a timeout before the first byte answers 502, or 504 for the timeout.
   - Once a stream has started, a failure ends it with an error chunk in the shape the agent path already uses for a failed stream.
   - The key never appears in any message.
8. **Usage.**
   - The captured usage is mapped to `AcpTokenUsage`. The default OpenAI mapping is:
     - cached = `prompt_tokens_details.cached_tokens`;
     - cache write = `prompt_tokens_details.cache_write_tokens` when present;
     - input = `prompt_tokens` − cached − cache write, never below 0;
     - output = `completion_tokens`;
     - reasoning = `completion_tokens_details.reasoning_tokens`.
   - The usage is recorded with `ledger.record({ at, agent: providerId, workspace: acp.cwd ?? x-acp-cwd, usage })` and `usage.recordTurn(providerId, usage, false)`.
   - A reply without usage records nothing.

The hub keeps no state between requests on this path.

### Other routes

- **`GET /v1/models`** lists the agents' models first, unchanged, then every enabled provider's models.
- **`GET /v1/models/<id>`** also finds provider models.
- **`POST /v1/models/refresh`** and the Models page's Refresh also refresh providers. The refreshed ids include provider ids.
- **`GET /health`** stays as it is.
- **Usage chart.** The usage history surface's `agents` list includes providers, so the chart names them.

### Dashboard

This is the server's control page, and so also the sidebar.

- **`ControlState` additions** (`src/ui/messages.ts`): `providers?: ProviderCardState[]` and `providerTypes?: Array<{ type; displayName; defaultBaseUrl; keyPrefix?; keyHelpUrl? }>`. `AgentCardState` and `agents` do not change.
- **`ProviderCardState`** holds:
  - `id`, `type`, `typeName`, `label`, `displayName` (`<typeName> · <label>`) and `vendor` (the picker group, the same as `displayName`);
  - `enabled`, `baseUrl`, `defaultBaseUrl`, `headers` (the names and values the user saved) and `hasKey`;
  - `keyStatus` (`'ok' | 'rejected' | 'unchecked' | 'checking'`) and `modelCount`;
  - `usage: UsageView`, with the ledger figures and meters where the type has them;
  - `busy?` and `error?`.
- **New `FromWebview` actions:**
  - `addProvider { providerType, label, key }` and `removeProvider { providerId }`;
  - `setProviderEnabled { providerId, enabled }` and `replaceProviderKey { providerId, key }`;
  - `setProviderBaseUrl { providerId, baseUrl }`, where an empty value restores the default;
  - `setProviderHeaders { providerId, headers }`;
  - `refreshProviderModels { providerId }` and `refreshProviderUsage { providerId }`.
- **Page layout.**
  - A **Providers** section sits below the agent cards. It has an **Add provider** row: a type select, a label field, a key field and **Add**.
  - Each provider has its own card with:
    - an on/off switch;
    - the base URL, editable, with a way back to the default;
    - **Replace key**;
    - extra headers, edited as name/value rows;
    - **Refresh models**, with the model count;
    - **Remove**, which asks for confirmation;
    - the usage figures, plus meter bars and a Refresh usage button for a type that has meters.
- **Key check.**
  - Adding a provider or replacing its key runs `checkKey`.
  - On **Add**, a key the provider rejects refuses the whole add (my call). No record is created, and the Add row shows why. A provider record therefore always has a key.
  - On **Replace key**, a rejected key is not saved, the old key stays, and the card says why.
  - When the check cannot reach the provider, the key is saved with a warning and the status is `unchecked`.
  - A successful add refreshes the provider's models at once.
- **Meters.** They are read on Refresh usage, and after a turn at most once a minute.
- **Server side.** The operations live in a new `ProviderControl` beside `ControlService` (its own file under `src/engine/providers/`), and `ControlPage` composes both. `ControlService` does not change.
- **Neutrality.** Nothing on the page names a provider type in code, as for agents; the type list comes from the state.

### VS Code extension

This is client-side work, only in `src/hosts/vscode` and `src/extension.ts`.

- It reads `state.providers` from the relayed control state and registers one `ServerProvider` per provider, under its `vendor`, the way it registers accounts today. That includes the manifest vendor sync and the "reload the window" notice.
- A provider that is off or gone is no longer offered.
- **The request body (my call).** For a provider, the extension builds a body of its own, the way Copilot's BYOK OpenAI endpoint does. It does not reuse the agent `bodyOf`.
  - The messages go as the workbench gives them, with Copilot's whole system prompt, identity included. Nothing is stripped out of the user messages into `acp.chatContext`.
  - The hub's own prompt sections are not added (the notes about tools on the `hub` MCP server, the instruction-files section). A raw model gets the tools directly under their own names, so those notes would be false.
  - `acp` carries only what the provider path reads: `chatId`, `sessionKey` and `cwd`, with no `systemPrompt`. The server's rule then lets the body's own system messages pass unchanged.
  - This is a new mapping function in `src/hosts/vscode`, with tests. The agent `bodyOf` stays as it is.
- **Thinking in the reply (my call).** The server passes reply chunks through unchanged, so a stock client sees exactly what the provider sent. OpenRouter sends its thinking as `delta.reasoning`. The extension's stream reader learns to read `reasoning` as well as `reasoning_content`, as Copilot's own reader does (`getThinkingDeltaText`). `ProviderAdapter` gets no reply-chunk hook.
- The Sync Models command includes providers.
- **Known limitation.** The extension does not send thinking back in the history today (`wireMessagesOf` drops it). A DeepSeek reasoning model that requires `reasoning_content` on tool-call turns may therefore be refused when used from the VS Code picker. Fixing that is later client work. The server path already passes the field through.

### Docs

- `README.md` gets a short Key-based providers section.
- `CHANGELOG.md` gets an entry.
- `.github/copilot-instructions.md` notes that `src/adapters/providers` is server code; it already is, by folder.

## Left to the builder

- **OpenRouter's session header.** Confirm whether OpenRouter documents a per-conversation session header and what it is called. If it does, send it from `conversationId`; if not, send none.
- **The derived conversation id.** Pick how the fallback is computed. It must be stable across the turns of one conversation and must not need the agent engine.
- **Timeouts.** Choose the connect timeout, the model-list timeout (short) and the meter timeout. Chat requests have no total timeout beyond the client's.
- **Error chunk format.** Match whatever the agent path already emits when a stream fails after it has started.
- **Card styling and wording.** Follow the existing cards and the house writing style.
- **File split.** How `ProviderService`, `ProviderCatalog` and `ProviderControl` divide among files under `src/engine/providers/`, as long as the agent files listed under Anti-goals stay unchanged except where they compose the new parts.
- **Tests.**
  - A fake upstream HTTP server covers: streamed and unstreamed forwarding, tool-call deltas, `reasoning_content` both ways, the model rewrite, header injection and the override guard, usage capture and the usage-chunk drop, the system-prompt sections rule, error mapping, and abort on client disconnect.
  - Each adapter's model-list mapping is tested against recorded fixtures.
  - The meter mapping is tested.
  - `ProviderControl` add, remove, id collision, label rules and the key-check outcomes are tested.
  - The extension's provider registration is tested.
  - Every existing test passes unchanged.
