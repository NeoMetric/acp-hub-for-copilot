# Client-owned message profiles

Status: design, not started. Follows `2026-11-22-client-owned-system-prompt-design.md`, which left this
out of scope ("The Copilot tag parsing in the per-message path … is a separate project with its own cache
questions").

## Why

The server must hold no knowledge of any client (`.github/copilot-instructions.md`). It still reads
Copilot's message tags in `src/engine/chat/messages.ts`, which is bundled into `dist/server.js`.

It reads them because of how the two sides talk:

- An OpenAI-style client (Copilot) is stateless: every request sends the whole conversation again.
- An ACP agent is stateful: it keeps a session and wants only the new message.

To bridge them, the server fingerprints every message of each request and checks that the fingerprints
it already gave the agent are a prefix of the new list. A match sends only the new messages to the live
session, which is fast, cheap and keeps the provider's prompt cache. A mismatch is an edit: fork, rewind
or replay.

Copilot re-wraps old messages on each request (a new reminder, the file open now, the mode's
instructions). Compared as raw text, every turn would look like an edit, so the server strips what it
knows to be noise before fingerprinting. It also uses the tags to replay old chats tidily, to send an
attachment once, to keep a turn running when a background-task notice arrives (1.1.1), and to find skill
context. That knowledge is Copilot's, not the server's.

## Goal

The server keeps all of that behaviour but learns it from a rulebook ("message profile") the client
supplies. The server bundle holds no tag names. A request without a profile is plain text.

## Non-goals

- Changing what any agent receives for a Copilot chat. With the Copilot profiles the server must do
  exactly what it does today.
- Trimming each profile to only the tags its client really sends. That is a later, separate change.
- The rest of the client-neutral cleanup. The `npm` "fully restart VS Code" message in `src/core/npm.ts`
  is its own small fix.

## Anti-goals

- **A fingerprint that changes.** Fingerprints are saved with each session (`acpHub.savedSessions.*`,
  checkpoints). If one byte differs, every saved chat misses the cache or stops resuming after the
  update. The switch must be byte-identical for Copilot traffic.
- **Client knowledge under another name**, such as a "default profile" in the server that is Copilot's
  list, or tag names in `registry/agents.json`.
- **Regressing the Copilot CLI.** The CLI talks to the server directly, with no extension in between.

## Approaches considered

1. **Client-supplied rulebook (chosen).** The server gets a generic block parser and a fixed set of roles.
   The client writes its rules (tag to role) as data, and each request names its profile. This is the
   only option that covers both Copilot apps, keeps the cache, and leaves the server with no client
   knowledge. It is the same pattern as 1.2.0's client-owned system prompt.
2. **Client tidies, server compares exactly.** The extension strips noise before sending, and the server
   compares raw text. This works for VS Code, but the Copilot CLI has nothing in between to tidy, so CLI
   chats would lose the cache and the notice handling.
3. **Server guesses the noise by diffing turns.** No client knowledge is needed, but it is fragile, and
   after a restart there is nothing to diff against, so saved chats would miss the cache.
4. **Move the Copilot knowledge into its own server module.** It is tidier, but it is still client
   knowledge in the server bundle.
5. **Drop the handling for the CLI.** That means slower and more expensive CLI chats.

## Design

### Roles (server vocabulary)

The server knows these roles and nothing else:

| Role | What the server does |
|---|---|
| `request` | The user's own words. When a message has one, replaying it keeps only its attachments, its turn state and this. |
| `attachment` | Kept in replays; the same block is sent once. Its contents never count as instructions. |
| `turnState` | Sent with its own turn only. |
| `volatile` | Removed before fingerprinting. A trailing user message made only of these is not part of the chat. |
| `instructions` | Sent once per chat through the custom-instructions block, and removed before fingerprinting. |
| `notice` | A user message made only of these is a host notice (with the host's follow-up calls), not the user's words. |
| `skillContext` | A user message that is exactly one of these, right after a single tool result, is skill context for that result. |

These map one to one onto today's constants: `USER_REQUEST`, `ATTACHMENTS`, `TURN_STATE`,
`SYSTEM_REMINDERS` and `IDE_CONTEXT`, `CUSTOM_INSTRUCTIONS`, `HOST_NOTIFICATION`, and the `skill-context`
test in `skillContextAfterReply`.

### Profile format

This is a JSON document with a format, an id, a revision and a list of blocks. Today's behaviour, written as a
profile:

```json
{
  "format": 1,
  "id": "copilot-chat",
  "revision": 1,
  "blocks": [
    { "tag": "userRequest", "role": "request" },
    { "tag": "attachments", "role": "attachment" },
    { "tag": "context", "role": "turnState" },
    { "tag": "editorContext", "role": "turnState" },
    { "tag": "reminderInstructions", "role": "turnState" },
    { "tag": "toolReferences", "role": "turnState" },
    { "tag": "notebookFormatInstructions", "role": "turnState" },
    { "tag": "system_reminder", "role": "volatile" },
    { "tag": "ide_selection", "role": "volatile" },
    { "tag": "ide_opened_file", "role": "volatile" },
    { "tag": "instructions", "role": "instructions", "leadIn": "user provided coding instructions" },
    { "tag": "modeInstructions", "role": "instructions" },
    { "tag": "system_notification", "role": "notice" },
    { "tag": "skill-context", "role": "skillContext" }
  ]
}
```

`leadIn` reproduces today's optional preceding line (`^[^\n<]*user provided coding instructions[^\n]*\n`)
that belongs to the block. Today's regexes also differ in small ways: some consume trailing whitespace,
some allow attributes on the opening tag (`skill-context`), and some apply only once. The format gets
whatever per-block options are needed to reproduce them exactly; the golden tests below decide.

Both Copilot profiles, `copilot-chat` (VS Code) and `copilot-cli`, start with this same full list,
because today every rule applies to every request. Trimming them is a non-goal here.

Today a trailing user message is dropped from the chat only when it holds nothing but `system_reminder`
blocks, not every volatile block. The per-block options cover that, and the golden tests confirm it.

**Format and revision (my call).** These are two separate numbers:

- **`format`** is the schema version. The server refuses a format it does not know and uses plain text
  instead.
- **`revision`** is the version of the rulebook's contents. The client raises it whenever a rule changes.
  A profile is named `<id>@<revision>` everywhere, for example `copilot-chat@1`.

Naming the revision has two effects:

- Two installs that share the store, such as Stable and Insiders or a dev build, write different files
  when their rules differ, so they never overwrite each other.
- Each saved session records the profile it was fingerprinted with, as an optional `profile` field next
  to `toolPresentation` in `SavedSession`. When a request's profile differs from the saved one,
  `mismatchOf` reports "the message profile changed" and the chat is rebuilt once, instead of looking
  like an edit. A session saved before this change has no field and matches any profile, so no migration
  is needed and the server needs no default.

### Where profiles live

- **Source of truth:** JSON files in the client's own folder, `src/hosts/vscode/messageProfiles/`. They
  are bundled into `dist/extension.js` only.
- **Delivery:** the extension writes them into the store it already shares with the server,
  `<store>/clients/<id>@<revision>.json`, at activation and on **Sync Models**. A write only changes a
  file whose content differs, and files of older revisions stay for any install that still names them.
- **Server:** reads `<store>/clients/<id>@<revision>.json` on demand, caches it by modification time, and
  validates it. An unknown or invalid profile means plain text, with one warning per profile name in the
  server log. The server ships no profile of its own.

### How a request names its profile

- **VS Code:** a neutral wire field in the request's `acp` extras (`AcpRequestExtras` in
  `src/hosts/http/wire.ts`): `"acp": { "client": "copilot-chat@1" }`.
- **Copilot CLI:** it cannot add fields, so the extension writes its base URL into
  `~/.copilot/providers.json` (`writeCliProviders` in `src/hosts/vscode/applyNames.ts`) as
  `http://127.0.0.1:<port>/clients/copilot-cli@1/v1`. The server accepts `/clients/<name>/v1/...` as the
  same routes as `/v1/...` and takes the profile name from the path.
- **Precedence:** a profile in the body wins over one in the path.
- **Neither:** plain text, which is what a stock OpenAI client gets today.

### Server changes

- `src/engine/chat/messages.ts` takes a parsed profile (roles to matchers) instead of its constants. With
  no profile every function treats the text as it stands: no request extraction, nothing stripped,
  nothing a notice.
- The profile is resolved once per request in `src/hosts/http` and carried to the engine next to the
  messages. The engine never reads the store for it. Every caller of the notice and skill-context
  functions needs it too, including `src/hosts/http/server.ts` and `src/engine/chat/heldCalls.ts`.
- `messages.ts` loses its exemption in the boundary test (`boundaries.test.ts`).
- The existing `stripHostSections` and `chatWideContextOf` host hooks stay as they are; the VS Code client
  already strips its sections before sending.
- API version 5 (`API_VERSION` in `wire.ts`), for the new field and route. The extension requires 5 and
  replaces an older detached server as usual.

### Client changes (`src/hosts/vscode`)

- The two profile files, and writing them to `<store>/clients/` on activation and on Sync Models.
- `"client": "copilot-chat@1"` on every chat request.
- The CLI base URL with `/clients/copilot-cli@1/v1`. After an update, the next Sync Models rewrites the CLI's
  entries. Until then the CLI uses the old base URL and gets plain text, so this needs the reload prompt
  the extension already shows for provider changes, or a rewrite of the CLI entries on activation when
  their base URL is the old one (the builder decides which).

## Safety: golden tests

- A frozen copy of today's message functions lives in a test, as a reference: `fingerprint`,
  `persistentFingerprints`, `promptTextOf`, `customInstructionsBlock`, `hostAdditionsOf`,
  `skillContextAfterReply` and `userWordsAfterReply`.
- Run on a corpus of real Copilot messages, both from VS Code chat and from the CLI, the new code with the
  Copilot profiles must produce identical output for every function. Above all, `fingerprint` must be
  byte-identical.
- **The corpus (my call).** No recordings exist today: the accounts' `requests/` folders are empty, and
  the fixtures hold no CLI traffic. The corpus is therefore built in three parts:
  - the existing fixtures;
  - hand-built messages that exercise every rule and every edge (leadIn, attributes, trailing
    whitespace, reminder-only and notice-only messages);
  - a one-off capture of real requests from a VS Code chat and a Copilot CLI session, anonymised and
    committed as fixtures. For the capture, use a temporary local dump of request bodies; it is not
    shipped as a feature.
- A no-profile test: a message full of Copilot tags passes through untouched.
- A release check: `dist/server.js` contains none of the bracketed tag names (`<userRequest>`,
  `<modeInstructions>` and so on). Plain words like `context` appear legitimately, so the check matches
  the bracketed forms. Add it to a test that scans the bundle, or to lint.

## Rollout

1. Capture the corpus, and freeze today's functions as the reference copy in a test.
2. Server: the profile engine, the route, the field and the saved `profile`. The golden tests run the
   engine with the Copilot profiles against the reference copy.
3. Client: the profiles, writing them to the store, the field and the CLI base URL.
4. Delete the tag constants from `messages.ts`, and add the bundle scan.
5. Release as one version; server and extension ship together (API 5).

## Left to the builder

- The exact profile schema options needed for byte-identical matching (trailing whitespace, attributes,
  single versus global match).
- Whether the CLI base URL is rewritten on activation or waits for Sync Models plus a reload prompt.
- Where in `hosts/http` the profile is resolved, and how it travels with the messages.
- How the bundle scan is enforced.
