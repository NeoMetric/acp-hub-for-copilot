# Server-anchored chat matching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server decides continue, resume, fork or start fresh from its own outputs alone, makes today's decision in every case, and no server file names or parses a client's tags.

**Architecture:** Each response the engine streams becomes an *anchor* (its hub call ids, else a hash of its text). A chat's live or saved session holds its anchors in order plus a small *tail* of raw message hashes taken after the last one. The cut rule compares those with the request; everything that only existed to compare or tidy Copilot text leaves the engine. The VS Code extension tidies user text before sending and sends the instructions in a new wire field.

**Tech Stack:** TypeScript, vitest, esbuild. Commands: `npx vitest run <path>`, `npm run typecheck`, `npm run lint`, `npm run compile`.

**Spec:** `docs/superpowers/specs/2026-11-30-server-anchored-chat-matching-design.md`

## Global Constraints

- The server bundle (`src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http`, and the `src/core` files they import) names no client and parses no client tag (`.github/copilot-instructions.md`).
- Same decision as today for the same request. The only accepted change: user text arriving with the results of a pending turn's calls joins that turn.
- Same agent input as today for a VS Code chat.
- `API_VERSION` = 5. `SAVED_SESSION_VERSION` = 3. Version 2 entries upgrade lazily; none is rebuilt when it can be matched.
- Cut at the last output the chat's current session still holds; never deeper.
- Hub call ids keep the prefix `acp-hub-` (`isHubCallId`).
- Work on branch `feat/server-anchored-matching`; commit per task; trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Decisions this plan adds to the spec

- **Trailing messages the client will not resend (`acp.transientTail`).** Copilot ends some requests with a user message holding only a `<system_reminder>` (deferred tools) and leaves it out of the next request. Today `persistentFingerprints` drops it by tag. The spec removes that and does not replace it, so after a turn with no output the next request would read as a rewrite. New neutral wire field `acp.transientTail` (number): how many messages at the end of this request the client will not send again. The server still forwards them, but keeps them out of the tail. The extension sets it with the moved `isReminderOnly`. A client that sends nothing gets 0.
- **Anchor matching is in-order search, not common prefix.** Walk the session's anchors and find each one in the request after the previous match. A partial anchor that is missing is skipped; any other anchor that is missing stops the walk. This equals the spec's common prefix over known messages, except when another model's reply has the same text as an anchor, where it continues instead of forking.
- **Text key.** `sha256` of the response text with all whitespace removed, so text-part joins and trailing newlines on the client side do not matter. A response that carried tool calls is keyed on its call ids, in order.
- **Equivalence harness = goldens recorded on today's code.** Before any `src` change, scripted chats run through the real `ChatService` over a scriptable fake agent. The harness records every agent operation and prompt into JSON goldens. Later tasks must reproduce them. The frozen reference is the recorded behaviour, so no copy of the old code is kept.
- **Empty user messages keep their place.** When the extension's tidying empties a user message, it sends it with empty text. The server keeps such a message (today it drops it), so positions match today's and version 2 entries still match.

## Review Focus

