# Migrations, kept apart from the source

## Intent

One-time upgrade code has spread through the source: legacy keys and read
fallbacks in `src/core/accounts.ts` and `src/core/providerRecords.ts`, layout
upgrades on read in `src/engine/chat/sessionStore.ts`, `*Once` functions and
markers in `src/core/sharedStore.ts` and `src/core/settingsMigration.ts`, a
legacy provider name in `src/hosts/vscode/applyNames.ts`. Each was written its
own way, with its own marker, and the readers carry the old shapes forever.

The source should describe the product as it is now. Code that only exists to
bring an older store up to date lives in one place, follows one convention,
runs through one runner, and can be deleted when it is no longer needed.

## Goals

- **One convention.** Every migration is a file with a stable id and an `up`
  function, listed in its scope's index, run once by one runner, recorded as
  applied in the store.
- **Separate from the source.** Migrations live in a top-level `migrations/`
  folder. `src/` holds only the runner (generic, no version knowledge) and the
  composition roots that call it.
- **Current-shape readers.** After this change, no reader in `src/` knows an
  old key, an old record shape or an old marker. A store is migrated before
  anything reads it.
- **Client neutrality kept.** A migration that knows a client lives in that
  client's scope and runs only in that client.
- **Retirement.** Old migrations can be deleted without touching `src/`.

## Non-goals

- Downgrades. Migrations have no `down`. Old data is left in place where it
  costs nothing (old config keys, old state keys), as today, so an older
  version still finds its own data.
- Protocol compatibility. Accepting an older request shape from a client (for
  example the legacy effort property read in `src/core/models.ts`) is part of
  the wire contract, not a stored-data migration, and stays in `src/`.
- A migration framework dependency. The runner is small and owned here.

## Approaches

**A. Versioned migration files in a top-level `migrations/` folder, a small
runner in `src/core`, applied ids recorded in the store. Chosen.** This is the
pattern of database migration tools (Rails, Flyway, Umzug): ordered,
identified, recorded, idempotent steps. It fits a store that two processes
share, and the folder boundary can be enforced by lint.

**B. A schema version number with an upgrade switch.** One integer and a
`switch` of steps. Rejected: two independent writers (the server and each
window) and three scopes make a single integer brittle, and a switch grows into
one file of every upgrade ever made.

**C. Keep upgrades on read, but tidy them.** Rejected: it is the current
problem. Readers keep every old shape forever.

## Design

### Layout

```
migrations/
  README.md                  conventions and retirement
  store/                     the shared store: config.json, state.json, secrets
    context.ts               StoreMigrationContext
    index.ts                 STORE_MIGRATIONS, in order
    2026-11-21-account-records-forward.ts
    ...
  server/                    files under the store root the server owns
    context.ts               ServerMigrationContext
    index.ts                 SERVER_MIGRATIONS
    2026-11-29-account-folders.ts
  vscode/                    VS Code only: globalState, globalStorage, user settings
    context.ts               VscodeMigrationContext
    index.ts                 VSCODE_MIGRATIONS
    ...
  shared/                    small helpers several migrations use (moving a folder)
```

Ids are `YYYY-MM-DD-<slug>`, equal to the file name without `.ts`, unique
across all scopes. Each index lists its migrations explicitly in id order; a
test asserts the order, the uniqueness and the file-name match. An explicit
list, not a folder scan, because both bundles are built with esbuild.

### The runner (`src/core/migrations.ts`)

```ts
export interface Migration<C> {
	readonly id: string;
	/** One sentence: what it changes, for the log. */
	readonly description: string;
	up(context: C): Promise<void>;
}

export function runMigrations<C>(options: {
	scope: string;                                // 'store' | 'server' | 'vscode'
	migrations: readonly Migration<C>[];
	context: C;
	state: StateStore;                            // where applied ids are recorded
	lockDir: string;                              // the store root
	log: Log;
}): Promise<MigrationReport>;
```

- Applied ids are kept in state under `migrations.<scope>` as a string array.
  An id in the record that is no longer in the list (a retired migration) is
  ignored.
- Pending migrations run in list order. An id is recorded only after its `up`
  resolves. The first failure is logged as an error and stops that scope's
  run; the later ones wait for the next start. The process carries on, so a
  failed migration never keeps the hub from starting.
- One process at a time: the runner holds `<lockDir>/.migrations.lock`
  (created exclusively; a lock whose owner process is gone, or older than five
  minutes, is taken over). After taking the lock it re-reads the applied ids,
  so a second process that waited finds the work done.
- `MigrationReport` lists the ids applied and the id that failed, if any, for
  tests and the log.

