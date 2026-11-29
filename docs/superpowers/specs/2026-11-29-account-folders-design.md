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

The move is one server migration, `migrations/server/2026-11-29-account-folders.ts`,
following [2026-11-29-migrations-design](2026-11-29-migrations-design.md). The
runner runs it after the store migrations and before any agent is launched or
any request is served. Everything it needs to know (the account-owned entry
names, Claude's project folder rule, where Claude kept its config before) is
written into the migration file as of today; none of it is in `src/`.

For each account (every agent type's default `<typeId>`, plus every stored
extra record), unless it has already been moved:

1. **Stop leftovers.** Stop the processes listed in the old folder's process
   registry (`<old>/agents/*.json`), so no agent holds a file open.
2. **Move the account's entries.** Default accounts: the account-owned entries
   of `agents/<typeId>/` (`workspace`, `logs`, `agents`, `requests`,
   `prompts`, `codex-home`, `claude-config`) move into `accounts/<typeId>/`;
   installed versions and installer files stay. Extra accounts: `agents/<key>/`
   moves into `accounts/<key>/`, and what is left of the old folder goes. A
   move is a rename; when the rename fails (another volume, or a file held
   open by an editor or an antivirus) it copies and then removes the old side
   as far as it can. Leftovers in `agents/` are harmless: nothing runs from
   there any more.
3. **When an entry exists on both sides** (a retry, or a folder an earlier run
   created): the old side wins for sign-in folders (`codex-home`,
   `claude-config`); other entries are merged, and a child whose name is
   taken on both sides arrives with an `.old` suffix. Nothing is deleted.
4. **Claude transcripts.**
   - Default Claude account: for every session the hub has saved for it
     (`acpHub.savedSessions.claude`, the `sessionId` of each entry), copy
     `<previous config>/projects/<old encoded cwd>/<sessionId>.jsonl`, plus a
     `<sessionId>/` folder next to it if one exists, into
     `accounts/claude/claude-config/projects/<new encoded cwd>/`. The previous
     config is `CLAUDE_CONFIG_DIR` from the server's environment, else
     `~/.claude`. This is the only read of `~/.claude` the hub ever makes, and
     it only reads.
   - Extra Claude accounts: in their moved `claude-config/projects/`, rename
     the old encoded-cwd folder to the new one.
   - Encoding: the process folder (drive letter lowercased, as the hub runs
     it) with every character outside `[a-zA-Z0-9]` replaced by `-`, matched
     case-insensitively on Windows. A name over 200 characters is skipped with
     a warning (Claude adds a hash the hub cannot compute). A saved session
     with no transcript is skipped.
5. **Default Claude sign-in.** If `signedIn.claude` was `true`, set it to
   `false` and store the sign-in notice for the account (see below). If the
   default Claude account was not signed in, nothing is written.

The migration is idempotent. Each account is one unit (steps 1-5) and the
migration marks it done in the store (`accounts.folderMoved.<key>`); a marked
account is skipped entirely on a re-run, so a sign-in made after the move is
never signed out or replaced. A failing account is logged and the others
continue; the migration then fails, the runner records nothing and tries again
on the next start (marked accounts are skipped); the server still starts.

### The sign-in notice

A small, general feature in `src/`, not tied to this migration: the store may
hold a notice for an account (`accounts.signInNotice.<key>`, a string). While
the account is signed out, the dashboard's sign-in prompt shows it. It is
cleared when the account signs in. The migration writes: "ACP Hub now keeps
its own sign-in for each account, apart from your other apps. Sign in once;
your chats are kept."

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

- Uninstalling an agent from the dashboard removes `agents/<typeId>/`, which
  after the migration holds only the install. `installers.ts` is unchanged.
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
