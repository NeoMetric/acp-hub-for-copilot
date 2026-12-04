# Usage tool on both paths: design

Status: **approved by the owner on 2026-12-04.**

## Intent

The hub already reads the plan limits of every account it serves: Claude, Codex and Antigravity through each adapter's `UsageSource`, and key-based providers (such as OpenCode Go) through `ProviderAdapter.readMeters`. Today only the control page shows them.

The owner wants agents to see them too, so a model can **choose a model or account with room left** instead of running into a limit. One tool, `usage`, offered to agents on both the chat-completions path and the AHP path, returning every account's limits in one call.

This is a first step. Other hub tools stay where they are; cache hit tracking on the AHP path is a separate design that comes after this one.

## Goals

1. A `usage` tool on the **AHP path**, as a new switchable hub tool group "Usage", next to Autopilot, Subagents and Sessions.
2. The same tool on the **chat-completions path**, behind its own chat-completions setting.
3. One call returns **every enabled account**, agent accounts and key-based providers alike: its limit windows (percent used, reset time), whether it has plan limits at all, and how old the reading is.
4. Entries are keyed by the **same account id the model list uses** (`SubagentModel.agent` on AHP), so a model can line a reading up with the models it could pick.
5. The tool **never waits on a slow read**. It answers from what the hub already holds and refreshes stale readings in the background.
6. `AGENTS.md` names the usage tool's description as allowed model text on both paths, and records that it is the chat-completions path's one hub tool.

## Non-goals

- Cache hit rates in the tool, and cache hit tracking on the AHP path (the next design).
- Any other hub tool on the chat-completions path (Autopilot, Subagents, Sessions stay AHP-only).
- The tool for chats that go straight to a key-based provider over `/v1/chat/completions` (`providerRoute`): those pass the client's tools through to the provider API, with no bridge the hub could answer on. Providers still **appear in** the tool's answer.
- Token history from the usage ledger.
- Changing how or when the control page reads usage.

## Anti-goals

- The account list, or anything else that changes, in the tool's name, description or schema. It would break the prompt cache on both paths whenever an account is added, removed or signed in.
- A tool call that blocks on starting an agent or on a 45-second read.
- Client knowledge in the server, or anything new on the AHP wire. The tool lives between the hub and the agent over the hub's MCP bridge; AHP clients see it only as an ordinary tool call of the agent.
- With the chat-completions setting off, any difference at all on that path.
- API keys, tokens or other credentials in the answer.

## Constraints

- `AGENTS.md`: the two paths stay apart (`test/unit/pathBoundary.test.ts`); a change for one path leaves the other byte-for-byte the same; the server stays client-neutral; the AHP path reads no agent setting and no common setting; settings of one path never affect the other.
- Plan-limit readings are account state, and accounts are shared by both paths. Reading them from either path is fine; the code that reads them must sit outside both paths' folders.
- The model text the hub writes stays neutral.

## Approaches

- **A. One tool, everything in the answer (chosen by the owner).** `usage` with an optional filter; with no input it returns every account. One call compares them all; the description never changes.
- **B. Two tools, list then read.** `list_usage_accounts`, then `usage(account)` per account. Comparing *n* accounts costs *n*+1 calls.
- **C. One tool with the accounts in its description or schema enum.** The tool text changes with the accounts, which breaks the prompt cache.

The owner chose A.

## Design

### 1. The shared reader

A new module beside the usage ledger (`src/engine/usage/`, which is neither path) builds a **usage snapshot** from the two stores that already exist:

- agent accounts: `ControlService.usage(accountId)` (`UsageState` from `UsageStore`);
- key-based providers: `ProviderControl.meters(id)`.

It covers every **enabled** account (the shared on/off switches). For each it returns only plan-limit data: `windows`, `note`, status, error text and `fetchedAt`. It never returns `extraWindows`, `lastModelCall` or `cacheMisses`: those are chat-completions cache figures and stay out of this design.

Composition (`src/composition/headless.ts`) builds one reader and hands it to both paths through their deps. Neither path imports `engine/chat`, `engine/control` or `engine/providers` for it.

