# Server-anchored chat matching

Status: design approved 2026-11-30; built on branch feat/server-anchored-matching (plan `docs/superpowers/plans/2026-11-30-server-anchored-chat-matching.md`). The corpus capture, the live check and the release (rollout step 5) are still to do. Replaces `2026-11-29-client-owned-message-profiles-design.md` (never
built). Follows `2026-11-22-client-owned-system-prompt-design.md`, which left the per-message Copilot
tag parsing out of scope.

## Why

The server must hold no knowledge of any client (`.github/copilot-instructions.md`). It still reads
Copilot's message tags in `src/engine/chat/messages.ts`, which is bundled into `dist/server.js`.

An OpenAI-style client resends the whole chat on every request; an ACP agent keeps a session and wants
only what is new. To bridge them, the server fingerprints every message and checks that what the agent
has already seen is a prefix of the request. Copilot re-wraps old user messages on every request (a new
reminder, the file open now, the mode's instructions), so the server strips what it knows to be Copilot
noise before comparing. That knowledge is Copilot's, not the server's.

The earlier design moved the noise list into a client-supplied rulebook. This one removes the need for
it: the server stops comparing the client's messages and recognises a chat by its **own outputs**,
which the client sends back unchanged.

## What the spike showed (2026-11-29)

Evidence: request dumps from VS Code Copilot Chat and Copilot CLI 1.0.112, and scripted chats against
Claude, Codex and Google through the 2.0.0 server. Notes: session file `spike-anchor-findings.md`.

- Both clients send back the server's tool-call ids (`acp-hub-<process>-<agent>-<n>`) and its reply text
  unchanged, including ids issued by an earlier server process.
- Every way a client rewrites a chat shows up as "some of the server's outputs are missing":
  - edit or retry of the last message: the history ends at the last kept reply, then the new message
    (even an unchanged retry differs, because Copilot regenerates `<current_datetime>`);
  - edit of an earlier message: everything after it, replies included, is gone;
  - a cancelled tool call: Copilot removes the call and resends from the result before it;
  - compaction: all earlier turns become one summary message, so no output of the server is left.
- Cut points in the scripted test (9 turns per agent, tools offered):

| Case | Today's cut | Claude cache | Codex cache | Google cache |
|---|---|---|---|---|
| Edit last message | after reply 2 | 98% | 0% | 48% |
| Edit middle message | after reply 1 | 69% | 0% | 49% |
| Continue after an edit | live | 98% | 93% | 52% |
| Back to the original branch | after reply 1 | 64% | 0% | 54% |
| Fork into a new chat id | after reply 1 (Google: none) | 65% | 0% | n/a |
| Edit first message | new chat | 55% | 0% | n/a |

- Codex reads 0% from the cache after any fork or new session, and Google rewinds in place at about
  50%. Both happen today and are agent-side; this design neither fixes nor worsens them.
- Google's figures are whole turns: `agy acp` reports only the sums of a turn (see
  `src/adapters/googleTranscript.ts`). About 50% is a cold first call, which reads nothing from the
  cache, averaged with warm later calls. A Google run passes when the first call after an edit reads
  0% and the calls after it read the cache again.
- **The trap.** Cutting at the *deepest* reply the request still holds would go further than today in
  two rows. For Claude that is a gain. For Google it is a loss: the deeper reply may survive only in a
  copied conversation, and a copy has a new id, which means 0% from the cache. Hence the rule below.

## Goal

The server decides continue, resume, fork or start fresh from its own outputs alone, and makes exactly
the decision it makes today in every case. Nothing in the server bundle names or parses a client's
tags. Any OpenAI-style client gets the same behaviour.

## Non-goals

- Fixing the agent-side cache misses (Codex forks, Google rewinds and cross-chat forks).
- Cutting deeper than today. That is a later, per-agent improvement (good for Claude, bad for Google).
- Changing the VS Code session key (`identity.ts`), which still hashes the chat's opening.
- The `npm` "fully restart VS Code" message in `src/core/npm.ts`: its own small fix.

## Anti-goals

- **A different decision for the same request.** Any case where the new logic picks another cut point
  than today's costs money. The decision-equivalence tests below are the gate.
- **Changing what an agent receives for a Copilot chat.** The prompt text sent for a VS Code or CLI
  chat stays what it is today.
- **Client knowledge under another name**, such as tag names moved into `registry/agents.json` or a
  server-side "default" that is Copilot's list.
- **Rebuilding every saved chat after the update** when it can be avoided (see Upgrade).

## Approaches considered

1. **Anchor on the server's own outputs (chosen).** No client knowledge at all, works for the CLI with
   nothing in between, and the spike shows the same cut points as today.
2. **Client-supplied rulebook ("message profiles", the previous design).** Works, but keeps the
   comparison of client text, needs a profile format, a delivery path, a CLI URL trick and an exact
   reproduction of today's regexes.
3. **Client tidies, server compares raw text.** The CLI has no extension in between, so CLI chats would
   miss the cache.
4. **Server guesses the noise by diffing turns.** Fragile, and after a restart there is nothing to diff.

## Design

### Anchors

