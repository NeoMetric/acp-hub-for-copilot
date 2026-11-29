# Migrations

One-time upgrade code lives here, not in `src/`. A migration brings an older
store, folder or setting up to date once; the runner (`src/core/migrations.ts`)
records its id and never runs it again.

## Scopes

| Folder | Holds | Bundled into |
|--------|-------|--------------|
| `store/` | the shared store: config, state, secrets | server and extension |
| `server/` | files under the store root the server owns | server |
| `vscode/` | VS Code only: globalState, globalStorage, user settings | extension |
| `shared/` | small helpers several migrations use (`moveFolder`, `mergeFolder`) | whoever imports them |

Each scope has a `context.ts` (the minimal interface its migrations may touch)
and an `index.ts` that lists its migrations explicitly, in id order. It is a
list, not a folder scan, because both bundles are built with esbuild.

## Run order

| Scope | Runs in | When |
|-------|---------|------|
| `vscode` | the extension | first in activation, before the store is read |
| `store` | the extension and the server | right after the store is opened, before anything reads it |
| `server` | the server | after `store`, before any agent is launched or a request is served |

`src/` imports `migrations/` only from `src/extension.ts`,
`src/hosts/http/host.ts` and `src/composition/headless.ts`. Lint enforces it.

## Rules

- **Frozen.** A migration does what it did when it was written. It imports only
  Node built-ins, `src/core/migrations` (types), its own scope's `context.ts` and
  `migrations/shared/`. It never imports from `src/`: source changes must not
  change what an old migration does. Shapes, keys and agent facts it needs are
  copied into the file as they were at the time. Lint enforces this.
- **Idempotent.** `up` can run again after it stopped half way and finishes the
  job. It checks before it writes and skips what is already done.
- **Old markers.** A migration that replaces an older `*Once` function first
  checks that function's marker (for example `accounts.primaryMigrated`) and
  returns when it is set, so a store that already ran it is not migrated twice.
- **Neutral scopes.** `store/`, `server/` and `shared/` are bundled into the
  server and follow the client-neutral rule: no client names. Agent knowledge is
  allowed, frozen as of the migration's date. Client knowledge goes only in that
  client's scope.
- **Retirement.** A migration may be deleted once every supported upgrade path
  starts from a version that already ran it. Delete the file and its index entry;
  the runner ignores its id in old records. Add a line to the log below.

## Ids

`YYYY-MM-DD-<slug>` (lowercase letters, digits and dashes), equal to the file
name without `.ts`, unique across all scopes. The date is when the migration was
written. `test/unit/migrations/indexes.test.ts` checks the format, the order,
the uniqueness and the file name.

## Adding one

1. Create `migrations/<scope>/<id>.ts` exporting a `Migration<…Context>` with
   `id`, a one-sentence `description` and `up(context)`.
2. Add it to the scope's `index.ts` in id order.
3. Test it under `test/unit/migrations/<scope>/`: the change it makes, running it
   twice, and resuming after a stop half way.

## Retired

Oldest version still upgraded seamlessly: every released version (nothing
retired yet).

| Id | Retired in | Reason |
|----|------------|--------|