**Freshness.** Reading a snapshot never waits, and **never starts an agent** (the owner's choice). For each account whose reading is older than `FRESH_MS` (60 s) or missing, it starts the account's existing refresh with `force: false` and does not await it, but only when that refresh is cheap:

- a key-based provider: always (`ProviderControl.refreshMeters`, one HTTP request);
- an agent account: only while the process that reads its usage is already running. Today that is the chat-completions process and its warm session (`ControlService.refreshUsage` → `prepareAgent` / `askAgent`). Composition hands the reader a neutral "is this account's usage reader running" check. An AHP process of the same account doesn't count, because it can't take the read.

An idle agent account returns its last reading with its age. If there has never been one since the hub started (readings live in memory), it returns `status: "idle"` with no windows. The stores already dedupe reads in flight and keep the last good reading on failure. Designer's call: an account whose source is `onDemandOnly` is not refreshed by the tool, matching the page's rule that such reads run only when the user asks.

### 2. The tool

Name `usage`. One optional input, `accounts`: a list of account ids to limit the answer to. No input means all.

Description (neutral, fixed; the builder may polish the wording, not the meaning): it reports the plan limits of every account the hub serves (for each account, how much of each limit window is used and when it resets) so a model or account with room left can be chosen. Accounts without plan limits say so.

Result: JSON text, one entry per account, in the order the page lists them:

| Field | Meaning |
|---|---|
| `account` | The account id, the same value the model list uses for the account (`SubagentModel.agent`). |
| `name` | The account's display name. |
| `kind` | `agent` or `provider`. |
| `status` | `ok`, `loading`, `idle` (agent not running and never read), `unavailable`, `unsupported`, `signedOut` or `error`. |
| `windows` | `[{ label, usedPercent, resets? }]`, as the page shows them. Empty when the account has no plan limits. |
| `note` | Present when the source explained something, such as "billed per token". |
| `error` | Present when the last read failed. |
| `ageSeconds` | Age of the reading; absent when there has never been one. |

An unknown id in `accounts` is returned as an entry with `status: "unknown"`, not as an error, so one typo doesn't lose the rest.

### 3. AHP path

- A hub tool group `usage`, label "Usage", **switchable**, on by default, registered by composition (or `RunService`'s constructor) with the shared reader passed in. `toolsFor` offers the tool at **every depth**, since a subagent may choose models too.
- It appears in Settings → Agent host → each panel's "ACP Hub" section with a switch, stored in `offHubGroups` like Sessions. Nothing new is needed on the page beyond the registration.
- A hub tool wins over a client tool of the same name, as for every group.
- The tool doesn't confirm itself; it follows the chat's approval picker like any other tool.

### 4. Chat-completions path

- A new chat-completions setting, `usageTool`, boolean, **on by default**, in `registry/agents.json` `commonSettings` (so it is stored per agent type, `agents.<type>.usageTool`, and drawn in Settings → Chat completions like the other common settings). Label "Usage tool"; help text says the agent gets a tool that reports the plan limits of every account, so it can pick one with room left.
- `ChatService.createChatSession` adds the tool's `ToolDef` to the tools it registers on the bridge when **all** of these hold:
  - the setting is on;
  - the request carries at least one client tool (a request with none is the client's own, such as a title, and stays exactly as today);
  - no client tool has the same name. **On this path the client's tool wins**, because the client owns the tool loop here.
- `systemPromptAppend` is still decided by the **client's** tool count, never by the list that includes `usage`.
- `executeTool` answers a call to the hub's `usage` in the server, from the shared reader, and never hands it to the client. The agent continues its turn; the client sees only the text the agent writes. The server log records the call.
- A chat whose saved session is resumed or forked gets the tool like a new one. Turning the setting on or off applies to sessions opened after the change.
- **The tool sits outside the client's tool set** (designer's call). Whether a session has it is a per-session flag fixed when the session opens. Every place that sends the tool list to the bridge (`createChatSession`, and `applyTools` → `bridge.updateTools` on each request) appends it when the flag is set. Everything that compares or hashes tools (`openedTools`, `toolsDiffer`, `toolsHash`, saved-session matching in `findReusable`) keeps seeing only the client's tools. So turning the setting on or off never invalidates a saved session or reopens a live one.

The chat-completions path keeps its own copy of the tool's definition and call handling; only the reader is shared.

### 5. `AGENTS.md`

- AHP model text: "…the descriptions of its own tool groups (Autopilot, Subagents, Sessions, Usage)…".
- Chat-completions path: the bare-bridge rule stays, with one stated exception: the hub's `usage` tool, behind the chat-completions setting `usageTool`, with neutral text. No other hub tool is added to this path.

## Tests

- **Reader:** merges agent accounts and providers; leaves out disabled accounts; never includes cache figures; returns without awaiting a slow refresh; starts a refresh only for stale or missing readings, never for `onDemandOnly` sources, and never for an agent account whose usage reader isn't running (no process is started); an idle agent never read returns `idle`; a provider is refreshed when stale; unknown ids come back as `unknown`.
- **AHP:** the Usage group is offered at depth 0 and deeper; switched off for an account, that account's next run doesn't get it; Autopilot, Subagents and Sessions keep exactly their definitions and order.
- **Chat completions, setting off:** registered tools, session prompt and prompt hash are identical to today for the same request.
- **Chat completions, setting on:** the tool is registered; a request with no client tools gets no tool and the same prompt as today; a client tool named `usage` wins and the hub's is not registered; a call to `usage` is answered in the server and never reaches the client as a tool call.
- `pathBoundary.test.ts` passes; existing chat-completions tests pass untouched.

## Left to the builder

- File and type names for the reader and the snapshot.
- Exact wording of the description and the setting's help text, within the meaning above.
- Whether the AHP group is registered in composition or in `RunService`'s constructor.
- How `status` is derived from `UsageState` and the provider's meter state (for example `signedOut` from `signedIn === false`).
- `CHANGELOG.md` entry and README lines.