An anchor is one assistant message the server itself produced, identified by:

- the hub call ids it carries (`isHubCallId`), when it has any; otherwise
- `sha256` of its text, as the server streamed it in that response.

The engine records each anchor when it sends the response, in order, per session. It also records
the key of every assistant message it hands the session in some other way: another model's reply
forwarded as the "went on without you" transcript, or a restored transcript (my call). The session's
anchors are therefore "every assistant message this session holds", not only the ones it wrote. In a
request, an assistant message is **known** when its key is one the session (or, for a fork, a saved
session) recorded. Any other assistant message is another model's reply, or calls the client made
itself (non-hub ids, no text).

Duplicate texts (two replies that both say "Done.") are fine: anchors are compared as an ordered
sequence, never looked up alone.

### The cut rule

For a chat with a live or saved session holding anchors `A = a1..an`, and the request's own outputs
`R` in order:

1. `k` = the length of the common prefix of `A` and `R`.
2. `k = n`: nothing was rewritten up to `an`. New input is every message after `an` that the session
   has not already taken (see the tail below). Continue the live session, or resume the saved one.
3. `k < n`: the chat was rewritten after `ak`. Use today's fork path at the deepest checkpoint at or
   before `ak` (`findEditFork` / `forkReuse`), with each agent's fork policy as today. `k = 0` means
   no checkpoint: new session plus transcript, as today.
4. No session under this key: today's fork search over the other saved sessions, with "the candidate's
   anchors up to the checkpoint are a prefix of `R`" in place of the message-hash prefix. Each anchor
   also carries a hash of the raw messages the session took before it (its lead), and a candidate
   counts only when the request has the same messages before each anchor. Unrelated chats can get
   replies of the same text (found live on 2026-11-30: two scripted chats whose replies were all
   "ok 1".."ok 4"), and a copy keeps its messages verbatim. The chat's own session is never held to
   leads, since a client may render its own earlier messages afresh.

**The tail (my call).** A session can already have read user messages after its last anchor: a turn
that ended before any output (stopped, or failed), or messages forwarded with tool results. The
session keeps a small "tail" record: the number of request messages after `an` it has taken, and a
hash of each one's raw text as it arrived. That is raw equality, so it holds no client knowledge.
When `k = n`, the request's messages after `an` are compared with the tail. Matching ones are skipped
and the rest is new input. A difference means the chat was rewritten after `an`, which takes step 3
at `an`. That is today's decision too, since an unchanged VS Code retry still differs in its
regenerated timestamp.

**Cut-short replies (my call).** A reply the user stopped, or a turn that failed after streaming
some text, is recorded as an anchor marked partial. If the next request carries it, it counts like any
anchor. If the client dropped it, that is not a rewrite: the comparison skips it. Whether Copilot
keeps or drops partial text is confirmed in the capture, which must include a stopped reply and a
failed turn.

The rule is: **cut at the last output the chat's current session still holds**. Anchors from other
sessions in `R` never move the cut deeper. Only the evidence changes (own outputs instead of message
hashes). The candidates, the one saved entry per key, the checkpoints, the "deepest checkpoint" choice
and every adapter's fork, rewind and restart policy stay exactly as they are.

### What disappears

All of these exist only to compare or tidy client text, and go away:

- tag stripping in `fingerprint`, `persistentFingerprints` and `isReminderOnly`;
- `settledPrefixOf`. An abandoned turn whose tool results the client rewrote leaves the anchors intact,
  so the session simply goes on;
- the `USER_REQUEST`, `ATTACHMENTS`, `TURN_STATE`, `SYSTEM_REMINDERS`, `IDE_CONTEXT`,
  `CUSTOM_INSTRUCTIONS` and `HOST_NOTIFICATION` constants and the `<skill-context>` test;
- the `messages.ts` exemption in `boundaries.test.ts`.

### What moves to the client (`src/hosts/vscode`)

The VS Code extension already sits between Copilot and the server (`wireMessagesOf` in
`requestMapping.ts` already strips its own sections). It takes over the tidying the server did, so the
agent receives the same text as today:

- **Prompt text.** Today's `promptTextOf` (keep the request, its attachments and its turn state; drop the
  rest of the wrapping) runs in the extension on every user message before sending. The server forwards
  user text as it comes.
- **Instructions.** The extension takes `<instructions>` and `<modeInstructions>` out of the user
  messages and sends them in a new neutral wire field, `acp.instructions` (text). The server keeps
  today's behaviour for it: send it to the session once, and again whenever its text changes. That is
  `customInstructionsBlock`, fed from the field instead of from tags.
- **Host additions.** Nothing: the server's structural rule below covers them.

The Copilot CLI has no extension in between. It sends its messages straight to the server, which
forwards user text as it comes. Today the CLI's forwarded text loses only `CUSTOM_INSTRUCTIONS`
(`promptTextOf` without `<userRequest>`). Whether the CLI puts `<instructions>` in user messages must be
checked in the capture (rollout step 1). If it does, decide then between forwarding them as they come
and a CLI-side setting.

### Host additions: notices and skill context

Today two kinds of user message are not treated as the user's words:

