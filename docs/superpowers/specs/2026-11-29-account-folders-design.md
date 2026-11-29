# Every account in its own folder

## Intent

The hub server is its own product with its own boundary. It does not share
anything with other programs on the machine. `~/.claude` belongs to Claude Code
and the Claude desktop app, `~/.codex` to the Codex app; the hub never reads or
writes them. Everything the hub keeps lives under its store root (`~/.acp-hub`,
or `ACP_HUB_HOME`).

Inside that store, an account is an account. The default account is not a
special kind of account; it is the one without a name, which the UI labels
`Default`. Every account, the default included, has one folder named by its key,
and that folder holds everything that belongs to the account: its sign-in, its
agent's working folder, logs and the rest.

Today neither holds:

- The default Claude account runs on `~/.claude`, the same sign-in and history
  as the user's own Claude Code (decided in
  [2026-11-21-multi-account-design](2026-11-21-multi-account-design.md), kept in
  [2026-11-29-account-names-design](2026-11-29-account-names-design.md)).
- A default account's data lives inside its agent's install folder
  (`agents/<typeId>/`), because the default's key equals the type id. Extra
  accounts get `agents/<key>/`. On disk, the default looks different from every
  other account, and uninstalling an agent (`installers.ts` removes
  `agents/<typeId>`) also deletes the default account's Codex sign-in.

## Goals

- **One layout.** Installs and accounts are kept apart:
  - `<root>/agents/<typeId>/` holds only what the installer puts there: the
    installed versions and the installer's own files.
  - `<root>/accounts/<key>/` holds everything of one account, for every account
    of every agent type, the default included (`accounts/claude`,
    `accounts/claude-x7k2p9`, `accounts/codex`, `accounts/google`).
- **The hub never touches `~/.claude`.** Every Claude account, the default
  included, runs with `CLAUDE_CONFIG_DIR = accounts/<key>/claude-config`.
- **A seamless update.** Someone who updates keeps every model id, setting,
  saved key, usage row, saved chat and Codex sign-in, and can resume every chat
  they could resume before. The one thing they redo is the default Claude
  sign-in (see below), and the hub tells them why.
- **Uninstalling an agent removes only the install.** Accounts and their
  sign-ins stay until the account is removed.

## Non-goals

- Changing keys. The default keeps the key `<typeId>`; nothing keyed by it
  (config, state, secrets, usage ledger, custom names) moves or is renamed.
- Antigravity (Google). The hub also writes its custom agent file into
  `~/.gemini` and reads transcripts and fork data from there. That breaks the
  same rule, but it can only be fixed if Antigravity accepts another home
  folder, which is not verified. It is a follow-up project. The Google default
  account's folder still moves into `accounts/google` with this change, like
  every other account's folder.
- Extra accounts on macOS and Linux. They stay Windows-only, as today.
- Removing the default account, or any other new account operation.

## Anti-goals

This fails, even if it technically works, if after updating:

- a user's own Claude Code or Claude desktop app is signed out, or anything in
  `~/.claude` or `~/.codex` was changed, moved or deleted;
- a chat that could be resumed before the update cannot be resumed after it
  (except that the default Claude account must be signed in first);
- a Codex account, default or extra, asks the user to sign in again;
- the default Claude account silently stops working, without the user being
  told why and given the one action that fixes it.

## Constraints

- **Client neutrality** (`.github/copilot-instructions.md`). Everything here is
  server code. Any text the server produces about the sign-in is neutral: it
  names the hub and the agent, never a client.
- **Claude sign-ins cannot be copied.** Checked in the Claude CLI the hub
  installs (`claude-agent-sdk` 0.3.303). A refresh can return a new refresh
  token and the CLI stores it in place of the old one. Processes that share one
  config folder coordinate through `<config>/.oauth_refresh.lock` and re-read
  the credentials after a race. A refresh token that is refused with
  `invalid_grant` is marked dead and the CLI blanks the stored sign-in. A copy
  in another folder sees neither the lock nor the other file, so whichever copy
  refreshes second would be signed out, possibly the user's own Claude Code.
  The default Claude account therefore gets a sign-in of its own, made once
  after the update. Nothing is copied from `~/.claude/.credentials.json`.
