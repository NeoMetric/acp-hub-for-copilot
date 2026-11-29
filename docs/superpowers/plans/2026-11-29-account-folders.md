# Account Folders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every account, the default included, keeps everything of its own in `<root>/accounts/<key>/`, installs stay alone in `<root>/agents/<typeId>/`, and the hub never uses `~/.claude` as a sign-in again, with an update that loses nothing.

**Architecture:** A small `AccountFolders` resolver in the engine decides where each account runs from (its new folder, or its old place while its move is pending). A startup migration moves each account's entries, lets the agent's adapter carry what its sign-in folder needs (`AccountSupport.moveSignIn`, implemented for Claude), and marks the account. Every account, default included, gets its adapter's account environment at launch and sign-in.

**Tech Stack:** TypeScript, Node `fs`, vitest (`npm test`), `tsc` (`npm run typecheck`), eslint (`npm run lint`).

**Spec:** `docs/superpowers/specs/2026-11-29-account-folders-design.md`

## Global Constraints

- Client neutrality (`.github/copilot-instructions.md`): nothing in `src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http` or the `src/core` files they import may name or assume a client. The ordering fix in Task 7 lives in `src/extension.ts` only.
- The hub never writes to `~/.claude` or `~/.codex`. The only read of `~/.claude` (or a user-set `CLAUDE_CONFIG_DIR`) is the one-time transcript copy in Task 4.
- Keys never change. The default account keeps key `<typeId>`; config, state, secrets, usage and custom names stay where they are.
- Account-owned entry names, exactly: `workspace`, `logs`, `agents`, `requests`, `prompts`, `codex-home`, `claude-config`. Sign-in entries: `codex-home`, `claude-config`.
- Per-account move marker state key: `accounts.folderMoved.<key>`. Sign-in notice state key: `accounts.signInNotice.<key>`.
- Notice text, exactly: `ACP Hub now keeps its own sign-in for each account, apart from your other apps. Sign in once; your chats are kept.`
- Claude project folder name: the folder path with every character outside `[a-zA-Z0-9]` replaced by `-`; matched case-insensitively on Windows. A name longer than 200 characters is skipped with a warning (Claude appends a hash the hub cannot compute).
- Extra accounts stay Windows-only (`accountsSupported` is unchanged).

## Review Focus