- a `<system_notification>` message (a background task finished), plus the calls Copilot made itself
  to follow it up. These are appended to the last tool result, so the pending turn keeps running
  (the 1.1.1 fix);
- a `<skill-context>` message right after a single tool result, appended to that result.

The calls and results Copilot made itself are already recognisable without tags: their ids are not hub
ids. The notice and skill text are not.

**Decided (user, 2026-11-30): a structural rule.** While a turn waits on tool results, user text that
arrives with the results of its pending calls joins that turn: it is appended to the last result
instead of ending the turn. There is no flag and no tag. Notices and skill context behave as today on
every client, the CLI included. The accepted change is that a message the user types while tools run
also joins the turn, instead of cancelling it and starting a new one. That keeps the cache, and it is
how Copilot's own tools deliver such messages. Any lead-in the server writes for it must be
client-neutral. The calls the client made itself after a notice are still forwarded with their
results, as `hostAdditionParts` does today, recognised by their non-hub ids.

Rejected: a per-message wire flag set by the client. VS Code would have kept today's behaviour
exactly, but Copilot CLI notices would have ended the pending turn.

### Saved sessions and upgrade

- `SavedSession` version 3: `history` (hashes of every client message) becomes `anchors` (hashes of
  anchor keys, in order). Checkpoints keep their agent message id, sha256 and occurrence, and record
  the anchor count they sit after.
- **Lazy upgrade of version 2 (my call).** A v2 entry's `history` holds the hash of today's
  `fingerprint` for every message it holds, user and assistant alike. For an assistant message that
  hash comes from its raw text, calls and images, so it can be recomputed without tag knowledge. The
  v2 entry's own user positions are never compared.
  - **Matching.** Wherever a v2 entry is a candidate (the chat's own key, or the fork search over
    other chats), the request is compared position by position, at the positions where the request
    has an assistant message and that lie inside the v2 history. The first position that differs, or
    the end of the shorter list, is where today's logic would find the first difference. The deepest
    checkpoint at or before it is the fork point, exactly as today. A request that reaches past the
    whole v2 history with every assistant position matching is a resume.
  - **Converting.** Once a v2 entry resumes or forks, the assistant messages of the request at the
    positions it covered become its v3 anchors (every one of them, whoever wrote it, which fits the
    "every assistant message this session holds" definition), and the entry is rewritten as v3.
  - **Fallback.** A v2 entry that never matches, in practice only when a reply itself contained one
    of the old tags, gives a new session plus transcript once for that chat.

### Wire and version

- `acp.instructions` in `AcpRequestExtras` (`wire.ts`).
- `API_VERSION` 5. The extension and server ship together, and the extension replaces an older
  detached server as it does today.

## Safety

- **Decision-equivalence tests (the gate).** A frozen copy of today's decision path (fingerprints,
  `findReusable`, `findEditFork`, `settledPrefixOf`, the divergence check) lives in a test. Request
  sequences replayed through both must give the same decision (continue, resume, fork at checkpoint N,
  or new) every time. The sequences:
  - the scripted cases of the spike table, with tools offered;
  - an abandoned turn with rewritten results; a cancelled tool call; a model switch mid-chat (another
    model's reply); compaction; a notice, and a skill load, during a pending turn;
  - a turn stopped before any output, then a new message; a retry of such a turn; a reply stopped
    mid-stream; a turn that failed after streaming text;
  - v2 saved entries: resume, edit of a middle message, and a fork into a new chat id;
  - captured real VS Code and CLI traffic (below).
- **Agent-input tests.** For VS Code, the extension's tidying run over the corpus must produce exactly
  the text today's `promptTextOf` and `customInstructionsBlock` produce (frozen copies in the extension
  tests). For the CLI, the forwarded text must match today's, apart from what the instructions decision
  above changes.
- **Corpus (my call).** There are no recordings today. Capture once with the agent setting
  `dumpRequests` (in `config.json`; turning it on restarts that agent), from a VS Code chat and a CLI
  session that cover edits, retries, a cancelled call, a skill load and a background notice. Anonymise
  the captures and commit them as fixtures.
- **Live check before release.** Rerun the spike script against all three agents; the cache figures
  must match the table above within noise.
- **Bundle scan.** `dist/server.js` contains none of the bracketed tag names (`<userRequest>`,
  `<system_notification>` and so on).

## Rollout

1. Capture the corpus. Freeze today's decision path and tidying functions as reference copies in tests.
2. Server: anchor recording, the cut rule, `SavedSession` v3 with lazy upgrade, `acp.instructions`, the
   structural rule for text arriving with tool results, API 5. The decision-equivalence tests must
   pass, apart from the accepted change for a message typed while tools run.
3. Client: the tidying and the instructions field.
4. Delete the tag constants, remove the boundary exemption, add the bundle scan.
5. Live check, then release server and extension together.

## Left to the builder

- Where anchors are recorded in the turn code, and how the anchor count travels with checkpoints.
- Whether the text key hashes the whole streamed content or each content segment, as long as it equals
  what the client sends back (verified on the corpus).
- The structure of the decision-equivalence harness.