- **Claude transcripts are found by working folder.** Claude stores a
  session's transcript as `<config>/projects/<encoded cwd>/<sessionId>.jsonl`,
  where the encoded cwd is the process folder with every character that is not
  a letter or digit replaced by `-` (observed:
  `c:\Users\cnmid\.acp-hub\agents\claude\workspace` →
  `c--Users-cnmid--acp-hub-agents-claude-workspace`). The hub runs every agent
  process in `<account folder>/workspace` (`ChatService.processRoot`), so moving
  the account folder changes the encoded cwd. Every moved Claude transcript has
  to land under the new encoded name, or resume does not find it.
- **Shared store, two writers, mixed versions** (as in the account-names
  design). The server and the extension both use the store. A VS Code window
  that has not been reloaded may run the old extension, and when no server is
  running it starts its own old `dist/server.js`, which still uses
  `agents/<key>/`.
- **Windows file locks.** A running agent process holds its working folder and
  log files open, so a folder it uses cannot be renamed while it runs.

## Approaches

**A. Separate trees: `agents/<typeId>` for installs, `accounts/<key>` for
accounts. Chosen.** Every account looks the same on disk and in code, the
uninstall hazard goes away, and the user can see each account as a folder. It
costs a change to every path built as `agents/<key>/…` and a one-time
migration.

**B. Keep the layout, give the default its own `claude-config`.** The smallest
change: the default sets `CLAUDE_CONFIG_DIR` like the extras do. Rejected: the
default's data still sits inside the install folder, so it still looks
different on disk, and uninstalling still deletes the default's Codex sign-in.

**C. Give the default a new key such as `claude-default`.** Rejected: every
setting, state entry, secret, usage row, saved chat and custom name is stored
under the key. Re-keying them is the risky migration the account-names design
deliberately avoided.

For the default Claude sign-in, two options were weighed: copy
`~/.claude/.credentials.json` (seamless, but the copies sign each other out as
described above), or sign in once after the update. **Signing in once was
chosen.**

## Design

### Paths

- A new `accountsRoot(root)` next to `agentsRoot` in `src/engine/store/paths.ts`
  returns `<root>/accounts`, and an `accountFolder(root, key)` helper returns
  `<root>/accounts/<key>`. Every place that today builds `agents/<adapter.id>`
  for account data uses it instead:
  - `headless.ts` `resolveLaunch` (`storageDir`) and the request dump folder;
  - `ControlService.forgetAccount` (folder removed with an extra account);
  - anything else the builder finds that joins the agents root with an account
    key.
- `storageDir` in `LaunchContext` keeps its meaning, "the account's own
  folder", and now always points into `accounts/`. Everything below it is
  unchanged: `workspace`, `logs`, `agents` (process registry), `requests`,
  `prompts`, `codex-home`, `claude-config`.
- Installs keep using `agents/<typeId>` (`installers.ts`, the Antigravity
  installer). Uninstalling an agent removes only that folder.

### Every account sets its own sign-in folder

- `accountAdapter` already applies `accounts.environment(storageDir)` to extra
  accounts. The same environment is applied to the default account, so
  `CLAUDE_CONFIG_DIR` is set for every Claude account. The checks
  `isExtraAccount(adapter) && adapter.accounts ? … : {}` in `auth.ts` and
  `headless.ts` (sign-in and `signInCompleted`) apply to every account.