### Rules for a migration (in `migrations/README.md`)

- **Frozen.** A migration does what it did when it was written. It imports only
  Node built-ins, the runner's types, its own scope's context and
  `migrations/shared/`. It never imports from `src/`: source changes must not
  change what an old migration does. Shapes, keys and agent facts it needs are
  copied into the file as they were at the time. Lint enforces this.
- **Idempotent.** `up` can be run again after it stopped half way and finishes
  the job. It checks before it writes, and skips what is already done.
- **Old markers.** A migration that replaces an older `*Once` function first
  checks that function's marker (for example `accounts.primaryMigrated`) and
  returns when it is set, so a store that already ran it is not migrated twice.
- **Neutral scopes.** `store/` and `server/` are bundled into the server and
  follow the client-neutral rule. Agent knowledge is allowed there, frozen as
  of the migration's date. Client knowledge goes only in that client's scope.
- **Retirement.** A migration may be deleted once every supported upgrade path
  starts from a version that already ran it. Deleting means removing the file
  and its index entry; the runner ignores its id in old records. The README
  keeps a short log of retired migrations and the oldest version still
  upgraded seamlessly.

### Who runs what, and when

| Scope | Runs in | When |
|-------|---------|------|
| `vscode` | the extension | first in activation, before the store is read |
| `store` | the extension and the server | right after the store is opened, before anything reads it |
| `server` | the server | after `store`, before any agent is launched or a request is served |

The extension's activation order becomes: open the shared store, run
`vscode`, run `store`, then read config and start or connect to the server.
That replaces the current fire-and-forget calls and the ordering problem
between the old install move and the server.

`src/` imports `migrations/` only from the composition roots: `src/extension.ts`
(vscode and store), and the server's start-up in `src/composition/headless.ts`
(store and server). Lint enforces this too.

### What moves out of `src/`

| Today | Becomes |
|-------|---------|
| `copyAccountsForward`, `legacyAccountsKey`, the legacy branch of `readAccounts`, `legacyAccount` | `store/2026-11-29-account-records-forward.ts` |
| `migratePrimaryAccounts`, `PRIMARY_ACCOUNTS_MIGRATED`, `MIGRATED_ACCOUNT_NAME` | `store/2026-11-21-primary-accounts.ts` (runs before the records-forward migration, as today) |
| `copyProvidersForward`, `LEGACY_PROVIDERS_KEY`, the legacy branch of `readProviders`, `legacyProvider`, the legacy label in `storedProviders.ts` | `store/2026-11-29-provider-records-forward.ts` |
| `isLegacyDefaultName` | copied into the two migrations above; deleted from `src/` |
| `upgraded()` in `sessionStore.ts` (saved-session layout 1 → 2) | `store/2026-11-15-saved-sessions-v2.ts`; the reader keeps only its validation of checkpoints, not the version branch |
| `migrateState`, `MIGRATION_MARKER` and its key lists | `vscode/2026-11-10-shared-store.ts` |
| `migrateInstalls`, `migrateInstallsOnce`, `INSTALLS_MIGRATION_MARKER`, `moveDirectory` | `vscode/2026-11-10-agent-installs.ts`, with `moveDirectory` in `migrations/shared/` |
| `migrateSettingsOnce`, `SETTINGS_MIGRATION_MARKER` (`src/core/settingsMigration.ts`) | `vscode/2026-11-12-user-settings.ts` |
| `LEGACY_PROVIDER = 'acp-hub'` in `applyNames.ts` | `vscode/2026-11-29-legacy-provider-entry.ts`, removing that entry once |

The dates above are the builder's to correct from `git log` of the code being
moved; only their order matters, and it must be the order the code runs in
today.

## Constraints

- Existing users upgrade with nothing lost: every converted migration keeps its
  old marker check, so a store that already ran it is left alone.
- An un-reloaded old window may still start an old server. The account folders
  change bumps the wire API version, so old windows and new servers do not
  talk to each other. Nothing here depends on an old process running the new
  migrations.

## Testing

- Runner: order, recording only after success, stopping at the first failure,
  ignoring retired ids, the lock (a second runner waits, then finds the work
  done; a stale lock is taken over).
- Each converted migration keeps its current tests, moved to
  `test/unit/migrations/<scope>/`, plus one case that it skips when its old marker
  is set.
- Index test per scope: ids sorted, unique, equal to file names.
- Lint: a file in `migrations/` importing `src/` (other than
  `src/core/migrations.ts` types) fails; a file in `src/` other than the
  composition roots importing `migrations/` fails.