1. **A move blocked by a file lock** (Explorer, antivirus, a log open in an editor): the account keeps running from its old place with its sign-in, and the next start finishes the move. Pinned in Task 5 (`keeps an account on its old place when a move fails`).
2. **Uninstalling an agent whose account has not moved yet:** the account's entries survive the uninstall. Pinned in Task 3 (`uninstall leaves account entries in the install folder`).
3. **A default Claude account that was never signed in:** no sign-out and no notice after the move. Pinned in Task 5 (`does not sign out an account that was not signed in`).
4. **Claude chats whose transcript is missing in `~/.claude`** (deleted by the user, or saved by another machine's store): the migration skips them and still marks the account. Pinned in Task 4 (`skips a saved session with no transcript`).
5. **Codex resume after `codex-home` moves:** Codex may hold absolute rollout paths in its own state. Not testable in unit tests; the manual check in Task 8 resumes an old Codex chat, and a failure stops the release.

---

### Task 1: Account folder paths and the resolver

**Files:**
- Modify: `src/engine/store/paths.ts`
- Modify: `src/core/accounts.ts`
- Create: `src/engine/store/accountFolders.ts`
- Test: `test/unit/accountFolders.test.ts` (new), `test/unit/usagePaths.test.ts`

**Interfaces:**
- Produces:
  - `accountsRoot(root: string): string` → `<root>/accounts` (paths.ts)
  - `ACCOUNT_ENTRIES: readonly string[]` and `SIGN_IN_ENTRIES: readonly string[]` (core/accounts.ts, values from Global Constraints)
  - `folderMovedKey(key: string): string` → `accounts.folderMoved.<key>` (accountFolders.ts)
  - `class AccountFolders` with `constructor(options: { root: string; state: StateStore; typeIds: readonly string[] })`, `newFolder(key: string): string`, `oldFolder(key: string): string` (`<root>/agents/<key>`), `pending(key: string): boolean`, `of(key: string): string`, `remove(key: string): Promise<void>`

- [ ] **Step 1: Write the failing tests** in `test/unit/accountFolders.test.ts`, on a temporary root:
  - `of` returns `<root>/accounts/claude` when nothing exists under `agents/claude`.
  - `of` returns `<root>/agents/claude` when `agents/claude/workspace` exists and `accounts.folderMoved.claude` is not set (`pending` is `true`).
  - `of` returns `<root>/accounts/claude` once `accounts.folderMoved.claude` is `true`, even though `agents/claude/workspace` still exists.
  - an install-only `agents/claude` (just `v1/` and `hide-console.cjs`) is not pending.
  - `remove('claude-k1')` deletes `accounts/claude-k1` and `agents/claude-k1`; `remove('claude')` deletes `accounts/claude` and only the `ACCOUNT_ENTRIES` of `agents/claude`, leaving `agents/claude/v1`; both clear the marker.
  - In `usagePaths.test.ts`: `accountsRoot('/r')` is `path.join(path.resolve('/r'), 'accounts')`.
- [ ] **Step 2: Run** `npx vitest run test/unit/accountFolders.test.ts test/unit/usagePaths.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** the interfaces above. `pending(key)` = marker not `true` and some `ACCOUNT_ENTRIES` name exists under `oldFolder(key)`. `remove` uses `fs.promises.rm` with `{ recursive: true, force: true, maxRetries: 10, retryDelay: 300 }`, removes the whole old folder only when the key is not one of `typeIds`, otherwise only its `ACCOUNT_ENTRIES` (the rest of a type's folder is its install), and sets the marker to `undefined`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): resolve each account's own folder`.

### Task 2: Every account sets its own sign-in folder

**Files:**
- Modify: `src/core/accounts.ts` (`namedAdapter`, `accountAdapter`, new `accountEnvironment`)
- Modify: `src/core/auth.ts:127`
- Modify: `src/composition/headless.ts` (sign-in host, around lines 370 and 402)
- Modify: `src/adapters/claude.ts` (`signInCompleted`)
- Modify: `src/core/adapter.ts` (doc comments of `AccountSupport` say "every account", not "an extra account")
- Test: `test/unit/accounts.test.ts`, `test/unit/adapters/claude.test.ts`, `test/unit/auth.test.ts`

**Interfaces:**
- Produces: `accountEnvironment(adapter: AgentAdapter, storageDir: string): Record<string, string>` → `adapter.accounts?.environment(storageDir) ?? {}`.
- `namedAdapter(...)` returns an adapter whose `launch` applies the account environment and `inheritedCredentials` exactly as `accountAdapter` does today (share one private helper).

- [ ] **Step 1: Write the failing tests:**
  - accounts.test: `namedAdapter(base, …).launch(ctx)` on a base with `accounts: { environment: d => ({ X_DIR: d + '/x' }), inheritedCredentials: ['K'] }` returns `env.X_DIR === 'S/x'` and `unsetEnv` containing `'K'`.
  - claude.test: `namedAdapter(claudeAdapter, () => undefined).launch({ ...launchContext(), storageDir: 'C:/hub/accounts/claude' }).env.CLAUDE_CONFIG_DIR` is `path.join('C:/hub/accounts/claude', 'claude-config')`.
  - claude.test: `claudeAdapter.signInCompleted!(0)` (no env) is `false` even when `process.env.CLAUDE_CONFIG_DIR` points at a folder with a fresh `.credentials.json`.
  - auth.test: `signInWithTerminal` for a default (non-extra) Claude adapter passes `CLAUDE_CONFIG_DIR` under `ctx.storageDir` in the terminal env.
- [ ] **Step 2: Run** `npx vitest run test/unit/accounts.test.ts test/unit/adapters/claude.test.ts test/unit/auth.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Replace every `isExtraAccount(adapter) && adapter.accounts ? adapter.accounts.environment(…) : {}` with `accountEnvironment(adapter, …)`. In headless' manual-command fallback, the PowerShell prefix is used when `Object.keys(accountEnv).length > 0`. `signInCompleted` reads only `env?.CLAUDE_CONFIG_DIR` and returns `false` without it.
- [ ] **Step 4: Run** the same command, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): give every account its own sign-in folder`.

### Task 3: Run, dump, remove and uninstall by account folder

**Files:**
- Modify: `src/composition/headless.ts` (`resolveLaunch` `storageDir`, `dumpRequest` folder, `ControlService` options)
- Modify: `src/engine/control/ControlService.ts` (`ControlServiceOptions`, `forgetAccount`)
- Modify: `src/core/installers.ts` (`uninstallAgent`)
- Test: `test/unit/engine/headlessWiring.test.ts`, `test/unit/controlService.test.ts`, `test/unit/installers.test.ts`

**Interfaces:**
- Consumes: `AccountFolders` (Task 1), `ACCOUNT_ENTRIES` (Task 1).
- Produces: `ControlServiceOptions.folders: Pick<AccountFolders, 'remove'>`; `createHeadlessComposition` builds one `AccountFolders` over `root`, `host.state` and the base adapters' type ids.

- [ ] **Step 1: Write the failing tests:**
  - headlessWiring: `resolveLaunch` for a fresh store gives the default Claude `storageDir === path.join(root, 'accounts', 'claude')` and an extra `claude-k1` `path.join(root, 'accounts', 'claude-k1')` (reach it through the control host's `launchOf`).
  - controlService: removing the default account (`removeAccount('base')` on a store whose record list holds `base`) calls `folders.remove('base')`; removing an extra calls `folders.remove('base-work')`. The old `path.dirname(folder) !== root` guard is replaced by `ID_SHAPE`-valid keys only (keep the existing "does not have a valid id" error for an invalid key).
  - installers: `uninstall leaves account entries in the install folder`: with `agents/claude/{v1,workspace,codex-home}`, `uninstallAgent` removes `v1` and keeps `workspace` and `codex-home`; with only `v1`, the `agents/claude` folder itself is gone.
- [ ] **Step 2: Run** `npx vitest run test/unit/engine/headlessWiring.test.ts test/unit/controlService.test.ts test/unit/installers.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.** `resolveLaunch` and `dumpRequest` use `folders.of(adapter.id)`. `forgetAccount` drops its `extra` branch for the folder: every account closes its sessions, extras also run `host.accountRemoved`, then `folders.remove(id)`, then the existing config/secret/state clean-up (for the default, `writeConfig('agents.<id>', undefined)` is not called: the default's settings are the type's). `uninstallAgent` removes each entry of `agents/<typeId>` not in `ACCOUNT_ENTRIES`, then removes the folder if it is empty.
- [ ] **Step 4: Run** the same command and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): run and remove accounts from their own folders`.

### Task 4: Claude carries its chats when an account folder moves

**Files:**
- Modify: `src/core/adapter.ts` (`AccountSupport`)
- Create: `src/adapters/claudeProjects.ts`
- Modify: `src/adapters/claude.ts` (`accounts.moveSignIn`)
- Test: `test/unit/adapters/claudeProjects.test.ts` (new)

**Interfaces:**
- Produces, in `src/core/adapter.ts`:
  ```ts
  export interface AccountMove {
  	/** The account's process folder before and after the move, exactly as the hub runs the agent in it. */
  	fromWorkspace: string;
  	toWorkspace: string;
  	/** The account's folder after the move. */
  	toStorageDir: string;
  	/** Whether this is the type's default account, which before this change ran on the agent's own shared sign-in. */
  	isDefault: boolean;
  	/** The agent session ids the hub saved for the account. */
  	sessionIds: readonly string[];
  	warn(message: string): void;
  }
  export interface AccountMoveResult {
  	/** The account's sign-in did not come along, so it must sign in again. */
  	signedOut: boolean;
  }
  // in AccountSupport:
  moveSignIn?(move: AccountMove): Promise<AccountMoveResult>;
  ```
- Produces, in `claudeProjects.ts`: `projectFolderName(folder: string): string | undefined` (undefined above 200 characters), `moveClaudeSignIn(move: AccountMove, sharedConfigDir: string): Promise<AccountMoveResult>`.

- [ ] **Step 1: Write the failing tests** (temporary folders; a fake shared config dir stands in for `~/.claude`):
  - `projectFolderName('c:\\Users\\me\\.acp-hub\\agents\\claude\\workspace')` is `'c--Users-me--acp-hub-agents-claude-workspace'`; a 250-character path gives `undefined`.
  - default move: with `<shared>/projects/<old name>/s1.jsonl`, `<shared>/projects/<old name>/s1/x.json` and an unrelated `s9.jsonl`, `moveClaudeSignIn({ isDefault: true, sessionIds: ['s1'], … }, shared)` copies `s1.jsonl` and `s1/` to `<to>/claude-config/projects/<new name>/`, does not copy `s9.jsonl`, returns `{ signedOut: true }`, and leaves every file under `<shared>` byte-for-byte unchanged.
  - the old project folder is found when only its case differs (on `win32`; skip elsewhere).
  - `skips a saved session with no transcript`: `sessionIds: ['missing']` copies nothing, warns once, and still resolves `{ signedOut: true }`.
  - extra move: with `<to>/claude-config/projects/<old name>/s1.jsonl`, the folder is renamed to `<new name>`; returns `{ signedOut: false }`; a second call is a no-op.
- [ ] **Step 2: Run** `npx vitest run test/unit/adapters/claudeProjects.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In `claude.ts`, `accounts.moveSignIn: move => moveClaudeSignIn(move, process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'))`. Copy with `fs.promises.cp(…, { recursive: true, force: false, errorOnExist: false })`. An existing target file is left as it is. Never open a file under the shared folder for writing.
- [ ] **Step 4: Run** the same command and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(claude): carry saved chats into an account's own folder`.

### Task 5: The startup migration

**Files:**
- Modify: `src/engine/store/accountFolders.ts` (add `moveAccountFolders`)
- Modify: `src/engine/chat/ChatService.ts` (export `normalizeRoot`)
- Modify: `src/composition/headless.ts` (start it after `migratePrimaryAccounts`; `resolveLaunch` awaits it)
- Test: `test/unit/accountFolders.test.ts`

**Interfaces:**
- Consumes: `AccountFolders`, `ACCOUNT_ENTRIES`, `SIGN_IN_ENTRIES` (Task 1); `AccountSupport.moveSignIn` (Task 4); `killStrayAgents(dir)` from `src/core/processes.ts`; `SavedSessionStore` from `src/engine/chat/sessionStore.ts`.
- Produces:
  ```ts
  export function moveAccountFolders(options: {
  	folders: AccountFolders;
  	accounts: readonly { key: string; isDefault: boolean; adapter: AgentAdapter }[];
  	state: StateStore;
  	log: Log;
  }): Promise<void>;
  export function signInNoticeKey(key: string): string; // 'accounts.signInNotice.<key>'
  ```
- In headless: accounts = every base type (`key: typeId, isDefault: true`) plus every stored extra record of every type (`isDefault: false`), whatever the platform. The promise joins `startup`, and `resolveLaunch` awaits it before reading `folders.of`.

- [ ] **Step 1: Write the failing tests** (temporary root and state; fake adapters whose `moveSignIn` records its argument):
  - a pending default (`agents/claude/{v1,workspace,logs,agents,claude-config}`) ends with those four entries under `accounts/claude`, `v1` still in `agents/claude`, marker set, and `moveSignIn` called with `fromWorkspace === normalizeRoot(<root>/agents/claude/workspace)`, `toWorkspace === normalizeRoot(<root>/accounts/claude/workspace)`, `isDefault: true` and the `sessionId`s of `acpHub.savedSessions.claude`.
  - an extra `agents/claude-k1/...` ends as `accounts/claude-k1/...` and `agents/claude-k1` is gone.
  - `signs out a moved default`: with `signedIn.claude === true` and `moveSignIn` resolving `{ signedOut: true }`, `signedIn.claude` becomes `false` and `accounts.signInNotice.claude` becomes `true`.
  - `does not sign out an account that was not signed in`: same with `signedIn.claude` unset: neither key is written.
  - `keeps an account on its old place when a move fails`: make one entry's rename throw (inject through a `vi.spyOn(fs, 'renameSync')` that throws `EBUSY` for that path): no marker, `folders.of('codex')` still the old folder, the other accounts are moved, and a second run (spy removed) completes it.
  - an existing `accounts/codex/codex-home` (empty) is replaced by the old `agents/codex/codex-home` (old side wins for `SIGN_IN_ENTRIES`); an existing `accounts/codex/logs/a.log` is kept and the old `logs/a.log` arrives as `logs/a.log.old`.
  - a second run with every marker set calls no `moveSignIn` and touches nothing.
- [ ] **Step 2: Run** `npx vitest run test/unit/accountFolders.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.** Per account not yet marked: `killStrayAgents(<old>/agents)`; move each present `ACCOUNT_ENTRIES` entry with the rename-then-copy-on-`EXDEV` approach of `moveDirectory` in `src/core/sharedStore.ts` (extract it there as an exported `moveEntry(from, to)` rather than copying it), applying the conflict rules above; for an extra, remove what is left of `agents/<key>`; call `adapter.accounts?.moveSignIn`; apply the sign-out rule; set the marker. Any error for one account is logged with `warn` and the loop goes on. An account with nothing pending is marked without calling `moveSignIn`.
- [ ] **Step 4: Run** `npx vitest run test/unit/accountFolders.test.ts test/unit/engine/headlessWiring.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): move every account into its own folder on start`.

### Task 6: Tell the user why to sign in

**Files:**
- Modify: `src/engine/control/ControlService.ts` (`ControlSurface.signInNotice`, clearing on sign-in)
- Modify: `src/ui/messages.ts` (`AgentCardState.signInNotice?: string`)
- Modify: `src/ui/controlPage.ts` (fill it)
- Modify: `src/ui/attention.ts` (use it)
- Test: `test/unit/controlService.test.ts`, `test/unit/attention.test.ts`, `test/unit/controlPage.test.ts`

**Interfaces:**
- Consumes: `signInNoticeKey` (Task 5).
- Produces: `ControlSurface.signInNotice(agentId: string): string | undefined` → the exact notice text from Global Constraints while `accounts.signInNotice.<id>` is `true`, else `undefined`.

- [ ] **Step 1: Write the failing tests:**
  - controlService: with the notice key set, `signInNotice('claude')` is the exact text; after a successful `signIn('claude')` it is `undefined` and the key is cleared; a usage read that reports `signedIn: true` clears it too.
  - attention: an active signed-out card with `signInNotice` gives `text === \`${name} needs you: ${notice}\``; without it the text is unchanged (`${name} needs you: sign in`).
  - controlPage: the card of an account whose notice is set carries `signInNotice`.
- [ ] **Step 2: Run** `npx vitest run test/unit/controlService.test.ts test/unit/attention.test.ts test/unit/controlPage.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** the method, the clearing in `signIn` and in the usage `onDidChange` listener (when it writes `signedIn` `true`), the card field and the attention text.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): say why an account has to sign in again`.

### Task 7: Client ordering and the API version

**Files:**
- Modify: `src/extension.ts` (around lines 66-77 and 351, 394)
- Modify: `src/hosts/http/wire.ts:19`

- [ ] **Step 1: Implement.** Keep the two promises `migrateState(...)` and `migrateInstallsOnce(...)` in a `storeMoves = Promise.allSettled([...])`. Both `binding.ensure(...)` calls wait for `storeMoves` first (the automatic one at line 394 and the one a command triggers at line 351). Bump `API_VERSION` from `3` to `4`, so a window that has not been reloaded does not talk to a server with the new layout.
- [ ] **Step 2: Run** `npm run typecheck` and `npx vitest run`. Expected: PASS (update any test that asserts the API version `3`).
- [ ] **Step 3: Commit** `fix(vscode): finish the old storage moves before starting a server`.

### Task 8: Docs, full verification and the manual check

**Files:**
- Modify: `CHANGELOG.md` (one entry: every account has its own folder under `accounts/`; the default Claude account signs in once; the hub no longer uses `~/.claude`)
- Modify: `README.md` only where it names where sign-ins or agent data live (search for `.claude` and `agents/`)

- [ ] **Step 1: Update the docs** as above.
- [ ] **Step 2: Run** `npm run typecheck`, `npm run lint`, `npx vitest run`. Expected: all PASS.
- [ ] **Step 3: Check client neutrality:** `git diff main --stat` and search the server folders' diff for `vscode`, `Copilot`, `globalStorage`. Expected: no new matches outside `src/extension.ts` and `src/hosts/vscode`.
- [ ] **Step 4: Manual check, once, on Windows** with a store that has a signed-in default Claude and Codex and saved chats of each and of Google: build the VSIX (`npm run package`), install it, reload. Confirm: `accounts/claude`, `accounts/codex`, `accounts/google` exist and `agents/*` hold only installs; Codex answers without a sign-in; the dashboard shows the notice for Claude; after signing in, an old Claude chat, an old Codex chat and an old Google chat each resume; `claude` in a terminal is still signed in; `~/.claude` has no new or changed files except what that terminal session wrote. If any chat does not resume, stop and report back before release.
- [ ] **Step 5: macOS.** If a Mac is available, sign in to the default Claude account through the hub and confirm Claude Code on that Mac stays signed in with its own account. If not, record in the CHANGELOG entry that macOS separation is unverified, and report it.
- [ ] **Step 6: Commit** `docs: account folders`.