- `inheritedCredentials` (the key variables an account must not inherit from
  the server's environment) apply to the default account too.
- `signInCompleted` in `claude.ts` stops falling back to `~/.claude`: the
  account's folder is always passed in.
- Codex already sets `CODEX_HOME = <storageDir>/codex-home` for every account;
  only the folder it is given moves.
- `accountsSupported` (Windows only) keeps gating extra accounts. It does not
  gate the default's own folder: the default gets `accounts/<typeId>` on every
  platform. **Open: on macOS, Claude may keep its sign-in in the keychain
  rather than in the config folder; the builder must confirm that a set
  `CLAUDE_CONFIG_DIR` keeps the default's sign-in apart from Claude Code's
  there, or report back before shipping macOS.**

### Migration

Runs once in the server's startup (`createHeadlessComposition`), after the
existing account migrations and before any agent is launched. It is a move,
not a copy, for everything the hub owns, so no second copy of a Codex sign-in
ever exists.

1. **Stop leftovers.** Before moving a folder, stop the processes listed in its
   process registry (`<folder>/agents/*.json`), using the existing orphan
   clean-up, so no agent holds a file open.
2. **Default accounts.** For each agent type, move the account-owned entries of
   `agents/<typeId>/` into `accounts/<typeId>/`: `workspace`, `logs`, `agents`,
   `requests`, `prompts`, `codex-home`, `claude-config`. The installed versions
   and installer files stay. A fixed list of account-owned names is used rather
   than "everything except versions", so nothing an installer owns is moved by
   mistake.
3. **Extra accounts.** Move each `agents/<key>/` whose key is a stored account
   record into `accounts/<key>/` whole.
4. **Claude transcripts.**
   - Default Claude account: for every session the hub has saved for it
     (`acpHub.savedSessions.claude`, the `sessionId` of each entry), copy
     `~/.claude/projects/<old encoded cwd>/<sessionId>.jsonl`, plus a
     `<sessionId>/` folder next to it if one exists, into
     `accounts/claude/claude-config/projects/<new encoded cwd>/`. This is the
     only read of `~/.claude` the hub ever makes, and it only reads. Files are
     copied, not moved, because the user's Claude Code may look at the same
     project folder.
   - Extra Claude accounts: in their (moved) `claude-config/projects/`, rename
     the old encoded-cwd folder to the new one.
   - The old encoded cwd is computed from the old `agents/<key>/workspace` path,
     the new one from `accounts/<key>/workspace`, both with the same encoding
     rule. The builder confirms that a session copied this way resumes.
5. **Default Claude sign-in.** Set `signedIn.claude` to `false`, so the
   dashboard shows the existing **Sign in** action for the default Claude
   account, and record that it was signed out by this migration (a state key)
   so the dashboard can say why: "ACP Hub now keeps its own Claude sign-in,
   separate from Claude Code. Sign in once to keep using this account. Your
   chats are kept." The text is neutral and is shown until the account signs
   in. If the default Claude account had no sign-in before the update, nothing
   is shown.
6. **Marker.** A state key per account (`accounts.folderMoved.<key>`) is
   written only after that account's steps succeeded. A step that fails is
   logged and retried on the next start, as `migrateInstallsOnce` does. The
   migration runs on every start for the accounts not yet marked, which is
   cheap and also picks up an account an old server added under `agents/`.

Moves use the same rename-then-copy-on-`EXDEV` helper as `migrateInstalls`.

**Progress is tracked per account, not by whether the target exists.** An
account's folder can be created as soon as it runs (`processRoot` creates
`workspace`, `ensureCodexHome` creates `codex-home`, the registry creates
`agents`), so "the target exists" does not mean "the move happened". *(Builder
check; decided here.)*

- Each account gets its own marker once its move (steps 1-4 for that account)
  has fully succeeded.
- Until an account is marked, it keeps running from its old location
  (`agents/<key>/`, or the account-owned entries of `agents/<typeId>/` for a
  default). It is never launched from an empty `accounts/<key>/`, so a move
  blocked by a file lock (an antivirus, Explorer, an editor holding a log)
  never produces a fresh, signed-out `codex-home`. Its `CLAUDE_CONFIG_DIR`
  still points into its own folder (old or new), never at `~/.claude`.