1. **A turn with no output, then a new message, with deferred tools on.** Expect the session to continue as today (the transient tail covers it); scenario `stop-before-output-deferred` in Task 1.
2. **A reply that contains text the extension strips** (`<environment_info>` quoted in a reply). Its anchor will not match, so expect a fork at the previous checkpoint rather than a crash or a fresh session; test in Task 4.
3. **Two chats whose replies have identical text** ("Done."), and a fork search over them. Expect the candidate with the deeper checkpoint, as today; test in Task 5.
4. **A version 2 entry whose reply contained an old tag.** Expect a new session plus transcript once, then version 3 from there; test in Task 5.
5. **Copilot CLI with `<instructions>` in user messages.** Forwarded as they come (the spec's fallback); scenario `cli-instructions` in Task 1 records today's input, and Task 10 re-blesses it as an accepted change.

---

### Task 1: Equivalence harness and goldens on today's code

**Files:**
- Create: `test/unit/engine/equivalence/fakeAgent.ts`: a scriptable agent (`AgentApi`). Each turn follows a script step: `say(text)`, `call(name)` (through the bridge's `execute`, so the engine issues a hub id), `stopAfter(text)`, `failAfter(text)`, `silent()`.
- Create: `test/unit/engine/equivalence/client.ts`: a simulated client that builds each request from what the engine streamed, in two modes:
  - `vscode`: user turns wrapped as Copilot does: `<context><current_datetime>…</context>`, `<reminderInstructions>`, `<userRequest>`, plus an `<instructions>` message. Old messages get a fresh `<system_reminder>` on every request, and a trailing reminder-only message when `deferredTools` is on;
  - `cli`: plain text, with an `<ide_selection>` that changes per request.
  - Operations: `send`, `editLast`, `editAt(n)`, `retry`, `forkTo(chatId)`, `compact`, `cancelCall`, `abandonWithRewrittenResults`, `notice`, `skillLoad`, `otherModelReply`, `typeWhileToolsRun`, `reload()` (a new `ChatService` over the same state).
- Create: `test/unit/engine/equivalence/scenarios.ts`: the spec's sequences, one exported `Scenario` each.
- Create: `test/unit/engine/equivalence/equivalence.test.ts`: runs every scenario for `claudeAdapter`, `codexAdapter` and `googleAdapter`. It compares against the golden, or writes it when `UPDATE_GOLDENS=1`.
- Create: `test/fixtures/equivalence/<scenario>.<agent>.json`: the goldens.

**Interfaces:**
- Produces: `interface Scenario { name: string; mode: 'vscode' | 'cli'; steps: Step[] }`. `interface Golden { requests: Array<{ op: string; prompt: string[] }>; savedAt?: Record<string, unknown> }`. `op` is one of `new`, `resume:<sid>`, `fork:<source>@<messageId>#<occurrence>`, `continue`, `tool-continue`, `error:<message>`. Hub ids are normalized to `hub-<n>` in order of issue, and session ids to `s<n>`/`f<n>`.
- Produces: `savedAt` snapshots of `acpHub.savedSessions.<agent>` taken at each `reload()`, so that Task 5 can seed version 2 entries.

- [ ] **Step 1: Write the scenarios.** One per bullet of the spec's Safety section. Each runs in the `vscode` mode, and the starred ones also run in `cli`:
  - `edit-last`*, `edit-middle`*, `continue-after-edit`, `back-to-original`, `fork-new-id`*, `edit-first`;
  - `abandoned-rewritten-results`, `cancelled-call`, `model-switch`, `compaction`, `notice-pending`, `skill-pending`;
  - `stop-before-output`*, `stop-before-output-deferred`, `retry-no-output`, `stopped-mid-stream`, `failed-after-text`;
  - `v2-resume`, `v2-edit-middle`, `v2-fork-new-id` (each is a `reload()` after two turns);
  - `mode-switch`, `tool-toggle`, `typed-while-tools-run`, `cli-instructions`.
- [ ] **Step 2: Record the goldens on unchanged `src`.** Run: `$env:UPDATE_GOLDENS=1; npx vitest run test/unit/engine/equivalence; Remove-Item Env:UPDATE_GOLDENS`. Expected: the run passes and writes one JSON file per scenario and agent.
- [ ] **Step 3: Check that the goldens are stable.** Run: `npx vitest run test/unit/engine/equivalence` twice. Expected: PASS both times with no file changes (`git status` clean under `test/fixtures/equivalence`).
- [ ] **Step 4: Commit.** `test: record today's chat-matching decisions as goldens`

### Task 2: Anchor primitives

**Files:**
- Create: `src/engine/chat/anchors.ts`
- Test: `test/unit/anchors.test.ts`

**Interfaces:**
- Produces:
  - `interface AnchorRecord { readonly key: string; readonly partial?: true }`, where `key` is `shortHash` of the anchor key;
  - `anchorKeyOfResponse(text: string, callIds: readonly string[]): string | undefined` returns `calls:<id,id>` when there are calls, else `text:<sha256 of text without whitespace>`, else `undefined`;
  - `anchorKeyOfMessage(message: ChatMessage): string | undefined` is the same rule over an assistant message's `tool-call` ids and `textOf`, and is `undefined` for any other role;
  - `rawFingerprintOf(message: ChatMessage): string`: `system` for a system message, otherwise `shortHash` of the role, raw text, `imageFingerprint` and the call/result ids (today's `fingerprint` without tag stripping);
  - `interface AnchorMatch { readonly held: number; readonly complete: boolean; readonly position: number }`, where `held` is the index in the anchors of the last one found + 1, and `position` is the request index right after it (0 when none is found);
  - `matchAnchors(anchors: readonly AnchorRecord[], messages: readonly ChatMessage[]): AnchorMatch`, which uses the in-order search above;
  - `takeTail(tail: readonly string[], messages: readonly ChatMessage[], from: number, transient: number): number | undefined` returns the index where new input starts, or `undefined` for a rewrite: the tail is not a prefix of `messages[from, length - transient)`, or the request adds nothing past it.

- [ ] **Step 1: Write failing tests:**
  - `keys a response with calls by its ids and one without by its text`: `anchorKeyOfResponse('a b', [])` equals `anchorKeyOfResponse('ab\n', [])`, and `anchorKeyOfResponse('x', ['acp-hub-1'])` is `calls:acp-hub-1`;
  - `finds every anchor in order, skipping a dropped partial`: anchors `[a, b(partial), c]` against messages holding a and c gives `{ held: 3, complete: true }`;
  - `stops at the first missing anchor`: `[a, b, c]` against a and c gives `{ held: 1, complete: false }`;
  - `continues past another model's reply with the same text`: `[a, b]` against `a, a', b` gives `{ held: 2, complete: true }`;
  - `takes the tail and starts after it`;
  - `reads a request that adds nothing as a rewrite`;
  - `leaves transient messages out of the tail comparison`.
- [ ] **Step 2: Run and confirm they fail.** `npx vitest run test/unit/anchors.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/engine/chat/anchors.ts`.**
- [ ] **Step 4: Run and confirm they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(engine): anchor keys and matching`

### Task 3: Record anchors and tail in sessions

**Files:**
- Modify: `src/engine/chat/types.ts`: `ChatSession.history` becomes `anchors: AnchorRecord[]` and `tail: string[]`; `Reuse.history` becomes `anchors: readonly AnchorRecord[]` and `tail: readonly string[]`.
- Modify: `src/engine/chat/turns.ts`: `drive` wraps the response sink to collect the text and the tool-call ids sent through it. When the response ends it appends `anchorKeyOfResponse` as an anchor (`partial` when the request was aborted or the turn failed) and clears `session.tail`.
- Modify: `src/engine/chat/checkpoints.ts`: `Checkpoint` gains `readonly anchors: number` (how many anchors the session holds there, including this turn's last). `messages` stays for version 2 entries only.
- Modify: `src/engine/chat/ChatService.ts`: add `recordTaken(session, messages, from, end, transcriptFrom?)`. It appends the keys of the assistant messages in `[transcriptFrom, lastUser)` as anchors, and the raw fingerprints of the other taken messages to the tail.
- Test: `test/unit/turns.anchors.test.ts`

**Interfaces:**
- Consumes: Task 2.
- Produces: `session.anchors`, `session.tail`, `Checkpoint.anchors`, `recordTaken`.

- [ ] **Step 1: Write failing tests.**
  - `records one anchor per response, keyed on its calls, then on its text`;
  - `marks the anchor of a stopped reply partial`;
  - `records no anchor for a response that sent nothing`;
  - `records the replies of a restored transcript as anchors`;
  - `gives the checkpoint the anchor count`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** On failure, the tail is cut back to the messages before `lastUser`, which is today's `fingerprints.slice(0, lastUser)` rule.
- [ ] **Step 4: Run them and confirm they pass.** Then run `npm run typecheck`. Expected: errors only at the call sites of `history`, which Task 5 replaces.
- [ ] **Step 5: Commit together with Task 5.** The tree does not compile between them.

### Task 4: The cut rule for a live session

**Files:**
- Modify: `src/engine/chat/ChatService.ts:345-470`: replace `persistentFingerprints`, `diverged`, `settledPrefixOf` and `markSeen`.
- Modify: `src/engine/chat/messages.ts`: delete `persistentFingerprints`, `isReminderOnly`, `diverged`, `settledPrefixOf` and `fingerprint`.
- Test: `test/unit/engine/cutRule.test.ts`

**Interfaces:**
- Consumes: `matchAnchors`, `takeTail`, `recordTaken`; `request.transientTail` from Task 7 (0 until then).
- Produces: `cutOf(session: ChatSession, messages: readonly ChatMessage[], transient: number): { kind: 'continue'; start: number } | { kind: 'rewrite'; held: number }`.

- [ ] **Step 1: Write failing tests.**
  - `continues a chat whose anchors and tail are all present`;
  - `rewrites at the last held anchor when a reply is gone`;
  - `rewrites at the last anchor when the tail differs`;
  - `forks when a reply holds text the client strips` (Review Focus 2).
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement `cutOf` and route `respond` through it.**
  - `continue` sets `startIndex = start`;
  - `rewrite` calls `findEditFork` with `held` (Task 5) and otherwise opens a new session, as today;
  - `restoreContext` stays "the session holds no anchors and no tail".
- [ ] **Step 4: Run it, and run the equivalence suite.** `npx vitest run test/unit/engine/cutRule.test.ts test/unit/engine/equivalence`. Expected: the live-session scenarios pass. The reload and fork scenarios fail until Task 5.
- [ ] **Step 5: Commit together with Task 5.**

### Task 5: Saved sessions version 3 and the lazy upgrade

**Files:**
- Modify: `src/engine/chat/sessionStore.ts`: `SAVED_SESSION_VERSION = 3`. `SavedSession` gains `anchors?: readonly AnchorRecord[]` and `tail?: readonly string[]`, and keeps `history` for v2. `findCheckpoint` and `findForkSource` take a `ReuseView` (below).
- Create: `src/engine/chat/legacyMatch.ts`: version 2 matching. It contains `legacyAssistantHash(message)` = `shortHash(`2:${textOf}:${imageFingerprint}:${call ids}`)` (today's assistant fingerprint, which strips nothing from an assistant message without tags), plus `matchV2(entry, messages): { firstDifference: number; resumes: boolean }` and `upgradeV2(entry, messages, upTo): SavedSession`.
- Modify: `src/engine/chat/reuse.ts`: `findReusable`, `findEditFork`, `forkReuse` and `rememberSession` in anchor terms.
  - v3: resume when `matchAnchors(...).complete` and `takeTail` continues. Otherwise fork at the deepest checkpoint whose `anchors ≤ held`, whose anchor lies before `lastUser`, and whose anchors through it are found in the request.
  - v2: the same choices from `matchV2`, then `upgradeV2` and save.
- Test: `test/unit/sessionStore.test.ts`, `test/unit/legacyMatch.test.ts`

**Interfaces:**
- Consumes: Tasks 2-4.
- Produces: `interface ReuseView { held: number; complete: boolean; position: number; lastUser: number }`. `Reuse` carries `anchors`, `tail` and `startIndex`.

- [ ] **Step 1: Write failing tests.**
  - `resumes a v2 entry whose replies are all in place, and saves it as v3 with the request's replies as anchors`;
  - `forks a v2 entry at the deepest checkpoint before the first changed reply`;
  - `finds a v2 fork source for a new chat id`;
  - `starts fresh once for a v2 entry whose reply held an old tag, then matches as v3` (Review Focus 4);
  - `prefers the deeper checkpoint across two candidates with identical reply text` (Review Focus 3).
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** Seed the `v2-*` scenarios from the `savedAt` snapshots in their goldens.
- [ ] **Step 4: Run the tests and the equivalence suite.** `npx vitest run test/unit/sessionStore.test.ts test/unit/legacyMatch.test.ts test/unit/engine/equivalence`. Expected: every scenario passes except `typed-while-tools-run`, `notice-pending`, `skill-pending` and `cli-instructions` (Tasks 6-8).
- [ ] **Step 5: Fix the existing suites.** In `test/unit/engine/forkChats.test.ts`, `continuation.test.ts`, `chatService.test.ts`, `chatWire.test.ts`, `sessionOwners.test.ts` and `test/unit/server.test.ts`, echo the agent's own replies and call ids instead of made-up `answer N` text. Hand-written saved entries become v3 entries, or stay v2 where a test is about v2. Run `npm test`. Expected: PASS, apart from the four scenarios above.
- [ ] **Step 6: Commit Tasks 3-5.** `feat(engine): match chats on the server's own outputs`

### Task 6: Text that arrives with tool results joins the pending turn

**Files:**
- Modify: `src/engine/chat/messages.ts`:
  - `hostAdditionsOf` becomes `clientCallsOf(messages, from)`: after the session's last held anchor, the assistant messages with only non-hub calls and no text, plus the result messages of those calls, provided no assistant message after the anchor has text;
  - delete `isHostNotification`, `HOST_NOTIFICATION`, `skillContextAfterReply` and `userWordsAfterReply`;
  - `firstUserWordsIn` and `firstMessageAfterReply` use `clientCallsOf`.
- Modify: `src/engine/chat/heldCalls.ts`: `resolveToolResults` appends to the last settled result, in message order, every user text (trimmed) and image after the last held anchor that is not a tool result. Then it appends the `clientCallsOf` parts, worded as `hostAdditionParts` words them today.
- Modify: `src/engine/chat/ChatService.ts`: drop the `userWords` gate and the skill-context error from the continuation branch. A request that settles a pending call continues the turn. The late-results branch keeps today's rule (text without a settled call starts a new turn).
- Test: `test/unit/heldCalls.test.ts`

- [ ] **Step 1: Write failing tests.**
  - `appends a notice and the calls the client made for it to the last result`;
  - `appends text after a single result to that result`;
  - `appends a message typed while tools ran to the last result instead of ending the turn`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the equivalence suite.** Expected: `notice-pending` and `skill-pending` match their goldens. `typed-while-tools-run` differs only as the accepted change; re-bless it with `UPDATE_GOLDENS=1` for that file alone, and review its diff in the commit.
- [ ] **Step 5: Commit.** `feat(engine): text that comes with tool results joins the pending turn`

### Task 7: Wire fields and API 5

**Files:**
- Modify: `src/hosts/http/wire.ts`: `AcpRequestExtras` gains `instructions?: string` and `transientTail?: number`; `API_VERSION = 5`.
- Modify: `src/engine/model/chat.ts`: `ChatRequest` gains `readonly instructions?: string` and `readonly transientTail?: number`.
- Modify: `src/hosts/http/server.ts`:
  - `acpExtrasOf` reads both fields (`transientTail` only as a non-negative integer);
  - `chatRequestOf` copies them into the request;
  - `partsOf` keeps a `user` message with empty string content as one empty text part.
- Modify: `src/engine/chat/assemble.ts`: the instructions block comes from `request.instructions` (sent once, and again when its hash changes). `customInstructionsBlock` is deleted.
- Test: `test/unit/engine/wire.test.ts`, `test/unit/server.test.ts`, `test/unit/assemble.test.ts`

- [ ] **Step 1: Write failing tests.**
  - `reads acp.instructions and acp.transientTail`;
  - `keeps an empty user message in its place`;
  - `forwards the instructions once and again when they change`;
  - `reports apiVersion 5`.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them and confirm they pass.**
- [ ] **Step 5: Commit.** `feat(wire): instructions and transient tail fields, API 5`

### Task 8: The VS Code extension tidies user text

**Files:**
- Create: `src/hosts/vscode/messageTidy.ts`, pure string functions with no `vscode` import, moved from the engine unchanged:
  - `promptTextOf(text: string): string`;
  - `instructionsOf(userTexts: readonly string[]): string | undefined` (today's `customInstructionsBlock` over text);
  - `isReminderOnly(text: string): boolean`.
- Modify: `src/hosts/vscode/requestMapping.ts`:
  - `wireMessagesOf` runs `promptTextOf` on each user text after `stripHostSections`, and sends an emptied message as empty text instead of dropping it;
  - `bodyOf` sets `acp.instructions` from the raw user texts, and sets `acp.transientTail` to 1 when the last message is reminder-only.
- Modify: `src/engine/chat/messages.ts`: `promptTextOf` is deleted; `toAcpContentBlocks` and `toTranscriptBlock` forward user text as it comes.
- Test: `test/unit/messageTidy.test.ts`: frozen copies of today's `promptTextOf` and `customInstructionsBlock`, checked against the new functions over the Task 1 `vscode` messages and every user message in `test/fixtures/equivalence`. `test/unit/requestMapping.test.ts` adds `sends an emptied message in its place` and `sets transientTail for a trailing reminder`.

- [ ] **Step 1: Write failing tests.**
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement.** Make the harness's `vscode` mode tidy through `messageTidy.ts` and set both fields, as the extension does.
- [ ] **Step 4: Run them and the equivalence suite.** Expected: every `vscode` scenario matches its golden (`typed-while-tools-run` as re-blessed). In `cli-instructions`, only the forwarded instruction text differs. Re-bless it and note it in the commit.
- [ ] **Step 5: Commit.** `feat(vscode): tidy user text and send the instructions in the request`

### Task 9: Remove the tags from the server and prove it

**Files:**
- Modify: `src/engine/chat/messages.ts`: delete `USER_REQUEST`, `ATTACHMENTS`, `TURN_STATE`, `SYSTEM_REMINDERS`, `IDE_CONTEXT`, `CUSTOM_INSTRUCTIONS` and `HOST_NOTIFICATION`, and every comment that names a Copilot tag.
- Modify: `test/unit/engine/boundaries.test.ts`: drop the `messages.ts` exemption, and add `userRequest|system_notification|system_reminder|skill-context|reminderInstructions|ide_selection|ide_opened_file|attachments>|<instructions>` to `hostKnowledge`.
- Create: `test/unit/serverBundle.test.ts`: builds `dist/server.js` (`node esbuild.js`) and asserts that it contains none of `<userRequest>`, `<system_notification>`, `<system_reminder>`, `<skill-context`, `<modeInstructions>`, `<instructions>`, `<attachments>`, `<context>` or `<reminderInstructions>`.

- [ ] **Step 1: Write the failing tests.** The boundary test fails on `messages.ts`.
- [ ] **Step 2: Delete the constants.** Run `npm run typecheck`. Expected: no errors.
- [ ] **Step 3: Run all checks.** `npm run lint; npm test; npm run compile`. Expected: all PASS.
- [ ] **Step 4: Commit.** `refactor(engine): the server reads no client tags`

### Task 10: Corpus, live check, release (needs the user)

- [x] **Step 1 (user): Capture real traffic.** Turn on `dumpRequests` for one agent (this restarts it). In VS Code, run a chat with an edit, a retry, a cancelled call, a skill load, a background notice, a stopped reply and a failed turn. Do the same in a Copilot CLI session. Turn the setting off afterwards.
  - Done 2026-11-30 with Claude: 43 requests over three chats (VS Code, Copilot CLI, and a VS Code chat forked into a new id), with skill loads, parallel calls, edits and replies the client dropped. No failed turn, stopped reply or cancelled call reached the log.
- [x] **Step 2: Anonymise the captures.** Commit them under `test/fixtures/corpus/` and add `test/unit/engine/equivalence/corpus.test.ts`, which replays them through both client modes. The fake agent replays each turn's outputs from the next captured request, and captured hub ids are mapped to issued ids in order of issue. Also confirm the open points of the spec: does Copilot keep or drop partial text, and does the CLI put `<instructions>` in user messages?
  - `npm run corpus` (`scripts/corpus-from-dumps.mts`) writes the fixture: placeholders for every text, result and path, each request's reply as a later request kept it, and the decision the live server logged. The dumps are the server's requests, already tidied by the extension, so the replay needs no client mode. The test fails when end-of-turn anchors are dropped or the shallowest checkpoint is taken.
  - Open points: a reply cut off by a new message is dropped, and so was a finished one the user moved past. Neither client put `<instructions>` or a trailing reminder-only message in the requests; this Copilot build sends the instructions in the system prompt.
- [ ] **Step 3: Run the live check.** Rerun the spike script against Claude, Codex and Google. The cache figures must match the spec's table within noise.
- [ ] **Step 4: Release.** Bump the version and update `CHANGELOG.md`, then ship the server and the extension together.
