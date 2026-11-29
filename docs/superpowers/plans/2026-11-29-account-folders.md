# Migrations and Account Folders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move every one-time upgrade into a top-level `migrations/` folder run by one small runner, then give every account its own folder under `<root>/accounts/<key>/` with a server migration that moves existing users over without losing anything.

**Architecture:** `src/core/migrations.ts` runs ordered, identified migrations per scope (`vscode`, `store`, `server`) and records applied ids in the store. Migrations live in `migrations/<scope>/`, never import `src/`, and are called only from the composition roots. On top of that, every account runs from `accounts/<key>/` with its own sign-in folder, and `migrations/server/2026-11-29-account-folders.ts` moves existing data.

**Tech Stack:** TypeScript (Node16 modules), Node `fs`, vitest (`npx vitest run`), `tsc` (`npm run typecheck`), eslint flat config (`npm run lint`), esbuild.

**Specs:** `docs/superpowers/specs/2026-11-29-migrations-design.md`, `docs/superpowers/specs/2026-11-29-account-folders-design.md`. Read both before any task.

## Global Constraints

- Client neutrality (`.github/copilot-instructions.md`): nothing bundled into `dist/server.js` (`src/main`, `src/composition`, `src/engine`, `src/adapters`, `src/hosts/http`, the `src/core` files they import, and `migrations/store`, `migrations/server`, `migrations/shared`) may name or assume a client. VS Code knowledge goes only in `src/extension.ts`, `src/hosts/vscode/` and `migrations/vscode/`.
- Migrations import only Node built-ins, `src/core/migrations.ts` (types), their own scope's `context.ts` and `migrations/shared/`. `src/` imports `migrations/` only from `src/extension.ts`, `src/hosts/http/host.ts` and `src/composition/headless.ts`. Both are enforced by eslint (Task 2).
- Migration ids: `YYYY-MM-DD-<slug>`, equal to the file name, unique across scopes, listed in id order in the scope's `index.ts`.
- Applied ids are stored in state under `migrations.<scope>`. Lock file: `<root>/.migrations.lock`; stale after its owner process is gone or after 5 minutes.
- Each converted migration first checks its old marker and returns when it is set: `acpHub.storeMigrated`, `acpHub.installsMigrated`, `acpHub.settingsMigrated`, `accounts.primaryMigrated`.
- The hub never writes `~/.claude` or `~/.codex`. The account-folders migration may read `~/.claude` (or the server's `CLAUDE_CONFIG_DIR`) once.
- Account-owned entry names (only in the account-folders migration): `workspace`, `logs`, `agents`, `requests`, `prompts`, `codex-home`, `claude-config`. Sign-in entries: `codex-home`, `claude-config`.
- Sign-in notice state key: `accounts.signInNotice.<key>` (string). The migration's text, exactly: `ACP Hub now keeps its own sign-in for each account, apart from your other apps. Sign in once; your chats are kept.`
- Keys never change; extra accounts stay Windows-only (`accountsSupported` unchanged).
- Tests live under `test/unit/` (vitest only includes `test/unit/**/*.test.ts`); migration tests go in `test/unit/migrations/<scope>/`.
- Commits end with the trailer `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>`.

## Review Focus

1. **Two processes open the store at once** (a window activates while the server starts): only one runs each migration; the other waits and then finds it applied. Pinned in Task 1 (`a second runner waits for the lock and applies nothing`).
2. **A store that already ran an old `*Once` migration**: the converted migration does nothing. Pinned in Tasks 3 and 4 (`skips when its old marker is set`, one per converted migration).
3. **A file held open during the account move** (editor, antivirus): the rename fails, the copy fallback finishes the move, and the account signs in fine from its new folder. Pinned in Task 8 (`falls back to copying when a rename fails`).
4. **A default Claude account that was never signed in**: no sign-out, no notice. Pinned in Task 8 (`does not sign out an account that was not signed in`).
5. **Codex resume after `codex-home` moves**: Codex may keep absolute paths in its own state. Not unit-testable; Task 10's check on a copy of a real store resumes a Codex chat, and a failure stops the release.

---

### Task 1: The migration runner

**Files:**
- Create: `src/core/migrations.ts`
- Test: `test/unit/migrations/runner.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Migration<C> { readonly id: string; readonly description: string; up(context: C): Promise<void>; }
  export interface MigrationReport { readonly applied: readonly string[]; readonly failed?: { readonly id: string; readonly error: unknown }; }
  export function appliedKey(scope: string): string; // 'migrations.<scope>'
  export function runMigrations<C>(options: {
  	scope: string; migrations: readonly Migration<C>[]; context: C;
  	state: StateStore; lockDir: string; log: Log;
  }): Promise<MigrationReport>;
  ```
  `StateStore` from `src/engine/ports/state.ts`; `Log` is the type the codebase already uses (find it with grep `export type Log`).

- [ ] **Step 1: Write the failing tests** (temporary folder, in-memory `StateStore`):
  - runs pending migrations in list order and records each id in `migrations.<scope>` only after its `up` resolves;
  - skips ids already recorded; ignores recorded ids that are not in the list;
  - on a throwing `up`: reports `failed.id`, does not record it, does not run later migrations, does not throw;
  - `a second runner waits for the lock and applies nothing`: two `runMigrations` calls started together over two state objects backed by one shared map run each `up` exactly once;
  - a lock file left by a pid that is not running is taken over.
- [ ] **Step 2: Run** `npx vitest run test/unit/migrations/runner.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** The lock is `fs.openSync(path, 'wx')` writing `{ pid, at }`. While it exists and is not stale, poll every 100 ms. After acquiring, re-read the applied ids from `state`. Release in `finally`. Log each applied id with its description at `info`, and a failure at `error`.
- [ ] **Step 4: Run** the same test and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrations): add the migration runner`.

### Task 2: The migrations folder, its rules and their enforcement

**Files:**
- Create: `migrations/README.md`, `migrations/store/{context.ts,index.ts}`, `migrations/server/{context.ts,index.ts}`, `migrations/vscode/{context.ts,index.ts}`, `migrations/shared/moveFolder.ts`
- Modify: `tsconfig.json` (add `"migrations/**/*.ts"` to `include`), `eslint.config.mjs`
- Test: `test/unit/migrations/indexes.test.ts`, `test/unit/migrations/moveFolder.test.ts`

**Interfaces:**
- Produces:
  - `migrations/store/context.ts`: `StoreMigrationContext { config: { get<T>(key: string): T | undefined; set(key: string, value: unknown): Promise<void> }; state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Promise<void>; keys(): readonly string[] }; log(message: string, level?: 'debug' | 'info' | 'warn' | 'error'): void }`. Config keys are without the `acpHub.` prefix, as `host.settings` reads them.
  - `migrations/server/context.ts`: `ServerMigrationContext extends StoreMigrationContext { root: string; agentTypes: readonly string[]; env: NodeJS.ProcessEnv; homedir: string; platform: NodeJS.Platform; stopLeftovers(registryDir: string): number[] }`.
  - `migrations/vscode/context.ts`: `VscodeMigrationContext extends StoreMigrationContext` plus what the moved VS Code migrations need (`globalStorageDir`, `agentsRoot`, `agentIds`, `legacyState`, `savedSetting(section)`, the agents' setting keys, `copilotProvidersFile`). Finalize the fields in Task 4.
  - Each `index.ts` exports `STORE_MIGRATIONS` / `SERVER_MIGRATIONS` / `VSCODE_MIGRATIONS: readonly Migration<…Context>[]`, empty for now.
  - `migrations/shared/moveFolder.ts`: `moveFolder(from: string, to: string): void` (rename; on any rename error, copy recursively and then remove the source as far as it can, ignoring removal errors) and `mergeFolder(from: string, to: string): void` (moves children in; a taken name gets `.old` appended, then `.old2`, …).
- [ ] **Step 1: Write the failing tests:**
  - indexes.test: for each scope, ids are sorted, unique across all three scopes, match `/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/`, and each has a file `migrations/<scope>/<id>.ts`.
  - moveFolder.test: a plain move; `falls back to copying when a rename fails` (spy `fs.renameSync` to throw `EPERM`: the target has every file and the call does not throw); `mergeFolder` with a clash gives `a.log` and `a.log.old`.
- [ ] **Step 2: Run** `npx vitest run test/unit/migrations`. Expected: moveFolder tests FAIL; the index test passes on empty lists.
- [ ] **Step 3: Implement** the files. `README.md` states the rules from the migrations spec (frozen, idempotent, old markers, neutral scopes, retirement with a "Retired" log and the oldest version upgraded seamlessly), the id format, how to add one, and the run order table. eslint: for `migrations/**/*.ts`, `no-restricted-imports` with patterns forbidding `**/src/**` except `**/src/core/migrations`. For `src/**/*.ts` except the three composition roots, forbid `**/migrations/**`. Add `migrations/**/*.ts` to the TypeScript files block, so it gets the same parser and rules.
- [ ] **Step 4: Prove the lint rules bite.** Add a throwaway import of `../../src/core/accounts` in `migrations/store/index.ts`, run `npx eslint migrations` (expect an error), and revert it. Do the same with an import of `../../migrations/store` in `src/core/models.ts`.
- [ ] **Step 5: Run** `npx vitest run test/unit/migrations`, `npm run typecheck`, `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(migrations): add the migrations folder and its rules`.

### Task 3: Store migrations out of the source

**Files:**
- Create: `migrations/store/<date>-primary-accounts.ts`, `<date>-account-records-forward.ts`, `<date>-provider-records-forward.ts`, `<date>-saved-sessions-v2.ts` (dates from `git log --follow` of the code each replaces; order = today's run order: primary accounts, then account records, then providers; sessions by its own date)
- Modify: `migrations/store/index.ts`; `src/core/accounts.ts`, `src/core/accountNames.ts`, `src/core/providerRecords.ts`, `src/hosts/vscode/storedProviders.ts`, `src/engine/chat/sessionStore.ts`, `src/hosts/http/host.ts`, `src/composition/headless.ts`, `src/extension.ts`
- Move tests: the cases for the removed functions in `test/unit/accounts.test.ts`, `test/unit/accountNames.test.ts`, the provider records tests and the session store tests go to `test/unit/migrations/store/<id>.test.ts`

**Interfaces:**
- Consumes: Task 1 runner, Task 2 `StoreMigrationContext`.
- Removes from `src/`: `legacyAccountsKey`, `copyAccountsForward`, `PRIMARY_ACCOUNTS_MIGRATED`, `MIGRATED_ACCOUNT_NAME`, `migratePrimaryAccounts`, the legacy branch of `readAccounts`, `isLegacyDefaultName`, `legacyAccount`, `legacyProvider`, `LEGACY_PROVIDERS_KEY`, `copyProvidersForward`, the legacy branch of `readProviders`, the legacy label branch in `storedProviders.ts`, `upgraded()` and the version branch in `SavedSessionStore.all()` (keep the checkpoint validation: an entry whose `checkpoints` is not an array of valid checkpoints is read as `[]`).
- Produces: `createHeadlessHost` runs `STORE_MIGRATIONS` (scope `store`) on its own `settings`/`state` right after opening them and exposes `migrated: Promise<MigrationReport>`; `createHeadlessComposition` awaits it before reading accounts; `src/extension.ts` runs the same scope on its `config` and `shared.store.state` before its first `readAccounts`.

- [ ] **Step 1: Move the tests first.** Each moved case calls the migration's `up` with a fake context instead of the old function and keeps its assertions. Add one `skips when its old marker is set` case to the primary-accounts migration (`accounts.primaryMigrated: true` gives no writes). For the forward copies, the case is "the new key already set means no write", which is their existing guard.
- [ ] **Step 2: Run** `npx vitest run test/unit/migrations/store`. Expected: FAIL (migrations missing).
- [ ] **Step 3: Implement the migrations**, each a frozen copy of today's behaviour with the legacy helpers (`isLegacyDefaultName`, `legacyAccount`, `legacyProvider`, the old key names, the record shapes) copied in as private functions. Then delete the source pieces listed above and wire the runner into the host and the extension.
- [ ] **Step 4: Run** `npx vitest run`, `npm run typecheck`, `npm run lint`. Expected: PASS. Then `git grep -n -i "legacy\|migrat" -- src` and confirm that what is left is the runner, the composition-root calls, and the out-of-scope protocol compatibility in `src/core/models.ts` and `src/adapters/claude.ts`.
- [ ] **Step 5: Commit** `refactor(migrations): move the store migrations out of the source`.

### Task 4: VS Code migrations out of the source

**Files:**
- Create: `migrations/vscode/<date>-shared-store.ts`, `<date>-agent-installs.ts`, `<date>-user-settings.ts`, `<date>-legacy-provider-entry.ts`
- Modify: `migrations/vscode/{context.ts,index.ts}`, `src/core/sharedStore.ts` (keep only `openSharedStore` and what it needs), delete `src/core/settingsMigration.ts`, `src/hosts/vscode/applyNames.ts` (drop `LEGACY_PROVIDER`), `src/extension.ts`
- Move tests: the sharedStore migration, settingsMigration and applyNames legacy cases go to `test/unit/migrations/vscode/`

**Interfaces:**
- Consumes: Tasks 1-3; `moveFolder` from `migrations/shared/moveFolder.ts` replaces `moveDirectory`.
- Produces: activation order in `src/extension.ts`: open the shared store → `runMigrations({ scope: 'vscode', … })` → `runMigrations({ scope: 'store', … })` → the first `readAccounts` / `storedProviders` → `binding.ensure(...)`. Both runs are awaited. The fire-and-forget `migrateState`, `migrateInstallsOnce` and `migrateSettingsOnce` calls are gone.
- `legacy-provider-entry` removes the provider named `acp-hub` from the Copilot providers file once, leaving every other entry and the file's formatting as `applyNames` writes it.

- [ ] **Step 1: Move the tests** to call each migration's `up`; add `skips when its old marker is set` for shared-store, agent-installs and user-settings.
- [ ] **Step 2: Run** `npx vitest run test/unit/migrations/vscode`. Expected: FAIL.
- [ ] **Step 3: Implement** the four migrations and the activation order; finalize `VscodeMigrationContext`.
- [ ] **Step 4: Run** `npx vitest run`, `npm run typecheck`, `npm run lint`, `node esbuild.js`. Expected: PASS, and both bundles build.
- [ ] **Step 5: Commit** `refactor(migrations): move the VS Code migrations out of the source`.

### Task 5: Server migrations run before serving

**Files:**
- Modify: `src/composition/headless.ts`
- Test: `test/unit/engine/headlessWiring.test.ts`

**Interfaces:**
- Consumes: `SERVER_MIGRATIONS`, `ServerMigrationContext`; `killStrayAgents(dir)` from `src/core/processes.ts` as `stopLeftovers`; `agentTypes` = the base adapters' type ids; `env: process.env`, `homedir: os.homedir()`, `platform`.
- Produces: `HeadlessCompositionOptions.serverMigrations?: readonly Migration<ServerMigrationContext>[]` (default `SERVER_MIGRATIONS`, so tests can inject); the run starts after the store run, joins `startup`, and `resolveLaunch` awaits it.

- [ ] **Step 1: Write the failing test:** with an injected migration whose `up` resolves only when the test releases it, `launchOf(adapter)` does not resolve before the release; after it, `migrations.server` holds the id.
- [ ] **Step 2: Run** `npx vitest run test/unit/engine/headlessWiring.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same test and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrations): run server migrations before any agent starts`.

### Task 6: Every account runs from `accounts/<key>`

**Files:**
- Modify: `src/engine/store/paths.ts` (`accountsRoot`, `accountFolder`), `src/composition/headless.ts` (`resolveLaunch`, `dumpRequest`, the `ControlService` options), `src/engine/control/ControlService.ts` (`forgetAccount`)
- Test: `test/unit/usagePaths.test.ts`, `test/unit/engine/headlessWiring.test.ts`, `test/unit/controlService.test.ts`

**Interfaces:**
- Produces: `accountsRoot(root: string): string` → `<root>/accounts`; `accountFolder(root: string, key: string): string` → `<root>/accounts/<key>`; `ControlServiceOptions.accountsDir: string`.
- `forgetAccount(id)` treats every account alike: close its sessions; for an extra account also `host.accountRemoved`; remove `accountFolder` (still refusing a key that fails the id shape check); then the existing secret, state and model-name clean-up. `agents.<id>.*` config is cleared only for extra accounts (the default's settings are the type's).

- [ ] **Step 1: Write the failing tests:** the path helpers; `launchOf` gives the default Claude `storageDir === path.join(root, 'accounts', 'claude')` and an extra `claude-k1` `path.join(root, 'accounts', 'claude-k1')`; removing the default account deletes `accounts/<typeId>` and leaves `agents/<typeId>`.
- [ ] **Step 2: Run** `npx vitest run test/unit/usagePaths.test.ts test/unit/engine/headlessWiring.test.ts test/unit/controlService.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): run every account from its own folder`.

### Task 7: Every account sets its own sign-in folder

**Files:**
- Modify: `src/core/accounts.ts` (`namedAdapter`, `accountAdapter`, new `accountEnvironment`), `src/core/auth.ts`, `src/composition/headless.ts` (sign-in host), `src/adapters/claude.ts` (`signInCompleted`), `src/core/adapter.ts` (`AccountSupport` comments say "every account")
- Test: `test/unit/accounts.test.ts`, `test/unit/adapters/claude.test.ts`, `test/unit/auth.test.ts`

**Interfaces:**
- Produces: `accountEnvironment(adapter: AgentAdapter, storageDir: string): Record<string, string>` → `adapter.accounts?.environment(storageDir) ?? {}`. `namedAdapter`'s `launch` applies the account environment and `inheritedCredentials` as `accountAdapter` does (one shared private helper).

- [ ] **Step 1: Write the failing tests:**
  - `namedAdapter(base, …).launch(ctx)` with `accounts: { environment: d => ({ X_DIR: d + '/x' }), inheritedCredentials: ['K'] }` gives `env.X_DIR === 'S/x'` and `unsetEnv` containing `'K'`.
  - `namedAdapter(claudeAdapter, () => undefined).launch({ ...launchContext(), storageDir: 'C:/hub/accounts/claude' }).env.CLAUDE_CONFIG_DIR === path.join('C:/hub/accounts/claude', 'claude-config')`.
  - `claudeAdapter.signInCompleted!(0)` without env is `false`, even with `process.env.CLAUDE_CONFIG_DIR` pointing at a fresh `.credentials.json`.
  - `signInWithTerminal` for a default Claude adapter puts `CLAUDE_CONFIG_DIR` under `ctx.storageDir` in the terminal env.
- [ ] **Step 2: Run** `npx vitest run test/unit/accounts.test.ts test/unit/adapters/claude.test.ts test/unit/auth.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.** Replace every `isExtraAccount(adapter) && adapter.accounts ? adapter.accounts.environment(…) : {}` with `accountEnvironment(adapter, …)`. In headless' manual-command fallback, the PowerShell prefix applies when `Object.keys(accountEnv).length > 0`. `signInCompleted` reads only `env?.CLAUDE_CONFIG_DIR`.
- [ ] **Step 4: Run** the same command and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(accounts): give every account its own sign-in folder`.

### Task 8: The account-folders server migration

**Files:**
- Create: `migrations/server/2026-11-29-account-folders.ts`
- Modify: `migrations/server/index.ts`
- Test: `test/unit/migrations/server/2026-11-29-account-folders.test.ts`

**Interfaces:**
- Consumes: `ServerMigrationContext`, `moveFolder`, `mergeFolder`.
- Behaviour: the account-folders spec, section "Migration", steps 1-5, exactly. Extra accounts come from config `agentAccounts.<type>` (records with `id !== type`). Saved session ids come from state `acpHub.savedSessions.<key>` (`sessionId` of each entry). The old process folder is `normalize(<root>/agents/<key>/workspace)` and the new one `normalize(<root>/accounts/<key>/workspace)`, where `normalize` is a private copy of `normalizeRoot` from `src/engine/chat/ChatService.ts` (trailing separators trimmed, a leading uppercase drive letter lowercased). The previous Claude config is `env.CLAUDE_CONFIG_DIR || path.join(homedir, '.claude')`. The Claude part runs only for the `claude` type and its extras.

- [ ] **Step 1: Write the failing tests** (temporary root and home; fake `stopLeftovers` recording its argument):
  - a default with `agents/claude/{v1,workspace,logs,agents,claude-config}` ends with the four entries under `accounts/claude` and `v1` still in `agents/claude`; `stopLeftovers` was called with `agents/claude/agents`;
  - an extra `agents/claude-k1` ends as `accounts/claude-k1`, with `agents/claude-k1` gone;
  - Claude default transcripts: `<home>/.claude/projects/<old name>/s1.jsonl` and `s1/x.json` arrive under `accounts/claude/claude-config/projects/<new name>/`; an unsaved `s9.jsonl` does not; every file under `<home>/.claude` is byte-for-byte unchanged; the old folder is found when only its case differs (on `win32`; skip elsewhere);
  - `skips a saved session with no transcript`: one warning, and the run completes;
  - Claude extra: `claude-config/projects/<old name>` is renamed to `<new name>`;
  - `signs out a moved default`: `signedIn.claude === true` becomes `false`, and `accounts.signInNotice.claude` equals the exact text;
  - `does not sign out an account that was not signed in`;
  - an empty `accounts/codex/codex-home` is replaced by the old one; an existing `accounts/codex/logs/a.log` is kept and the old one arrives as `a.log.old`;
  - `falls back to copying when a rename fails`: with `fs.renameSync` throwing `EBUSY`, the Codex sign-in still ends up in `accounts/codex/codex-home`;
  - running `up` twice changes nothing the second time.
- [ ] **Step 2: Run** `npx vitest run test/unit/migrations/server`. Expected: FAIL.
- [ ] **Step 3: Implement** and register it in `SERVER_MIGRATIONS`.
- [ ] **Step 4: Run** `npx vitest run`, `npm run typecheck`, `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(migrations): move every account into its own folder`.

### Task 9: The sign-in notice

**Files:**
- Modify: `src/engine/control/ControlService.ts` (`ControlSurface.signInNotice`, clearing), `src/ui/messages.ts` (`AgentCardState.signInNotice?: string`), `src/ui/controlPage.ts`, `src/ui/attention.ts`
- Test: `test/unit/controlService.test.ts`, `test/unit/attention.test.ts`, `test/unit/controlPage.test.ts`

**Interfaces:**
- Produces: `ControlSurface.signInNotice(agentId: string): string | undefined` → the string stored at `accounts.signInNotice.<agentId>`. It is cleared after a successful `signIn`, and when a usage read writes `signedIn` `true`.

- [ ] **Step 1: Write the failing tests:** the stored text is returned and then cleared by `signIn` and by a usage read that reports signed in; an active signed-out card with `signInNotice` gives the attention text `${name} needs you: ${notice}`, and without it `${name} needs you: sign in`; the card carries `signInNotice`.
- [ ] **Step 2: Run** `npx vitest run test/unit/controlService.test.ts test/unit/attention.test.ts test/unit/controlPage.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): show why an account has to sign in again`.

### Task 10: API version, docs and verification

**Files:**
- Modify: `src/hosts/http/wire.ts` (`API_VERSION` 3 → 4, and any test pinning 3), `CHANGELOG.md`, `README.md` (only where it says where sign-ins or agent data live), `AGENTS.md` (one line pointing at `migrations/README.md` for upgrade code)

- [ ] **Step 1: Make the edits.** CHANGELOG: every account has its own folder under `accounts/`; the default Claude account signs in once, with chats kept; the hub no longer uses `~/.claude`; upgrade code now lives in `migrations/`.
- [ ] **Step 2: Run** `npm run typecheck`, `npm run lint`, `npx vitest run`, `node esbuild.js`. Expected: all PASS.
- [ ] **Step 3: Client neutrality:** search the diff of `src/main src/composition src/engine src/adapters src/hosts/http src/core migrations/store migrations/server migrations/shared` against the branch base for `vscode`, `VS Code`, `Copilot`, `globalStorage`. Expected: no new matches.
- [ ] **Step 4: Check on a copy of a real store.** Copy `~/.acp-hub` to a temporary folder (without `agents/*/v*` installs, which are large and unchanged) and run the built server against it with `ACP_HUB_HOME` set to the copy, plus a temporary `CLAUDE_CONFIG_DIR` pointing at a copy of `~/.claude/projects` only. Confirm `accounts/claude`, `accounts/codex` and `accounts/google` exist; `agents/*` hold no account entries; the saved Claude transcripts are under the new project name; `migrations.*` are recorded; the copied `~/.claude` is unchanged. Stop that server.
- [ ] **Step 5: Commit** `docs: migrations and account folders`.
- [ ] **Step 6: Report** what needs a person: signing in to Claude after the update, resuming an old Codex chat in the real extension, and the macOS keychain question from the account-folders spec.