- When a move is retried and an entry already exists on both sides, the old
  side wins for sign-in folders (`codex-home`, `claude-config`): the newer copy
  can only have been created by a launch that was not supposed to happen, and
  holds no sign-in. Other entries are merged: the old side's children move in,
  and a child whose name is taken on both sides is moved in with an `.old`
  suffix, so nothing is deleted.

**Ordering with the older-layout migrations.** *(Builder check; decided here.)*
The extension still moves installs from VS Code's own storage folder
(`migrateInstallsOnce`) and copies old state (`migrateState`) without waiting.
The server must not know about either (they are a client's migrations), so the
ordering lives in the client: the extension waits for both to settle before it
starts, or replaces, a server. A user coming from the oldest layout therefore
has everything in `agents/` before the server's folder migration looks.

### Mixed versions

- The new server's API version is bumped, so an un-reloaded old window does not
  talk to it; `serverLink` already refuses a server whose version differs.
- An old window that starts its own old server would look in `agents/<key>/`
  and find the account folders gone: Codex would show as signed out and old
  chats would not resume in that window until it is reloaded. Nothing is lost,
  because the data is in `accounts/`. This is accepted; the old window offers a
  reload once the extension has been updated.

### Removing an account

An account is an account: removing the default removes `accounts/<typeId>/`
with its sign-in, exactly as removing an extra account does today.
`forgetAccount` drops its `extra` distinction for the folder. Adding the
default back means signing in again, as for any new account. *(Builder check;
decided here from the "an account is an account" rule.)*

### Uninstall and clean-up

- Uninstalling an agent from the dashboard removes `agents/<typeId>/` only.
- The extension's uninstall hook (`src/uninstall.ts`, `recordStoragePath`)
  removes the downloaded agents as today. Whether it should also remove
  `accounts/` is left as it is today for the store: the builder keeps the
  current behaviour for user data and does not start deleting sign-ins on
  uninstall.

## Testing

- **Migration fixtures**, built in a temporary store root and a temporary home
  folder:
  - a default Claude, Codex and Google account, plus one extra Claude and one
    extra Codex account, each with a workspace, logs, a registry entry and (for
    Codex) a `codex-home`;
  - saved Claude sessions with transcripts under the old encoded cwd in the
    fake `~/.claude`, and in the extra account's `claude-config`.
  - Assert the new layout, that installs are untouched, that transcripts land
    under the new encoded cwd, that the fake `~/.claude` is byte-for-byte
    unchanged, that `signedIn.claude` is `false` with the reason recorded, that
    a second run changes nothing, and that a run interrupted after some steps
    finishes correctly.
- **Launch environment:** every Claude account, the default included, gets
  `CLAUDE_CONFIG_DIR` under `accounts/<key>/`; no Claude launch or sign-in ever
  resolves to `~/.claude`.
- **Uninstall:** removing an agent leaves `accounts/` untouched.
- **Manual, once, on Windows:** update with a signed-in default Claude and
  Codex, confirm Codex keeps working without a sign-in, sign in to Claude from
  the dashboard, resume an old Claude, Codex and Google chat, and confirm Claude
  Code in a terminal is still signed in afterwards.
- **Resume after the working folder moves.** Claude finds transcripts by
  working folder (handled in step 4). Google keeps them under
  `~/.gemini/<app>/brain/<sessionId>/`, keyed by session id only, and Codex
  keeps them in `codex-home/sessions/`, which moves with the account; neither is
  expected to depend on the working folder. The builder confirms this with the
  manual resume check before shipping. If one of them does depend on it, stop
  and report back rather than leaving that agent's working folder behind.

## Left to the builder

- Exact names of the new helpers and state keys.
- The full list of call sites that build account paths, found by search.
- How the dashboard shows the reason text, within the existing sign-in UI.
- The macOS keychain check above.
