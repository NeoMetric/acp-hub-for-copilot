# Antigravity built-in subagents as subagent cards (AHP path)

## Why

On the AHP path, Claude's and Codex's own subagents show as subagent cards with live activity, task, model and
effort. Antigravity's own `invoke_subagent` shows as a plain tool call, and what its subagent does is never seen.
The Antigravity extension shows all of it, so the agent does expose it; the hub just never asked.

## What the agent does (probed with `agy acp` v1.5.3, logs kept in the session's `files/probe`)

- `invoke_subagent {Prompt, Role, TypeName}` returns in about 1–2 s with no output. The child runs on in the background.
- The child's conversation id is **not** in the ACP stream. About 0.2 s after the call completes, the parent's
  transcript (`brain/<parent>/.system_generated/logs/transcript.jsonl`) has a `GENERIC` step whose content says
  `Created the following subagent: { "conversationId": "<id>", … }`. It directly follows the `PLANNER_RESPONSE`
  step whose `tool_calls` hold the call, with its arguments JSON-encoded (`"Role": "\"Pinger\""`). Transcript tool
  calls carry no call id.
- `session/load {sessionId: <child>, cwd, mcpServers: []}` on the same connection streams the child's updates live,
  under the child's session id: tool calls, thought and message chunks, usage. On a child that already ran, it
  replays first. The load result's `configOptions` hold `model` (`gemini-4-hydrogen`) and `thought_level` (`high`).
- The child reports with its own `send_message` tool. The message reaches the parent at the parent's next step,
  even when the parent is busy. **`agy acp` keeps the parent's `session/prompt` open** until its subagents and
  background tasks have settled and the parent has answered. No update arrived outside a prompt in any probe.
- The child sends no explicit "finished". When it stops, the newest step of its own transcript is a
  `PLANNER_RESPONSE` with no `tool_calls`. It stays alive and can be messaged again.

## Goals

- An Antigravity `invoke_subagent` call shows as a subagent card linked to a child chat. The card has the name
  (`Role`), the task (`Prompt`), and the model and effort from the load result.
- The child chat shows the child's work live, as Claude's and Codex's children do.
- The card runs until the child stops, not until the call returns.

## Non-goals

- No new turn handling: the parent's follow-up reply already arrives inside its prompt.
- No change for Claude or Codex children, the hub's `task` tool, or the chat-completions path.

## Anti-goals

- Attaching the wrong child to a call. When the match is not certain, the call stays as it is today.
- Anything on the wire outside the AHP spec, or any client knowledge in the server.

## Approaches

- **A. Read the child id from the parent's transcript, then `session/load` it (chosen).** It was proven live by
  the probes, and the hub already reads this transcript for usage. Trade-off: it depends on the transcript's
  undocumented wording.
- **B. Ask agy's language server.** It might give structured parent/child data, but it is unprobed, may be a
  different process from `agy acp`, and couples to a private RPC.
- **C. Watch for new conversation folders.** Dropped: ambiguous with parallel subagents and other sessions.

## Design

**Agent knowledge** lives in `src/adapters/native/googleSubagents.ts` (AHP-only), as a new optional `NativeHooks`
member `subagents`:

- `childOf(parentSessionId, update, claimed)`: for a completed `invoke_subagent`, `{ sessionId, name: Role,
  task: Prompt }`, where the child id is read from the parent's
  transcript tail. It matches the `GENERIC` step that follows the planner step holding a call with the same
  arguments, skipping ids already claimed, so calls with identical arguments are taken in step order. It retries
  briefly (up to about 3 s) and gives up when nothing matches.
- `stopped(childSessionId)`: whether the child's transcript ends in a model step with no tool calls.

**Routing** lives in `src/engine/agentRuns` (`NativeClient`, `NativeSessionUpdates`):

1. When a completed `invoke_subagent` update arrives, the native client holds that completion back and asks
   `childOf`. With no child, it releases the completion unchanged, which is today's behaviour, and no card is made.
2. With a child, it registers the child in `NativeSessionUpdates` under the **agent's own call id** (no synthesized
   call) and sends a `tool_call_update` for that call carrying `subagent: { name, task }`, which makes the card. It
   then sends `session/load` with the parent's `cwd` and `mcpServers`, and buffers the child's notifications until
   the load answers.
3. It routes a `config_option_update` built from the load result's `configOptions` first, then the buffered and live
   child updates, all with `parentToolCallId` = the call id. The child chat learns model and effort before its turn
   starts, as it does for Codex.
4. When the child's updates go quiet and `stopped` is true, it releases the held completion. The parent
   turn's end releases it in any case. A child that speaks again later gets a new turn in the same chat, as other
   native children do.
5. A cancel of the parent also sends `session/cancel` to its loaded children, best effort. Closing the parent
   session forgets them.

**Wire and host:**
- `RunEventWire`'s `subagent` gains an optional `task`, which `RunService` copies from a reported `update.subagent`.
- `ChildChats.note` takes `event.subagent.task` before `input.prompt` as the first turn's message.
- Nothing else changes in `src/hosts/ahp`: the card, the child chat and its first turn use the same spec actions as
  Claude's and Codex's children (a child chat with a tool origin, the subagent content block, and `chat/turnStarted`
  with `model.id` and `config.thinkingLevel`).

## Boundaries

- Every change is on the AHP path, or is an optional field that only AHP code reads. `pathBoundary.test.ts`
  still holds, and the chat-completions tests stay unchanged.
- The server learns nothing about any client; all Antigravity knowledge stays in the AHP adapter.

## Left to the builder

- The exact quiet interval before checking `stopped`, and the retry timing of `childOf`.
- The tests: transcript parsing on fixtures cut from the probe logs, and the routing order (config first, buffered
  replay, held completion) with a fake agent.
